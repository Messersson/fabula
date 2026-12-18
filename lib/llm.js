// LLM 客户端：OpenAI 兼容 chat/completions（含流式 SSE 解析、reasoning、渠道选择）。
'use strict';
const dns = require('node:dns');
const net = require('node:net');
const { one, run } = require('./db');
const { readJson, readJsonArray } = require('./json-safe');
const gateway = require('./model-gateway');

function envInt(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// —— 出站连接的两个坑（都只在容器/跨境网关这类慢链路上暴露）——
//
// 1) 地址族：Node 默认 happy-eyeballs 会把 AAAA 也排进候选。容器往往没有 IPv6 出口，
//    AAAA 一 connect 就 ENETUNREACH。改成 IPv4 优先，先连 A 记录。
//
// 2) 【关键】autoSelectFamily 的单地址尝试超时默认只有 250ms。
//    Node 22 起 net.connect 会在多个地址间「赛马」，每个地址只给 250ms 就放弃、换下一个。
//    跨境网关握手动辄 400ms～4s（实测该网关首连 4.4s），于是所有地址都在 250ms 被判超时，
//    最终抛 AggregateError [ETIMEDOUT]——而 https.request（不赛马）同样的地址却能通，
//    这正是「curl 正常、应用取不到模型」的来源。
//    调到 1.5s：慢链路有机会完成握手，同时 4 个候选地址合计仍落在 undici 约 10s 的连接预算内
//    （调太大反而会因预算耗尽，第一个地址还没握手完就被整体判死）。
const CONNECT_ATTEMPT_TIMEOUT_MS = envInt('FABULA_CONNECT_ATTEMPT_TIMEOUT_MS', 1500);
try {
  dns.setDefaultResultOrder('ipv4first');
  if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
    net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
  }
} catch (e) { /* 老版本 Node 不支持，忽略 */ }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function aborted(signal) { try { return !!(signal && signal.aborted); } catch (e) { return false; } }
const CONNECT_TIMEOUT_MS = envInt('FABULA_LLM_CONNECT_TIMEOUT_MS', 30000);
// 首字节超时：fetch 在「收到响应头」时才算 resolve，而长文本生成的首字节可能要几十秒
// （推理模型先思考再吐字，部分网关还会缓冲到第一个 token 才回头）。
// 用 30 秒的连接超时去卡它，等于把整段生成的时长上限压到 30 秒——写一节 2000 字必然超时。
// 所以聊天接口单独用一个宽松的首字节超时；拿到响应头之后由「流式空闲超时」逐块兜底。
const FIRST_BYTE_TIMEOUT_MS = envInt('FABULA_LLM_FIRST_BYTE_TIMEOUT_MS', 300000);
// 流式空闲超时：两次收到数据之间的最长等待。推理型模型 + 第三方中转站经常出现
// 「首字节来了，然后静默两三分钟思考再继续吐字」的情况，过短会误杀。
// 这个值只管「多久没收到任何字节」，不是总时长，所以默认放宽到 300 秒是安全的。
const STREAM_IDLE_TIMEOUT_MS = envInt('FABULA_LLM_STREAM_IDLE_TIMEOUT_MS', 300000);
const RESPONSE_TIMEOUT_MS = envInt('FABULA_LLM_RESPONSE_TIMEOUT_MS', 300000);
const MAX_RESPONSE_BYTES = envInt('FABULA_LLM_MAX_RESPONSE_BYTES', 64 * 1024 * 1024);

function createAbortScope(externalSignal, timeoutMs, message) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  const onAbort = () => controller.abort(externalSignal && externalSignal.reason);
  if (externalSignal) {
    if (externalSignal.aborted) onAbort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const arm = (ms = timeoutMs, detail = message) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(detail));
    }, ms);
    if (timer.unref) timer.unref();
  };
  const disarm = () => { if (timer) clearTimeout(timer); timer = null; };
  arm();
  return {
    signal: controller.signal,
    arm,
    disarm,
    get timedOut() { return timedOut; },
    cleanup() {
      disarm();
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    },
  };
}

async function readResponseText(resp, scope) {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      scope.arm(RESPONSE_TIMEOUT_MS, '模型接口响应读取超时');
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error(`模型接口响应超过 ${MAX_RESPONSE_BYTES} 字节上限`);
      parts.push(dec.decode(value, { stream: true }));
    }
    parts.push(dec.decode());
    return parts.join('');
  } finally {
    // 读完了主动关流，释放连接。取消失败不影响已经拿到的内容。
    try { await reader.cancel(); } catch { /* 可忽略：响应体已读完，关流只为及早释放连接 */ }
  }
}

// ---------- 渠道 ----------
function allSettings() {
  const rows = one(`SELECT value FROM settings WHERE key='channels'`);
  // 渠道配置解析不出来 = 一个渠道都没有，界面会显示「未配置模型」。
  // 这与「用户确实没配」是两回事，必须能从日志里区分。
  let channels = readJsonArray(rows && rows.value, []);
  for (const c of channels) {
    if (!Array.isArray(c.models)) c.models = [];
  }
  const active = one(`SELECT value FROM settings WHERE key='active_channel'`);
  return { channels, activeChannelId: active ? active.value : '' };
}

function channelKey(id) {
  const r = one(`SELECT value FROM settings WHERE key=?`, 'channel_key__' + id);
  return r ? r.value || '' : '';
}

// 当前可用渠道（内置渠道需要 hub，直接视为不可用；支持按能力角色走 ModelGateway 路由）
function activeChannel(capability = '') {
  if (capability) {
    const routed = gateway.resolveChannel(capability);
    if (routed) return routed;
  }
  const { channels, activeChannelId } = allSettings();
  if (!channels.length) return null;
  let ch = channels.find((c) => c.id === activeChannelId);
  if (!ch) ch = channels.find((c) => !c.builtin) || channels[0];
  if (ch && ch.builtin) {
    // 内置目录已反代为自有渠道模型：走自配渠道，模型跟随用户在面板里选的 default_model
    const direct = channels.find((c) => !c.builtin);
    if (direct) {
      const dm = one(`SELECT value FROM settings WHERE key='default_model'`);
      return { ...direct, key: channelKey(direct.id), model: (dm && dm.value) || direct.model, builtin: false };
    }
    return null;
  }
  return ch ? { ...ch, key: channelKey(ch.id) } : null;
}

// 给页面用的渠道清单：只要用户自配的渠道，附带「是否配了 key」「是不是当前选中」。
// 文档工作台与小说工作台共用同一份 settings，所以这里读到的就是同一套配置。
function channelList() {
  const { channels } = allSettings();
  const active = activeChannel();
  return channels
    .filter((c) => !c.builtin)
    .map((c) => ({
      id: c.id,
      label: c.label || c.model || c.id,
      model: c.model || '',
      baseUrl: c.baseUrl || '',
      hasKey: !!channelKey(c.id),
      active: !!(active && active.id === c.id),
    }));
}

// 切换当前渠道。写 settings.active_channel，与小说工作台的「设置→渠道管理」是同一个键。
function setActiveChannel(id) {
  const { channels } = allSettings();
  if (!channels.some((c) => c.id === id)) throw new Error('渠道不存在');
  run(`INSERT INTO settings(key,value) VALUES('active_channel',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(id));
  return true;
}

function hasAnyKey() {
  const { channels } = allSettings();
  return channels.some((c) => !c.builtin && channelKey(c.id));
}

// ---------- 请求 ----------
function completionsUrl(baseUrl) {
  let u = String(baseUrl || '').trim();
  if (!u) throw new Error('渠道缺少 baseUrl，请在 设置→渠道管理 中配置');
  if (u.endsWith('/chat/completions')) return u;
  return u.replace(/\/+$/, '') + '/chat/completions';
}
function modelsUrl(modelsUrl) {
  let u = String(modelsUrl || '').trim();
  if (!u) throw new Error('渠道缺少 modelsUrl，无法获取模型列表');
  if (u.endsWith('/models')) return u;
  return u.replace(/\/+$/, '') + '/models';
}

// 返回 async generator：[ {type:'delta',text} | {type:'reasoning',text} | {type:'meta',usage,...} ]
// 模型把「结束符」当正文吐出来是常见现象：`<|eos|>`、`<eos|>`、`<eos>` 都见过。
// 流式 delta 是原样转发给前端的，不在这里拦，作者看到的就是半句正文后面挂一串尖括号，
// 而且看起来像「AI 写到这里就不写了」。
//
// 必须做跨 chunk 拼接：标记可能被切成 "<|eo" + "s|>" 两次 delta 到达，
// 所以末尾疑似半个标记的部分先扣住，等下一块到了再判；流结束时 flush 出去。
const EOS_MARK_RE = /<\|?(?:eos|eot_id|endoftext|im_end)\|?>/gi;
function createEosFilter() {
  let pending = '';
  const clean = (text) => String(text).replace(EOS_MARK_RE, '');
  return {
    push(text) {
      pending += String(text || '');
      // 最长标记 13 字符，留到 24 足够；扣住 '<' 之后的部分不会明显延迟输出
      const cut = pending.lastIndexOf('<');
      if (cut !== -1 && pending.length - cut <= 24) {
        const emit = pending.slice(0, cut);
        pending = pending.slice(cut);
        return clean(emit);
      }
      const emit = pending;
      pending = '';
      return clean(emit);
    },
    flush() {
      const emit = clean(pending);
      pending = '';
      return emit;
    },
  };
}

async function* chatCompletionSingle({ baseUrl, apiKey, model, messages, temperature = 0.7, maxTokens = 4096, stream = true, signal, noThinking = false, capability = 'chat', channelId = '', workbench = '', workId = '' }) {
  const startedAt = Date.now();
  let recordedUsage = null;
  let callStatus = 'ok';
  let callError = '';
  let recorded = false;
  const flushCallRecord = () => {
    if (recorded) return;
    recorded = true;
    gateway.recordCall({
      capability, channelId, model, workbench, workId,
      promptTokens: recordedUsage?.prompt_tokens || 0,
      completionTokens: recordedUsage?.completion_tokens || 0,
      latencyMs: Date.now() - startedAt,
      status: callStatus,
      error: callError,
    });
  };
  try {
  const url = completionsUrl(baseUrl);
  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream,
  };
  // sub2api/通义系推理模型：关闭思考，正文直出（避免推理占满 token 上限）
  if (noThinking) body.enable_thinking = false;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  const requestBody = JSON.stringify(body);
  let resp;
  let scope;
  for (let attempt = 0; attempt < 2; attempt++) {
    scope = createAbortScope(signal, FIRST_BYTE_TIMEOUT_MS, '模型接口等待首字节超时');
    try {
      resp = await fetch(url, { method: 'POST', headers, body: requestBody, signal: scope.signal });
    } catch (error) {
      scope.cleanup();
      if (scope.timedOut) {
        throw new Error(`模型接口等待首字节超时（${FIRST_BYTE_TIMEOUT_MS}ms）——长文生成常见，可调大 FABULA_LLM_FIRST_BYTE_TIMEOUT_MS，或检查渠道是否在缓冲整段响应`);
      }
      // 网络层错误（fetch failed / ECONNRESET / socket hang up）在第三方中转站上很常见，
      // 而且往往重连一次就好。原来这里直接抛，等于把一次瞬时抖动放大成一次生成失败。
      if (attempt === 0 && !aborted(signal)) {
        await sleep(1200);
        continue;
      }
      throw error;
    }
    if (resp.status >= 500 && resp.status < 600 && attempt === 0 && !aborted(signal)) {
      scope.cleanup();
      await sleep(1200);
      continue;
    }
    break;
  }
  // sub2api 类网关偶发 5xx：自动重试一次
  if (!resp.ok) {
    let detail = '';
    // 这一步只是为了让报错好看点：拿不到响应体也要用状态码给出提示
    try { detail = await readResponseText(resp, scope); } catch { /* 可忽略：下面仍会用状态码给出可读错误 */ }
    scope.cleanup();
    let msg = detail;
    // 网关把错误包成 {"error":{"message":"..."}}，取出来给用户看，取不到就原样展示
    const parsed = readJson(detail, null);
    if (parsed && parsed.error && parsed.error.message) msg = parsed.error.message;
    const friendly = { 401: '密钥无效或已失效（401），请检查渠道的 API Key', 403: '服务拒绝访问（403），检查额度/区域限制', 404: `模型或接口地址不存在（404）——检查模型名与 baseUrl`, 429: '请求太频繁或额度不足（429），稍等再发' };
    throw new Error(friendly[resp.status] + ` [${resp.status}] ${String(msg).slice(0, 160)}`);
  }
  if (!stream) {
    try {
      const raw = await readResponseText(resp, scope);
      const j = JSON.parse(raw);
      const c = String(j.choices?.[0]?.message?.content || '').replace(EOS_MARK_RE, '');
      recordedUsage = j.usage || null;
      if (c) yield { type: 'delta', text: c };
      yield { type: 'meta', usage: j.usage || null, finishReason: j.choices?.[0]?.finish_reason || null };
    } catch (error) {
      callStatus = aborted(signal) ? 'aborted' : 'error';
      callError = error && error.message ? error.message : String(error);
      if (scope.timedOut) throw new Error(`模型接口响应超时（${RESPONSE_TIMEOUT_MS}ms）`);
      throw error;
    } finally {
      scope.cleanup();
      flushCallRecord();
    }
    return;
  }
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let usage = null;
  let finishReason = null;
  let receivedBytes = 0;
  const eos = createEosFilter();
  try {
    for (;;) {
      scope.arm(STREAM_IDLE_TIMEOUT_MS, '模型流式响应空闲超时');
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > MAX_RESPONSE_BYTES) throw new Error(`模型接口响应超过 ${MAX_RESPONSE_BYTES} 字节上限`);
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
        let j;
        try { j = JSON.parse(line.slice(5).trim()); } catch (e) { continue; }
        const d = j.choices?.[0]?.delta || {};
        if (j.choices?.[0]?.finish_reason) finishReason = j.choices[0].finish_reason;
        const reasoningChunk = d.reasoning_content || d.reasoning || '';
        if (reasoningChunk) yield { type: 'reasoning', text: String(reasoningChunk) };
        if (typeof d.content === 'string' && d.content.length) {
          const text = eos.push(d.content);
          if (text) yield { type: 'delta', text };
        }
        if (j.usage) usage = j.usage;
      }
    }
  } catch (error) {
    callStatus = aborted(signal) ? 'aborted' : 'error';
    callError = error && error.message ? error.message : String(error);
    if (scope.timedOut) throw new Error(`模型流式响应空闲超时（${STREAM_IDLE_TIMEOUT_MS}ms），请检查渠道或重试`);
    throw error;
  } finally {
    scope.cleanup();
    // 流已结束或被中断，主动关流避免连接悬挂
    try { await reader.cancel(); } catch { /* 可忽略：流已在收尾阶段，关流失败不影响已产出内容 */ }
    flushCallRecord();
  }
  // 收尾：扣住的尾巴可能就是被切开的完整标记，flush 之后才不丢正文
  const tail = eos.flush();
  if (tail) yield { type: 'delta', text: tail };
  yield { type: 'meta', usage, finishReason };
  } catch (outerErr) {
    callStatus = aborted(signal) ? 'aborted' : 'error';
    callError = outerErr && outerErr.message ? outerErr.message : String(outerErr);
    flushCallRecord();
    throw outerErr;
  }
}

// 网关增强入口：自动记录 model_calls，并在首字未输出前遇到 429/5xx/网络超时 时按备选渠道切换
async function* chatCompletion(args) {
  const { capability = '', failover = false, baseUrl, apiKey, model } = args || {};
  const candidates = failover || (capability && !baseUrl)
    ? gateway.resolveCandidates(capability)
    : [];
  const queue = candidates.length
    ? (baseUrl ? [{ id: args.channelId || '', baseUrl, key: apiKey, model }, ...candidates.filter((c) => c.baseUrl !== baseUrl)] : candidates)
    : [{ id: args.channelId || '', baseUrl, key: apiKey, model }];

  let lastError = null;
  for (let i = 0; i < queue.length; i += 1) {
    const ch = queue[i];
    let emitted = false;
    try {
      for await (const ev of chatCompletionSingle({
        ...args,
        baseUrl: ch.baseUrl,
        apiKey: ch.key != null ? ch.key : apiKey,
        model: (i === 0 && model) ? model : (ch.model || model),
        channelId: ch.id || args.channelId || '',
        capability: capability || 'chat',
      })) {
        if (ev.type === 'delta' || ev.type === 'reasoning') emitted = true;
        yield ev;
      }
      return;
    } catch (error) {
      lastError = error;
      if (emitted || i + 1 >= queue.length || aborted(args && args.signal) || !gateway.isFailoverEligible(error)) {
        throw error;
      }
    }
  }
  if (lastError) throw lastError;
}

// 一次性非流式调用（带 JSON 输出帮助）
async function chatOnce({ baseUrl, apiKey, model, messages, temperature, maxTokens, signal, onMeta, capability, failover, workbench, workId }) {
  let full = '';
  // 经 module.exports 转发：测试与调用方覆写 chatCompletion 时，chatOnce 必须跟随。
  for await (const ev of module.exports.chatCompletion({ baseUrl, apiKey, model, messages, temperature, maxTokens, stream: false, signal, capability, failover, workbench, workId })) {
    if (ev.type === 'delta') full += ev.text;
    // 一次性调用也要能把 usage 交出去记账，否则预算检测对这些调用是盲的。
    if (ev.type === 'meta') onMeta?.(ev);
  }
  return full;
}

// ---------- Embeddings（语义召回） ----------

// OpenAI 兼容 /embeddings 端点。baseUrl 与 chat 同源（SiliconFlow / DeepSeek 等
// 都在同一域名下），允许用户显式覆盖（有些网关把 embeddings 放在别的地址）。
function embeddingsUrl(baseUrl) {
  let u = String(baseUrl || '').trim();
  if (!u) throw new Error('渠道缺少 baseUrl，请在 设置→渠道管理 中配置');
  if (/\/embeddings\/?$/.test(u)) return u;
  return u.replace(/\/+$/, '') + '/embeddings';
}

// 批量取向量。返回 { model, dim, vectors: Float32Array[] }，向量已做 L2 归一化，
// 这样调用方直接点积就是余弦。失败抛错，由调用方决定是否回落到本地引擎。
async function embedTexts(texts, { baseUrl, apiKey, model, signal } = {}) {
  const inputs = (Array.isArray(texts) ? texts : [texts]).map((text) => String(text || ''));
  if (!inputs.length) throw new Error('embedTexts：输入为空');
  if (!model) throw new Error('未配置 embedding 模型');
  const url = embeddingsUrl(baseUrl);
  const scope = createAbortScope(signal, CONNECT_TIMEOUT_MS, 'Embedding 接口连接超时');
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'fabula',
        ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
      },
      body: JSON.stringify({ model, input: inputs }),
      signal: scope.signal,
    });
  } catch (error) {
    scope.cleanup();
    if (scope.timedOut) throw new Error(`Embedding 接口连接超时（${CONNECT_TIMEOUT_MS}ms），请检查 baseUrl 与网络`);
    throw error;
  }
  try {
    if (!resp.ok) {
      const detail = (await readResponseText(resp, scope)).slice(0, 200);
      throw new Error('Embedding 接口返回 ' + resp.status + (detail ? '：' + detail : ''));
    }
    const rawText = await readResponseText(resp, scope);
    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch (error) {
      // 网关偶尔回 HTML 错误页 / 空 body，直接抛 JSON 语法错会让调用方看不出是接口问题
      throw new Error(`Embedding 接口返回的不是 JSON（前 80 字：${String(rawText).slice(0, 80)}）`);
    }
    const rows = Array.isArray(payload && payload.data) ? payload.data : [];
    if (rows.length !== inputs.length) {
      throw new Error(`Embedding 接口返回 ${rows.length} 条向量，期望 ${inputs.length} 条`);
    }
    const ordered = rows.slice().sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
    let dim = 0;
    const vectors = ordered.map((row) => {
      const raw = Array.isArray(row && row.embedding) ? row.embedding : [];
      if (!dim) dim = raw.length;
      if (!raw.length || raw.length !== dim) throw new Error('Embedding 接口返回的向量维度不一致');
      const vector = Float32Array.from(raw, (value) => Number(value) || 0);
      let sum = 0;
      for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
      const norm = Math.sqrt(sum) || 1;
      for (let i = 0; i < vector.length; i++) vector[i] /= norm;
      return vector;
    });
    if (!dim) throw new Error('Embedding 接口返回空向量');
    return { model, dim, vectors };
  } finally {
    scope.cleanup();
  }
}

// 模型列表（OpenAI 兼容 GET /models，或纯字符串列表）
//
// 为什么这里不用 fetch 而用 node:https：
// undici（fetch 的底层）走 autoSelectFamily 多地址赛马，且整体只有约 10s 的连接预算。
// 跨境网关的 TLS 握手实测能到 1.9s～17s，还夹着偶发 ECONNRESET——用 fetch 时
// 要么所有地址都在预算内被判超时，要么被单次抖动打成失败，实测成功率只有 4/8；
// 同一批地址用 https.request（不赛马、超时自己控制）配短超时+重试，稳定 8/8。
// 取模型列表是一次性小请求，这里走 https 更可控，也便于给出可读的失败原因。
function httpsGetJson(url, headers, timeoutMs) {
  const https = require('node:https');
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error(`模型列表地址非法：${url}`)); }
    const req = https.request(
      {
        host: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'GET',
        // 强制 IPv4：容器常无 IPv6 出口，AAAA 一 connect 就 ENETUNREACH
        family: 4,
        timeout: timeoutMs,
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('timeout', () => {
      const err = new Error('单次请求超时');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchModelList(modelsUrlArg, apiKey) {
  const url = modelsUrl(modelsUrlArg);
  const headers = { 'User-Agent': 'fabula', Accept: 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;

  // 单次 8s × 3 次：慢链路有机会，整体最长等待仍在可接受范围
  const ATTEMPT_TIMEOUT_MS = envInt('FABULA_MODELS_TIMEOUT_MS', 8000);
  const ATTEMPTS = envInt('FABULA_MODELS_ATTEMPTS', 3);
  let lastError = null;
  let resp = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      resp = await httpsGetJson(url, headers, ATTEMPT_TIMEOUT_MS);
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) {
    const code = lastError.code || '';
    const hint = code === 'ENETUNREACH'
      ? '（本机/容器没有 IPv6 出口，或需要走代理）'
      : code === 'ETIMEDOUT'
        ? `（连了 ${ATTEMPTS} 次都超时，检查网关是否可达或是否需要代理）`
        : code === 'ENOTFOUND'
          ? '（域名解析失败，检查接口地址拼写）'
          : '';
    throw new Error(`获取模型列表连不上 ${url}：${code || lastError.message}${hint}`);
  }

  if (resp.status < 200 || resp.status >= 300) {
    // 401/403 是密钥问题，404 是地址填错——直接说清楚，别让作者去猜网关。
    const detail = {
      401: 'API Key 无效或已过期',
      403: 'API Key 无权访问该接口',
      404: '接口地址不对，确认是否要带 /v1',
      429: '请求过于频繁，稍后再试',
    }[resp.status] || `接口返回 ${resp.status}`;
    throw new Error(`获取模型列表失败：${detail}（${resp.status}）— ${url}`);
  }

  let j;
  try {
    j = JSON.parse(resp.body);
  } catch (error) {
    throw new Error(`模型列表返回的不是 JSON（前 80 字：${String(resp.body).slice(0, 80)}）`);
  }
  const list = Array.isArray(j) ? j : j.data || j.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
}

// 从响应文本里提取 JSON（剥掉 markdown 围栏/前后杂文）
// 两次尝试都失败是**预期内**的结果：模型有时就是回一段散文。
// 返回 null 让调用方决定降级方式，这里不记日志（调用方通常已在降级处记录）。
function extractJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const direct = readJson(t, undefined);
  if (direct !== undefined) return direct;
  const m = t.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (m) {
    const embedded = readJson(m[0], undefined);
    if (embedded !== undefined) return embedded;
  }
  return null;
}

module.exports = { allSettings, channelKey, activeChannel, channelList, setActiveChannel, hasAnyKey, completionsUrl, embeddingsUrl, modelsUrl, chatCompletion, chatOnce, embedTexts, fetchModelList, extractJson };

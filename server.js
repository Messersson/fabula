// Fabula 离线版 —— 零依赖 Node 服务。
// 1) 静态提供前端；2) 向 index.html 注入 Tauri 胶水；3) 处理全部 IPC 命令（NDJSON）。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
// IPv4 优先 + 放宽单地址连接尝试超时。容器/精简系统常无 IPv6 出口，
// 而 Node 22 的 autoSelectFamily 每个地址只给 250ms 就换下一个——
// 跨境网关握手常要 0.4~4s，于是全部被判超时，表现为「curl 正常、应用取不到模型」。
// 放在入口第一处，保证任何模块发请求之前已生效（llm.js 里也有一份兜底）。
try {
  require('node:dns').setDefaultResultOrder('ipv4first');
  const _net = require('node:net');
  if (typeof _net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
    const ms = Number.parseInt(process.env.FABULA_CONNECT_ATTEMPT_TIMEOUT_MS || '', 10);
    _net.setDefaultAutoSelectFamilyAttemptTimeout(Number.isFinite(ms) && ms > 0 ? ms : 1500);
  }
} catch (e) { /* 忽略 */ }
const dbmod = require('./lib/db');
const DATA_DIR_VISIBLE = () => dbmod.DATA_DIR;
const glue = require('./lib/glue');
const registry = require('./lib/registry');
const accessGate = require('./lib/access-gate');

const PORT = Number(process.env.PORT || process.argv[2] || 17381);
const BIND = process.env.BIND || '127.0.0.1';
// 对外可达地址。容器里 PORT 是**内部**端口（17381），宿主发布的是另一个（如 17383）——
// 横幅如果只打内部端口，作者照着它访问只会得到 ERR_CONNECTION_REFUSED。
const PUBLIC_URL = String(process.env.FABULA_PUBLIC_URL || '').replace(/\/+$/, '');
const ACCESS = accessGate.resolveAccess({ bind: BIND, envToken: process.env.FABULA_ACCESS_TOKEN });
// 容器部署：请求来源是网桥地址，回环免密不成立。端口只发布到 127.0.0.1 时
// 网桥来源等价于本机，用这个开关显式信任；改成 0.0.0.0 发布必须关掉。
const TRUST_PRIVATE = process.env.FABULA_TRUST_PRIVATE === '1';
const remoteTrusted = (address) => accessGate.isLoopback(address)
  || (TRUST_PRIVATE && accessGate.isPrivateAddress(address));
const ROOT = __dirname;
const WEB = path.join(ROOT, 'web');
// 部署时可用 FABULA_IPC_TOKEN 固定；没给就每次启动随机（桌面版默认，旧标签页靠 buildKey 自动强刷）。
// 以前 compose 强制要求这个变量、server 却从不读，运维会以为令牌被固定了。
const IPC_TOKEN = String(process.env.FABULA_IPC_TOKEN || '').trim()
  || crypto.randomBytes(32).toString('hex');
const CONFIG_PATH = process.env.FABULA_CONFIG_PATH
  ? path.resolve(process.env.FABULA_CONFIG_PATH)
  : (fs.existsSync(path.join(DATA_DIR_VISIBLE(), 'config.json'))
    ? path.join(DATA_DIR_VISIBLE(), 'config.json')
    : path.join(ROOT, 'config.json'));

// ---------- 配置 ----------
function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); } catch (e) {
    console.error('[config] config.json 解析失败:', e.message);
    return {};
  }
}

// ---------- DB ----------
// 种子库优先：data/writerx.seed.db（本机初始化库）→ data/writerx.db（老用户升级）
// → resources/writerx.seed.db（随代码分发，干净检出/容器首次启动）。
const seedDb = fs.existsSync(path.join(ROOT, 'data', 'writerx.seed.db'))
  ? path.join(ROOT, 'data', 'writerx.seed.db')
  : (fs.existsSync(path.join(ROOT, 'data', 'writerx.db'))
    ? path.join(ROOT, 'data', 'writerx.db')
    : dbmod.BUNDLED_SEED);
// 从备份恢复：必须在开库之前执行（覆盖的是库文件本身）。
// 只依赖 db 常量（DATA_DIR / DB_PATH），没有排队标记时什么都不做。
try {
  const restored = require('./lib/backup').applyArmedRestore();
  if (restored && restored.applied) {
    console.log(`[restore] 已从备份恢复数据：快照 ${path.basename(restored.snapshot || '') || '（无旧库）'}，旧目录留底 ${path.basename(restored.oldRoot || '')}`);
  }
} catch (error) {
  console.error('[restore] 备份恢复失败，本次仍按原数据启动：', error && error.message);
}
dbmod.open(seedDb);
const { run, q, one } = require('./lib/db');

// ---------- 应用 config.json（只在首次生效，避免覆盖用户在 UI 里的修改） ----------
// ---------- 应用 config.json（只在 config 变化时合并；不覆盖用户在 UI 中的修改） ----------
const isPlaceholderKey = (k) => !k || !!/(在这里填|CHANGE_ME|your[-_]?key|example)/i.test(String(k));
const nonEmptyString = (v) => v != null && String(v).trim() !== '';
function applyConfig() {
  const cfg = loadConfig();
  if (!cfg) return;
  const raw = JSON.stringify(cfg);
  const h = require('crypto').createHash('sha1').update(raw).digest('hex').slice(0, 16);
  const applied = one(`SELECT value FROM settings WHERE key='replica_config_hash'`);
  if (applied && applied.value === h) return;
  const { channels = [] } = cfg;
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
  if (channels && channels.length) {
    let cur = [];
    try { cur = JSON.parse((one(`SELECT value FROM settings WHERE key='channels'`) || { value: '[]' }).value); } catch (e) {}
    for (const c of channels) {
      if (c.id === 'ch_builtin_free') continue;
      const existing = cur.find((x) => x.id === c.id);
      const entry = existing || { id: c.id, type: 'direct', builtin: false };
      if (c.label) entry.label = c.label;
      if (c.name && !entry.label) entry.label = c.name;
      if (hasOwn(c, 'baseUrl')) {
        const v = c.baseUrl == null ? '' : String(c.baseUrl);
        if (nonEmptyString(v) || !existing || !entry.baseUrl) entry.baseUrl = v;
      }
      if (hasOwn(c, 'modelsUrl')) {
        const v = c.modelsUrl == null ? '' : String(c.modelsUrl);
        if (nonEmptyString(v) || !existing || !entry.modelsUrl) entry.modelsUrl = v;
      }
      if (hasOwn(c, 'model')) {
        const v = c.model == null ? '' : String(c.model);
        if (nonEmptyString(v) || !existing || !entry.model) entry.model = v;
      }
      if (Array.isArray(c.models) && c.models.length) entry.models = c.models;
      if (!existing) cur.push(entry);
      if (c.apiKey && !isPlaceholderKey(c.apiKey)) {
        run(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, 'channel_key__' + c.id, c.apiKey);
      }
    }
    run(`INSERT INTO settings(key,value) VALUES('channels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(cur));
    if (cfg.activeChannelId && cur.some((c) => c.id === cfg.activeChannelId)) {
      const ch = cur.find((c) => c.id === cfg.activeChannelId);
      run(`INSERT INTO settings(key,value) VALUES('active_channel',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, cfg.activeChannelId);
      if (hasOwn(ch, 'baseUrl') && nonEmptyString(ch.baseUrl)) run(`INSERT INTO settings(key,value) VALUES('base_url',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(ch.baseUrl));
      if (hasOwn(ch, 'modelsUrl') && nonEmptyString(ch.modelsUrl)) run(`INSERT INTO settings(key,value) VALUES('models_url',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(ch.modelsUrl));
      if (hasOwn(ch, 'model') && nonEmptyString(ch.model)) run(`INSERT INTO settings(key,value) VALUES('default_model',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, String(ch.model));
    }
  }
  if (cfg.llm !== undefined) run(`INSERT INTO settings(key,value) VALUES('replica_llm',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(cfg.llm));
  run(`INSERT INTO settings(key,value) VALUES('replica_config_hash',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, h);
}
applyConfig();

// 上一个进程如果被 kill/断电，running 会永远停在 running；启动时先收尸，再开始服务。
try {
  const recovered = require('./lib/recovery').recoverOrphanedRuns();
  if (recovered.runs || recovered.projects || recovered.rounds) {
    console.log(`[recovery] 已恢复上次中断的任务：生成 ${recovered.runs}、文档项目 ${recovered.projects}、评审 ${recovered.rounds}`);
  }
} catch (error) {
  console.error('[recovery] 孤儿任务恢复失败:', error && error.message);
}

// ---------- MIME ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.txt': 'text/plain', '.map': 'application/json', '.gif': 'image/gif',
  '.webp': 'image/webp', '.md': 'text/plain', '.wasm': 'application/wasm',
};

// ---------- 静态资源：压缩与缓存 ----------
//
// 以前所有静态资源都是 no-store 且不压缩：2.1MB 前端（主包 732KB）每次刷新全量重下。
// 文件名本身带内容 hash（index-CS9FKb-w.js），可以放心 immutable 长缓存；
// 压缩结果按「路径 + mtime」缓存，避免每个请求重算 gzip。
const COMPRESSIBLE = new Set(['.js', '.css', '.svg', '.json', '.html', '.txt', '.map', '.md', '.wasm']);
const HASHED_ASSET = /-[A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|png|jpe?g|svg|webp|ico)$/i;
const compressCache = new Map();

function compressedFor(fp, stat, encoding) {
  const key = `${fp}|${stat.mtimeMs}|${encoding}`;
  const hit = compressCache.get(key);
  if (hit) return hit;
  const raw = fs.readFileSync(fp);
  const out = encoding === 'br'
    ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } })
    : zlib.gzipSync(raw, { level: 6 });
  compressCache.set(key, out);
  // 只留最近 200 条：静态文件不多，但别让它无界增长
  if (compressCache.size > 200) compressCache.delete(compressCache.keys().next().value);
  return out;
}

function sendStaticFile(req, res, fp, ext) {
  const stat = fs.statSync(fp);
  const hashed = HASHED_ASSET.test(path.basename(fp));
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  if (!hashed && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=0, must-revalidate' });
    res.end();
    return;
  }
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    // 带 hash 的构建产物永不改变：长缓存；非 hash 资源用 ETag + must-revalidate 避免每次全量重传
    'Cache-Control': hashed
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=0, must-revalidate',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
  if (COMPRESSIBLE.has(ext) && stat.size > 1024) {
    const accept = String(req.headers['accept-encoding'] || '');
    const encoding = /\bbr\b/.test(accept) ? 'br' : (/\bgzip\b/.test(accept) ? 'gzip' : '');
    if (encoding) {
      let body = null;
      try { body = compressedFor(fp, stat, encoding); } catch (e) { body = null; }
      if (body) {
        headers['Content-Encoding'] = encoding;
        headers['Vary'] = 'Accept-Encoding';
        headers['Content-Length'] = body.length;
        res.writeHead(200, headers);
        res.end(body);
        return;
      }
    }
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  fs.createReadStream(fp).pipe(res);
}

// ---------- 静态服务 ----------
function serveStatic(req, res, pathname) {
  let p;
  try { p = decodeURIComponent(pathname.split('?')[0]); }
  catch (e) { res.writeHead(400); res.end('bad path'); return; }
  if (p === '/' || p === '') p = '/index.html';
  const fp = path.normalize(path.join(WEB, p));
  const rel = path.relative(WEB, fp);
  if (rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403); res.end('forbidden'); return; }
  if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) { res.writeHead(404); res.end('not found'); return; }
  const ext = path.extname(fp).toLowerCase();
  if (fp.endsWith('index.html')) {
    let html = fs.readFileSync(fp, 'utf-8');
    // 构建时间戳：客户端检测到变化自动强刷一次（对抗无视 no-store 的浏览器缓存）
    const buildTs = String(Math.min(fs.statSync(fp).mtimeMs, Date.now()));
    // 进程重启后 IPC token 会变，旧标签页的 header 立刻失效；把 token 前缀混进构建戳，
    // 让已打开的页面在下次请求前自动强刷一次，而不是弹一串 403。
    const buildKey = `${buildTs}-${IPC_TOKEN.slice(0, 8)}`;
    const inject = `<script>window.__WX_BUILD__="${buildKey}";window.__WX_IPC_TOKEN__="${IPC_TOKEN}";${glue()}</script>`;
    if (!html.includes('__WRITERX_GLUE__')) {
      html = html.replace(/<head>/i, '<head>' + inject).replace(/<!doctype html>/i, (m) => m + inject);
    }
    const headers = {
      'Content-Type': MIME['.html'],
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
      'Set-Cookie': `fabula_ipc=${IPC_TOKEN}; Path=/; HttpOnly; SameSite=Strict`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    };
    const accept = String(req.headers['accept-encoding'] || '');
    if (/\bgzip\b/.test(accept)) {
      const gz = zlib.gzipSync(Buffer.from(html, 'utf-8'));
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
      headers['Content-Length'] = gz.length;
      res.writeHead(200, headers);
      res.end(gz);
      return;
    }
    res.writeHead(200, headers);
    res.end(html);
    return;
  }
  sendStaticFile(req, res, fp, ext);
}

function cookieValue(req, key) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === key) {
      try { return decodeURIComponent(part.slice(index + 1).trim()); } catch (error) { return ''; }
    }
  }
  return '';
}

function ipcAuthorized(req) {
  const header = String(req.headers['x-fabula-token'] || '');
  const cookie = cookieValue(req, 'fabula_ipc');
  return header.length === IPC_TOKEN.length && cookie.length === IPC_TOKEN.length
    && crypto.timingSafeEqual(Buffer.from(header), Buffer.from(IPC_TOKEN))
    && crypto.timingSafeEqual(Buffer.from(cookie), Buffer.from(IPC_TOKEN));
}

// ---------- IPC ----------
async function handleIpc(req, res, cmd) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > 32 * 1024 * 1024) {
      res.writeHead(413); res.end(JSON.stringify({ err: { message: '请求体过大' } })); return;
    }
    chunks.push(c);
  }
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'); } catch (e) {
    res.writeHead(400); res.end(JSON.stringify({ err: { message: 'bad json body' } })); return;
  }
  if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
  const args = body.args || {};
  let headSent = false;
  const ensureStreamHead = () => {
    if (!headSent && !res.writableEnded) {
      headSent = true;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    }
  };
  const ctx = { send: (line) => { ensureStreamHead(); if (!res.writableEnded) res.write(line); } };
  let handler = registry.TABLE[cmd];
  if (!handler && String(cmd).startsWith('plugin:')) handler = (a, cx, n) => { // 插件桩
    const stub = require('./lib/handlers-misc').pluginStub(cmd, a);
    return stub;
  };
  if (!handler) {
    ensureStreamHead();
    if (!res.writableEnded) res.write(JSON.stringify({ err: { message: `未知 IPC 命令: ${cmd}` } }) + '\n');
    if (!res.writableEnded) res.end();
    return;
  }
  const t0 = Date.now();
  try {
    const result = await handler(args, ctx, cmd);
    if (!res.writableEnded && !ctx.sent) {
      const line = JSON.stringify({ r: result === undefined ? null : result }) + '\n';
      if (!headSent && line.length > 1024 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
        const gz = zlib.gzipSync(Buffer.from(line, 'utf-8'));
        headSent = true;
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson',
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
          'Content-Length': gz.length,
          'Cache-Control': 'no-store',
        });
        res.end(gz);
      } else {
        ensureStreamHead();
        res.write(line);
      }
    }
    if (process.env.IPC_VERBOSE !== '0') console.log(`[ipc] ${cmd} OK ${Date.now() - t0}ms`);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    ensureStreamHead();
    if (!res.writableEnded) res.write(JSON.stringify({ err: { message: msg } }) + '\n');
    console.log(`[ipc] ${cmd} ERR ${Date.now() - t0}ms: ${msg}`);
  } finally {
    if (!res.writableEnded) res.end();
  }
}

// ---------- 生成任务状态页 ----------
// web/ 只有预构建产物，新能力进不去主界面；这里由服务端直接渲染一个只读页面，
// 让"看任务 / 看隔离章节 / 从断点续跑"在没有前端源码的情况下也可用。
const statusPage = require('./lib/status-page');
const resumeOutcomes = new Map();

function recentResumeOutcomes() {
  const fresh = [...resumeOutcomes.entries()].filter(([, item]) => Date.now() - item.at < 10 * 60 * 1000);
  if (!fresh.length) return {};
  const failed = fresh.filter(([, item]) => !item.ok);
  const list = (failed.length ? failed : fresh)
    .map(([id, item]) => `${id.slice(0, 8)}：${item.message}`);
  return failed.length ? { error: list.join('；') } : { notice: list.join('；') };
}

async function handleStatusResume(req, res) {
  let form;
  try { form = await statusPage.readForm(req); }
  catch (error) { res.writeHead(413); res.end('too large'); return; }
  if (String(form.get('csrf') || '') !== IPC_TOKEN) { res.writeHead(403); res.end('bad csrf'); return; }
  const runId = String(form.get('runId') || '');
  const orchestrator = require('./lib/longform-orchestrator');
  const run = runId ? orchestrator.getRun(runId) : null;
  if (!run || !statusPage.RESUMABLE.has(run.status)) { res.writeHead(400); res.end('run not resumable'); return; }
  // 文档任务的续跑走文档引擎（复用同一状态机，但提示词与循环不同）。
  if (run.mode === 'doc') {
    const docEngine = require('./lib/doc-engine');
    const started = statusPage.startResume(runId, {
      resume: (id) => docEngine.resumeDocRun(id),
      onSettled: (id, error, result) => {
        resumeOutcomes.set(id, error
          ? { at: Date.now(), ok: false, message: String(error.message || error).slice(0, 200) }
          : { at: Date.now(), ok: true, message: `续跑结束，新写 ${result?.created?.length || 0} 节` });
      },
    });
    resumeOutcomes.set(runId, started
      ? { at: Date.now(), ok: true, message: '已启动，正在续跑…' }
      : { at: Date.now(), ok: false, message: '该任务已在运行，不用重复点' });
    res.writeHead(303, { Location: '/status' });
    res.end();
    return;
  }
  const started = statusPage.startResume(runId, {
    resume: (id) => require('./lib/handlers-misc').resumeGenerationRun({ runId: id }),
    onSettled: (id, error, result) => {
      resumeOutcomes.set(id, error
        ? { at: Date.now(), ok: false, message: String(error.message || error).slice(0, 200) }
        : { at: Date.now(), ok: true, message: `续跑结束，新建 ${result?.created?.length || 0} 章` });
    },
  });
  resumeOutcomes.set(runId, started
    ? { at: Date.now(), ok: true, message: '已启动，正在续跑…' }
    : { at: Date.now(), ok: false, message: '该任务已在运行，不用重复点' });
  res.writeHead(303, { Location: '/status' });
  res.end();
}

async function handleStatusCancel(req, res) {
  let form;
  try { form = await statusPage.readForm(req); }
  catch (error) { res.writeHead(413); res.end('too large'); return; }
  if (String(form.get('csrf') || '') !== IPC_TOKEN) { res.writeHead(403); res.end('bad csrf'); return; }
  const runId = String(form.get('runId') || '');
  const orchestrator = require('./lib/longform-orchestrator');
  const run = runId ? orchestrator.getRun(runId) : null;
  if (!run || !statusPage.CANCELLABLE.has(run.status)) {
    resumeOutcomes.set(runId || 'cancel', { at: Date.now(), ok: false, message: '该任务不在运行中，无需停止' });
    res.writeHead(303, { Location: '/status' });
    res.end();
    return;
  }
  if (run.mode === 'doc') {
    const result = require('./lib/doc-engine').cancelDocRun({ runId, projectId: run.bookId });
    resumeOutcomes.set(runId, {
      at: Date.now(),
      ok: true,
      message: result.inProcess ? '已请求停止：当前小节完成后停下，已完成小节会保留' : '文档任务已取消，已完成小节会保留',
    });
  } else {
    require('./lib/novel-generate').cancelBatch({ bookId: run.bookId });
    if (!statusPage.isRunning(runId)) {
      orchestrator.cancelRun(runId, '已在任务状态页手动停止');
    }
    resumeOutcomes.set(runId, {
      at: Date.now(),
      ok: true,
      message: '已请求停止：当前章节完成后停下，已提交章节会保留',
    });
  }
  res.writeHead(303, { Location: '/status' });
  res.end();
}

const STARTED_AT = Date.now();
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  // 非回环访客先过访问门禁：口令有效才继续，否则连静态页和 IPC token 都拿不到。
  if (ACCESS.token && u.pathname !== '/healthz'
    && !remoteTrusted(req.socket.remoteAddress)) {
    const queryToken = req.method === 'GET' ? String(u.searchParams.get('access') || '') : '';
    const supplied = queryToken || accessGate.tokenFromRequest(req);
    if (!accessGate.safeEqual(supplied, ACCESS.token)) {
      res.writeHead(401, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(accessGate.renderLogin({ failed: !!queryToken }));
      return;
    }
    if (queryToken) {
      // 口令进 URL 只用于换取会话；立刻 303 把它从地址栏和后续请求里去掉。
      u.searchParams.delete('access');
      const qs = u.searchParams.toString();
      res.writeHead(303, {
        Location: u.pathname + (qs ? '?' + qs : ''),
        'Set-Cookie': `${accessGate.COOKIE_NAME}=${encodeURIComponent(ACCESS.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }
  }
  if (req.method === 'GET' && u.pathname === '/healthz') {
    let dbOk = true;
    try { dbOk = !!(one('SELECT 1 AS ok') || {}).ok; } catch (e) { dbOk = false; }
    res.writeHead(dbOk ? 200 : 503, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify({ ok: dbOk, uptime: Math.floor((Date.now() - STARTED_AT) / 1000), db: dbOk }));
    return;
  }
  // 同源校验：挡跨站表单提交。但 `Origin: null` 是合法来源——
  // 沙箱 iframe（预览面板）、file:// 页面、某些隐私模式都会发 null，
  // 以前直接 new URL('null') 抛错，返回一句 "bad origin"，所有表单（删除/保存/评审）全废。
  // 放行 null 不会削弱防护：真正的门是每进程随机生成的 CSRF token。
  const origin = String(req.headers.origin || '');
  if (origin && origin !== 'null') {
    try {
      const expected = req.headers.host;
      if (new URL(origin).host !== expected) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('跨站请求被拒绝（origin 与 host 不一致）');
        return;
      }
    } catch (e) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`来源无法识别，请求被拒绝（origin=${origin.slice(0, 60)}）`);
      return;
    }
  }
  if (req.method === 'POST' && u.pathname.startsWith('/ipc/')) {
    if (!ipcAuthorized(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ err: { message: 'IPC 授权失效，请刷新页面后重试' } }));
      return;
    }
    const cmd = decodeURIComponent(u.pathname.slice(5));
    handleIpc(req, res, cmd).catch((e) => {
      if (!res.writableEnded) { res.write(JSON.stringify({ err: { message: e.message } }) + '\n'); res.end(); }
    });
    return;
  }
  if (req.method === 'GET' && u.pathname === '/status') {
    const outcome = recentResumeOutcomes();
    statusPage.sendHtml(res, statusPage.renderStatus({ csrf: IPC_TOKEN, ...outcome }));
    return;
  }
  if (req.method === 'POST' && u.pathname === '/status/resume') {
    handleStatusResume(req, res).catch((error) => {
      if (!res.writableEnded) { res.writeHead(500); res.end('resume failed'); }
      console.log('[status] resume ERR', error && error.message);
    });
    return;
  }
  if (req.method === 'POST' && u.pathname === '/status/cancel') {
    handleStatusCancel(req, res).catch((error) => {
      if (!res.writableEnded) { res.writeHead(500); res.end('cancel failed'); }
      console.log('[status] cancel ERR', error && error.message);
    });
    return;
  }
  // 文档工作台与技能广场：服务端直渲染的平行页面，与官方小说前端互不影响。
  if (u.pathname === '/docs' || u.pathname.startsWith('/docs/')) {
    // 「导入已有稿件」是独立页面（表单较大），优先由它自己处理。
    const docImport = require('./lib/doc-import');
    docImport.handleImport(req, res, u.pathname, IPC_TOKEN)
      .then(async (handled) => {
        if (handled || res.writableEnded) return;
        const docsPage = require('./lib/docs-page');
        const done = await docsPage.handleDocs(req, res, u.pathname, IPC_TOKEN);
        if (!done && !res.writableEnded) serveStatic(req, res, u.pathname);
      })
      .catch((error) => {
        console.log('[docs] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('docs error'); }
      });
    return;
  }
  if (u.pathname === '/skills' || u.pathname.startsWith('/skills/')) {
    const skillsPage = require('./lib/skills-page');
    skillsPage.handleSkills(req, res, u.pathname, IPC_TOKEN)
      .then((handled) => { if (!handled && !res.writableEnded) serveStatic(req, res, u.pathname); })
      .catch((error) => {
        console.log('[skills] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('skills error'); }
      });
    return;
  }
  // AI 评审机制：多厂商评审团、评审库与轮次记录。与工作台平行，读写它们的数据。
  if (u.pathname === '/review' || u.pathname.startsWith('/review/')) {
    const reviewPage = require('./lib/review-page');
    reviewPage.handleReview(req, res, u.pathname, IPC_TOKEN)
      .then((handled) => { if (!handled && !res.writableEnded) serveStatic(req, res, u.pathname); })
      .catch((error) => {
        console.log('[review] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('review error'); }
      });
    return;
  }
  // 书籍回收站：前端「删除」是软删除，但官方前端没有书籍级回收站入口
  // （它调 list_trash/clear_trash 时总带 bookId，只会命中文件回收站），
  // 于是软删除的书永远清不掉。这里补一个服务端直渲染的页面。
  if (u.pathname === '/trash' || u.pathname.startsWith('/trash/')) {
    const trashPage = require('./lib/trash-page');
    trashPage.handleTrash(req, res, u.pathname, IPC_TOKEN)
      .then((handled) => { if (!handled && !res.writableEnded) serveStatic(req, res, u.pathname); })
      .catch((error) => {
        console.log('[trash] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('trash error'); }
      });
    return;
  }
  // 模型网关、联网搜索与费用账本
  if (u.pathname === '/gateway' || u.pathname.startsWith('/gateway/')) {
    const gatewayPage = require('./lib/gateway-page');
    gatewayPage.handleGateway(req, res, u.pathname, IPC_TOKEN)
      .then((handled) => { if (!handled && !res.writableEnded) serveStatic(req, res, u.pathname); })
      .catch((error) => {
        console.log('[gateway] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('gateway error'); }
      });
    return;
  }
  // 故事圣经 / 长篇记忆看板 + 小说 Word/EPUB 导出
  if (u.pathname === '/bible' || u.pathname.startsWith('/bible/')) {
    const biblePage = require('./lib/bible-page');
    biblePage.handleBible(req, res, u.pathname, IPC_TOKEN)
      .then((handled) => { if (!handled && !res.writableEnded) serveStatic(req, res, u.pathname); })
      .catch((error) => {
        console.log('[bible] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('bible error'); }
      });
    return;
  }
  // 备份与恢复：导出只有前端「导出全部数据」的入口，恢复没有任何入口。
  // 页面由服务端直渲染（web/ 无源码），恢复在重启、开库之前执行（见文件头部）。
  if (u.pathname === '/backup' || u.pathname.startsWith('/backup/')) {
    const backupPage = require('./lib/backup');
    backupPage.handleBackup(req, res, u.pathname, IPC_TOKEN)
      .then((handled) => { if (!handled && !res.writableEnded) serveStatic(req, res, u.pathname); })
      .catch((error) => {
        console.log('[backup] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('backup error'); }
      });
    return;
  }
  // 在线更新：从远端仓库检查新提交，一键快进拉取、语法预检、重启，失败自动回滚。
  // 默认只在本机回环绑定（桌面版）开启；对外部署需 FABULA_UPDATE_ENABLED=1 显式开启。
  if (u.pathname === '/update' || u.pathname.startsWith('/update/')) {
    const updatePage = require('./lib/update-page');
    updatePage.handleUpdate(req, res, u.pathname, IPC_TOKEN, {
      bind: BIND,
      port: PORT,
      onRestart: () => shutdown('UPDATE'),
    })
      .then((handled) => { if (!handled && !res.writableEnded) serveStatic(req, res, u.pathname); })
      .catch((error) => {
        console.log('[update] ERR', error && error.message);
        if (!res.writableEnded) { res.writeHead(500); res.end('update error'); }
      });
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, u.pathname);
    return;
  }
  res.writeHead(405); res.end();
});

// ---------- 一次性清理：移除官方内置渠道/内置模型目录（离线版只走用户自有渠道） ----------
function purgeBuiltin() {
  let cur = [];
  try { cur = JSON.parse((one(`SELECT value FROM settings WHERE key='channels'`) || { value: '[]' }).value); } catch (e) {}
  const before = cur.length;
  cur = cur.filter((c) => c.id !== 'ch_builtin_free' && !(c && c.builtin === true && c.id && !c.baseUrl && !c.model));
  if (cur.length !== before) {
    run(`INSERT INTO settings(key,value) VALUES('channels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(cur));
    console.log('[init] 已移除官方内置渠道（离线版仅使用你自己的渠道）');
  }
  const active = one(`SELECT value FROM settings WHERE key='active_channel'`);
  if (active && active.value === 'ch_builtin_free') {
    const first = cur.find((c) => !c.builtin);
    run(`INSERT INTO settings(key,value) VALUES('active_channel',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, first ? first.id : '');
  }
  run(`DELETE FROM settings WHERE key='llm_catalog_cache'`);
}
purgeBuiltin();

// 关闭 Node HTTP 默认 5 分钟整请求超时：推理模型流式对话与全托管批量生成常超过 5 分钟，
// 单次空闲超时由 lib/llm.js 按块精确控制，避免 HTTP 层半途掐断连接导致前端报 network error。
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 65000;

server.listen(PORT, BIND, () => {
  require('./lib/backup').startAutoBackupScheduler();
  // 在线更新重启后的收尾：若状态文件里有一次待确认的重启且 HEAD 已是目标提交，标记为完成。
  require('./lib/update-engine').finalizeBootIfPending()
    .catch((error) => console.log('[update] 启动收尾检查失败:', error && error.message));
  const cfg = require('./lib/llm').activeChannel();
  const shownUrl = PUBLIC_URL || `http://${/^0\.0\.0\.0$/.test(BIND) ? '127.0.0.1' : BIND}:${PORT}`;
  console.log('┌──────────────────────────────────────────────────┐');
  console.log('│ Fabula 离线版 已启动                                │');
  console.log(`│ 当前渠道: ${(cfg && (cfg.label || cfg.id)) || '（未配置，请在设置→渠道管理添加）'} `);
  console.log('└──────────────────────────────────────────────────┘');
  console.log(`[url] 打开: ${shownUrl}`);
  if (ACCESS.token) {
    const source = ACCESS.source === 'env' ? '环境变量 FABULA_ACCESS_TOKEN' : '本次启动自动生成（重启会变）';
    console.log(`[access] 非本机访客需要访问口令（来源：${source}）`);
    if (ACCESS.source === 'generated') console.log(`[access] 口令：${ACCESS.token}`);
    const base = PUBLIC_URL || `http://<本机IP>:${PORT}`;
    console.log(`[access] 首次访问 ${base}/?access=<口令>，之后走 HttpOnly cookie。`);
    if (TRUST_PRIVATE) console.log('[access] 已信任内网来源（FABULA_TRUST_PRIVATE=1）：容器部署下本机访问不再要求口令。');
    // 回环免密只对「直接监听回环」成立；容器端口发布后，容器看到的来源是网桥地址，
    // 所以宿主用 127.0.0.1 访问照样要口令。这句话以前写反了，害人找不到口令。
    if (!TRUST_PRIVATE && !/^127\.|^localhost$/.test(BIND)) {
      console.log('[access] 注意：端口发布/非回环监听时，宿主访问也会被要求带口令（容器看到的来源不是回环）。');
    }
  }
});

// ---------- 优雅退出 ----------
// 生成/评审是后台长任务，不等 HTTP 连接结束就关库可能写到一半。
// 这里先停止接新请求，给在跑任务一个窗口；没跑完的由下次启动的孤儿恢复接手。
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const graceMs = Math.max(1000, Number(process.env.FABULA_SHUTDOWN_GRACE_MS || 10000));
  const active = Number((one(`SELECT COUNT(*) AS n FROM generation_runs WHERE status IN ('running','retrying')`) || {}).n || 0);
  console.log(`[shutdown] 收到 ${signal}，停止接收新请求${active ? `；仍有 ${active} 个生成任务在跑，最多等待 ${graceMs}ms` : ''}…`);
  let finished = false;
  let timer = null;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    try {
      dbmod.close();
      console.log('[shutdown] 数据库已关闭');
    } catch (error) {
      console.error('[shutdown] 关闭数据库失败:', error && error.message);
    }
    process.exit(0);
  };
  timer = setTimeout(() => {
    console.log('[shutdown] 等待超时，强制退出（未完成任务下次启动会标记为可续跑）');
    try { server.closeAllConnections(); } catch (error) { /* 老 Node 没有这个 API */ }
    finish();
  }, graceMs);
  server.close(() => { if (!active) finish(); });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// 全局兜底：以前一个漏网的 Promise 拒绝就能让进程直接消失，
// 日志里只剩 Node 默认堆栈，正在跑的长任务与内存态全丢。
// 未捕获异常按「记日志 → 关库 → 退出」处理（容器会重启，启动恢复接手续跑）；
// 未处理的 Promise 拒绝只记日志不退出——多数是旁路增强失败，不该拖垮服务。
process.on('uncaughtException', (error) => {
  console.error('[fatal] 未捕获异常，进程即将退出：', (error && (error.stack || error.message)) || error);
  try { dbmod.close(); } catch (e) {}
  setTimeout(() => process.exit(1), 200).unref();
});
process.on('unhandledRejection', (reason) => {
  console.error('[warn] 未处理的 Promise 拒绝：', (reason && (reason.stack || reason.message)) || reason);
});

'use strict';

// ModelGateway：按任务能力分模型路由、主备渠道自动故障切换（Failover）、以及统一 Token/费用账本。
const { q, one, run } = require('./db');
const { readJsonObject, readJsonArray } = require('./json-safe');

const ROLES = Object.freeze({
  plan: '规划与大纲（推理/架构）',
  draft: '正文起草与共创（主力文笔）',
  review: '评审与方法论审查',
  fast: '摘要提取/标题/记忆压缩（轻量高速）',
});

function getGatewayConfig() {
  const row = one(`SELECT value FROM settings WHERE key='model_gateway_config'`);
  const cfg = readJsonObject(row && row.value, {});
  return {
    roles: cfg.roles && typeof cfg.roles === 'object' ? cfg.roles : {},
    failover: Array.isArray(cfg.failover) ? cfg.failover.map(String).filter(Boolean) : [],
    prices: cfg.prices && typeof cfg.prices === 'object' ? cfg.prices : {},
    enableFailover: cfg.enableFailover !== false,
  };
}

function saveGatewayConfig(next = {}) {
  const prev = getGatewayConfig();
  const roles = {};
  for (const key of Object.keys(ROLES)) {
    const val = String((next.roles && next.roles[key]) ?? prev.roles[key] ?? '').trim();
    if (val) roles[key] = val;
  }
  const failover = Array.isArray(next.failover)
    ? [...new Set(next.failover.map((s) => String(s || '').trim()).filter(Boolean))]
    : prev.failover;
  const prices = {};
  const rawPrices = next.prices && typeof next.prices === 'object' ? next.prices : prev.prices;
  for (const [cid, p] of Object.entries(rawPrices || {})) {
    if (!cid || !p || typeof p !== 'object') continue;
    const inputPerM = Math.max(0, Number(p.inputPerM) || 0);
    const outputPerM = Math.max(0, Number(p.outputPerM) || 0);
    if (inputPerM > 0 || outputPerM > 0) prices[cid] = { inputPerM, outputPerM };
  }
  const saved = {
    roles,
    failover,
    prices,
    enableFailover: next.enableFailover == null ? prev.enableFailover : !!next.enableFailover,
  };
  run(`INSERT INTO settings(key, value) VALUES('model_gateway_config', ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(saved));
  return saved;
}

function loadChannelsWithKeys() {
  const row = one(`SELECT value FROM settings WHERE key='channels'`);
  const list = readJsonArray(row && row.value, []).filter((c) => c && !c.builtin);
  const keyStmt = (id) => {
    const r = one(`SELECT value FROM settings WHERE key=?`, 'channel_key__' + id);
    return r ? String(r.value || '') : '';
  };
  return list.map((c) => ({ ...c, key: keyStmt(c.id) }));
}

function defaultActiveChannel(channels) {
  const active = one(`SELECT value FROM settings WHERE key='active_channel'`);
  const activeId = active ? String(active.value || '') : '';
  return channels.find((c) => c.id === activeId) || channels[0] || null;
}

// 按能力角色解析候选渠道队列（主渠道在前，故障切换备用渠道在后，自动去重）
function resolveCandidates(capability = '') {
  const channels = loadChannelsWithKeys();
  if (!channels.length) return [];
  const cfg = getGatewayConfig();
  const byId = new Map(channels.map((c) => [c.id, c]));
  const ordered = [];
  const push = (ch) => {
    if (ch && ch.baseUrl && !ordered.some((x) => x.id === ch.id)) ordered.push(ch);
  };
  const roleChannelId = capability && cfg.roles[capability];
  if (roleChannelId && byId.has(roleChannelId)) push(byId.get(roleChannelId));
  push(defaultActiveChannel(channels));
  if (cfg.enableFailover) {
    for (const fid of cfg.failover) {
      if (byId.has(fid)) push(byId.get(fid));
    }
  }
  return ordered;
}

function resolveChannel(capability = '') {
  return resolveCandidates(capability)[0] || null;
}

// 判断错误是否适合触发主备渠道故障切换（鉴权/请求格式/主动取消不切换）
function isFailoverEligible(error) {
  const msg = String(error && error.message || error || '');
  if (/aborted|AbortError|401|403|400|密钥无效|拒绝访问/.test(msg)) return false;
  return /429|5\d\d|fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|socket hang up|超时|空闲超时/i.test(msg);
}

function recordCall({
  capability = 'chat', channelId = '', model = '', workbench = '', workId = '',
  promptTokens = 0, completionTokens = 0, latencyMs = 0, status = 'ok', error = '',
} = {}) {
  try {
    run(`INSERT INTO model_calls(capability, channel_id, model, workbench, work_id, prompt_tokens, completion_tokens, latency_ms, status, error, created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      String(capability || 'chat').slice(0, 32),
      String(channelId || '').slice(0, 64),
      String(model || '').slice(0, 80),
      String(workbench || '').slice(0, 24),
      String(workId || '').slice(0, 80),
      Math.max(0, Number(promptTokens) || 0),
      Math.max(0, Number(completionTokens) || 0),
      Math.max(0, Number(latencyMs) || 0),
      String(status || 'ok').slice(0, 24),
      String(error || '').slice(0, 240),
      Date.now());
  } catch (err) {
    // 账本写入失败不能阻断主写作流程（例如部分纯单测未建库时）
  }
}

function estimateCostYuan(channelId, promptTokens, completionTokens, prices) {
  const p = (prices && prices[channelId]) || null;
  if (!p) return 0;
  return (Number(promptTokens || 0) * (Number(p.inputPerM) || 0)
    + Number(completionTokens || 0) * (Number(p.outputPerM) || 0)) / 1_000_000;
}

function usageSummary({ days = 30, limit = 40 } = {}) {
  const since = Date.now() - Math.max(1, Number(days) || 30) * 86400_000;
  const cfg = getGatewayConfig();
  const rows = q(`SELECT capability, channel_id, model,
      COUNT(*) AS calls,
      SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END) AS ok_calls,
      SUM(prompt_tokens) AS prompt_tokens,
      SUM(completion_tokens) AS completion_tokens,
      AVG(latency_ms) AS avg_latency
    FROM model_calls WHERE created_at >= ?
    GROUP BY capability, channel_id, model
    ORDER BY (prompt_tokens + completion_tokens) DESC`, since);

  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCalls = 0;
  let totalCost = 0;
  const byGroup = rows.map((r) => {
    const pt = Number(r.prompt_tokens || 0);
    const ct = Number(r.completion_tokens || 0);
    const cost = estimateCostYuan(r.channel_id, pt, ct, cfg.prices);
    totalPrompt += pt;
    totalCompletion += ct;
    totalCalls += Number(r.calls || 0);
    totalCost += cost;
    return {
      capability: r.capability,
      channelId: r.channel_id,
      model: r.model,
      calls: Number(r.calls || 0),
      okCalls: Number(r.ok_calls || 0),
      promptTokens: pt,
      completionTokens: ct,
      totalTokens: pt + ct,
      avgLatencyMs: Math.round(Number(r.avg_latency || 0)),
      costYuan: Number(cost.toFixed(4)),
    };
  });

  const recent = q(`SELECT capability, channel_id, model, prompt_tokens, completion_tokens, latency_ms, status, error, created_at
    FROM model_calls ORDER BY created_at DESC LIMIT ?`, limit);

  return {
    days,
    totalCalls,
    totalPrompt,
    totalCompletion,
    totalTokens: totalPrompt + totalCompletion,
    totalCostYuan: Number(totalCost.toFixed(4)),
    byGroup,
    recent,
  };
}

module.exports = {
  ROLES,
  getGatewayConfig,
  saveGatewayConfig,
  resolveCandidates,
  resolveChannel,
  isFailoverEligible,
  recordCall,
  usageSummary,
};

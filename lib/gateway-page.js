'use strict';

// ModelGateway 与系统设置页（/gateway）：
// 1) 按任务角色分模型路由（规划 / 正文 / 评审 / 轻量摘要）与主备 Failover 顺序
// 2) Token 用量与费用账本看板（基于 model_calls）
// 3) 可选外置联网搜索配置（SearXNG / Tavily / Brave / Bocha）
const statusPage = require('./status-page');
const llm = require('./llm');
const gateway = require('./model-gateway');
const webSearch = require('./web-search');
const { renderTeamFooter } = require('./team-footer');

const { escapeHtml, sendHtml, readForm } = statusPage;

const CSS = `
:root{color-scheme:light;--bg:#f6f7f9;--card:#fff;--ink:#1c1f23;--sub:#6b7280;--line:#e5e7eb;--brand:#1d4ed8;--ok:#0f6e56;--warn:#b42318}
*{box-sizing:border-box}
body{margin:0;padding:24px 20px 64px;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:1060px;margin:0 auto}
.nav{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px;font-size:13px}
.nav a{color:var(--brand);text-decoration:none;padding:4px 10px;border-radius:999px;background:#eaf1f7}
.nav a:hover{background:#dbeafe}
h1{font-size:20px;margin:0 0 6px}
.lead{color:var(--sub);font-size:13px;margin:0 0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:14px;box-shadow:0 1px 2px rgba(16,24,40,.05)}
.card h2{font-size:15px;margin:0 0 10px}
.row{display:flex;gap:12px;flex-wrap:wrap}
.row>*{flex:1;min-width:180px}
label{display:block;font-size:12px;color:var(--sub);margin:8px 0 4px;font-weight:500}
input[type=text],input[type=password],input[type=number],select{width:100%;font:inherit;font-size:13px;padding:7px 9px;border:1px solid var(--line);border-radius:8px;background:#fff}
.btn{font:inherit;font-size:13px;padding:6px 14px;border-radius:8px;border:1px solid #d5d9df;background:#fff;cursor:pointer}
.btn--primary{background:var(--brand);border-color:var(--brand);color:#fff}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th,td{padding:8px 10px;border-bottom:1px solid #eef0f3;text-align:left}
th{color:var(--sub);font-weight:600;background:#fafbfc}
.num{font-variant-numeric:tabular-nums}
.banner{padding:10px 12px;border-radius:8px;margin-bottom:12px;font-size:13px}
.banner--ok{background:#e9f7ee;color:var(--ok)}
.banner--bad{background:#fdecec;color:var(--warn)}
.stats{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.stat{background:#fafbfc;border:1px solid var(--line);border-radius:10px;padding:8px 12px;font-size:12.5px}
.stat b{display:block;font-size:16px}
`;

function renderGatewayPage({ csrf, notice = '', error = '' }) {
  const channels = llm.channelList();
  const cfg = gateway.getGatewayConfig();
  const searchCfg = webSearch.getSearchConfig();
  const summary = gateway.usageSummary({ days: 30, limit: 25 });

  const channelSelect = (name, selected = '', emptyLabel = '（跟随当前激活渠道）') => {
    const opts = [`<option value="">${escapeHtml(emptyLabel)}</option>`]
      .concat(channels.map((c) => `<option value="${escapeHtml(c.id)}"${selected === c.id ? ' selected' : ''}>${escapeHtml(c.label)}${c.model ? ` · ${escapeHtml(c.model)}` : ''}</option>`));
    return `<select name="${name}">${opts.join('')}</select>`;
  };

  const roleRows = Object.entries(gateway.ROLES).map(([key, label]) => `<div>
  <label>${escapeHtml(label)}</label>
  ${channelSelect(`role_${key}`, cfg.roles[key] || '')}
</div>`).join('');

  const priceRows = channels.map((c) => {
    const p = cfg.prices[c.id] || { inputPerM: 0, outputPerM: 0 };
    return `<tr>
 <td><b>${escapeHtml(c.label)}</b> <span style="color:var(--sub)">${escapeHtml(c.model)}</span></td>
 <td><input type="number" step="0.01" min="0" name="price_in_${escapeHtml(c.id)}" value="${Number(p.inputPerM || 0)}" placeholder="输入 ¥/1M"></td>
 <td><input type="number" step="0.01" min="0" name="price_out_${escapeHtml(c.id)}" value="${Number(p.outputPerM || 0)}" placeholder="输出 ¥/1M"></td>
 <td><label style="display:flex;align-items:center;gap:6px;margin:0"><input type="checkbox" name="failover" value="${escapeHtml(c.id)}"${cfg.failover.includes(c.id) ? ' checked' : ''}>加入备用切换池</label></td>
</tr>`;
  }).join('');

  const groupRows = summary.byGroup.map((g) => `<tr>
 <td>${escapeHtml(g.capability)}</td>
 <td>${escapeHtml(g.model || g.channelId || '默认')}</td>
 <td class="num">${g.calls}（成功 ${g.okCalls}）</td>
 <td class="num">${g.promptTokens.toLocaleString('zh-CN')} / ${g.completionTokens.toLocaleString('zh-CN')}</td>
 <td class="num">${g.avgLatencyMs} ms</td>
 <td class="num">${g.costYuan ? `¥${g.costYuan.toFixed(4)}` : '—'}</td>
</tr>`).join('');

  const recentRows = summary.recent.map((r) => `<tr>
 <td>${escapeHtml(new Date(r.created_at).toLocaleString('zh-CN'))}</td>
 <td>${escapeHtml(r.capability)}</td>
 <td>${escapeHtml(r.model || r.channel_id || '—')}</td>
 <td class="num">${Number(r.prompt_tokens || 0) + Number(r.completion_tokens || 0)}</td>
 <td class="num">${Number(r.latency_ms || 0)} ms</td>
 <td>${escapeHtml(r.status)}${r.error ? `：${escapeHtml(r.error.slice(0, 60))}` : ''}</td>
</tr>`).join('');

  const banner = error
    ? `<div class="banner banner--bad">${escapeHtml(error)}</div>`
    : (notice ? `<div class="banner banner--ok">${escapeHtml(notice)}</div>` : '');

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>模型网关与费用账本 · Fabula</title><style>${CSS}</style></head>
<body><div class="wrap">
 <nav class="nav">
  <a href="/">📖 小说工作台</a>
  <a href="/bible">🗂 小说档案</a>
  <a href="/docs">📄 文档工作台</a>
  <a href="/review">🧑‍⚖️ AI 评审团</a>
  <a href="/skills">✦ 技能广场</a>
  <a href="/status">📊 任务状态</a>
  <a href="/update">🔄 检查更新</a>
  <a href="https://github.com/Messersson/fabula" target="_blank" rel="noopener noreferrer">🐙 GitHub 仓库</a>
 </nav>
 <h1>模型网关、联网搜索与费用账本</h1>
 <p class="lead">按任务角色分配最合适的模型渠道，配置主备故障自动切换与单价估算；所有模型调用自动记入统一账本。</p>
 ${banner}

 <div class="card">
  <h2>1. 按任务角色分模型路由与主备切换</h2>
  <form method="post" action="/gateway/save">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <div class="row">${roleRows}</div>
   <div style="margin-top:10px">
    <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--ink)">
     <input type="checkbox" name="enableFailover" value="1"${cfg.enableFailover ? ' checked' : ''}>
     开启主备渠道故障切换（主渠道遇到 429 限流 / 5xx / 网络超时时自动切换到备用池渠道）
    </label>
   </div>
   <div style="margin-top:12px">
    <table>
     <thead><tr><th>渠道</th><th>输入单价（¥ / 百万 token）</th><th>输出单价（¥ / 百万 token）</th><th>备用切换池</th></tr></thead>
     <tbody>${priceRows || '<tr><td colspan="4" style="color:var(--sub)">还没有可用渠道，请先在设置→渠道管理添加</td></tr>'}</tbody>
    </table>
   </div>
   <div style="margin-top:12px"><button class="btn btn--primary" type="submit">保存路由与单价</button></div>
  </form>
 </div>

 <div class="card">
  <h2>2. 可选外置联网搜索（webSearch）</h2>
  <form method="post" action="/gateway/search">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <div class="row">
    <div><label>搜索引擎提供方</label><select name="provider">
     ${Object.entries(webSearch.PROVIDERS).map(([k, v]) => `<option value="${k}"${searchCfg.provider === k ? ' selected' : ''}>${escapeHtml(v)}</option>`).join('')}
    </select></div>
    <div><label>接口地址（SearXNG 必填，其余可留空用官方默认）</label><input type="text" name="endpoint" value="${escapeHtml(searchCfg.endpoint)}" placeholder="如：http://127.0.0.1:8080"></div>
    <div><label>API Key（Tavily / Brave / 博查填）</label><input type="password" name="apiKey" value="${escapeHtml(searchCfg.apiKey)}" placeholder="留空表示不修改或无需密钥"></div>
    <div style="flex:0 0 110px"><label>返回条数</label><input type="number" name="maxResults" min="1" max="10" value="${searchCfg.maxResults}"></div>
   </div>
   <div style="margin-top:12px"><button class="btn btn--primary" type="submit">保存联网搜索设置</button></div>
  </form>
 </div>

 <div class="card">
  <h2>3. 近 30 天 Token 用量与费用账本</h2>
  <div class="stats">
   <div class="stat">总调用次数<b>${summary.totalCalls.toLocaleString('zh-CN')}</b></div>
   <div class="stat">总输入 / 输出 Token<b>${summary.totalPrompt.toLocaleString('zh-CN')} / ${summary.totalCompletion.toLocaleString('zh-CN')}</b></div>
   <div class="stat">总 Token<b>${summary.totalTokens.toLocaleString('zh-CN')}</b></div>
   <div class="stat">估算总费用<b>¥${summary.totalCostYuan.toFixed(4)}</b></div>
  </div>
  <table>
   <thead><tr><th>能力角色</th><th>模型 / 渠道</th><th>调用次数</th><th>输入 / 输出 Token</th><th>平均耗时</th><th>估算费用</th></tr></thead>
   <tbody>${groupRows || '<tr><td colspan="6" style="color:var(--sub)">暂无调用记录</td></tr>'}</tbody>
  </table>
  ${recentRows ? `<details style="margin-top:10px"><summary style="cursor:pointer;font-size:12.5px;color:var(--sub)">查看最近 ${summary.recent.length} 条调用流水</summary>
   <table style="margin-top:8px"><thead><tr><th>时间</th><th>角色</th><th>模型</th><th>Tokens</th><th>耗时</th><th>状态</th></tr></thead><tbody>${recentRows}</tbody></table>
  </details>` : ''}
 </div>
 ${renderTeamFooter()}
</div></body></html>`;
}

const _notice = { at: 0, ok: true, message: '' };
function setNotice(ok, msg) { _notice.at = Date.now(); _notice.ok = !!ok; _notice.message = String(msg || ''); }
function popNotice() {
  if (!_notice.at || Date.now() - _notice.at > 5 * 60 * 1000) return {};
  const out = _notice.ok ? { notice: _notice.message } : { error: _notice.message };
  _notice.at = 0;
  return out;
}

async function handleGateway(req, res, pathname, token) {
  if (pathname !== '/gateway' && !pathname.startsWith('/gateway/')) return false;
  if (req.method === 'GET' && pathname === '/gateway') {
    sendHtml(res, renderGatewayPage({ csrf: token, ...popNotice() }));
    return true;
  }
  if (req.method !== 'POST') return false;
  let form;
  try { form = await readForm(req, 256 * 1024); }
  catch (error) { res.writeHead(413); res.end('too large'); return true; }
  if (String(form.get('csrf') || '') !== String(token || '')) {
    res.writeHead(403); res.end('bad csrf'); return true;
  }
  try {
    if (pathname === '/gateway/save') {
      const roles = {};
      for (const key of Object.keys(gateway.ROLES)) roles[key] = String(form.get(`role_${key}`) || '').trim();
      const prices = {};
      for (const ch of llm.channelList()) {
        prices[ch.id] = {
          inputPerM: Number(form.get(`price_in_${ch.id}`) || 0),
          outputPerM: Number(form.get(`price_out_${ch.id}`) || 0),
        };
      }
      gateway.saveGatewayConfig({
        roles,
        failover: form.getAll('failover'),
        prices,
        enableFailover: String(form.get('enableFailover') || '') === '1',
      });
      setNotice(true, '模型网关路由与费用配置已保存');
    } else if (pathname === '/gateway/search') {
      webSearch.saveSearchConfig({
        provider: String(form.get('provider') || 'off'),
        endpoint: String(form.get('endpoint') || ''),
        apiKey: String(form.get('apiKey') || ''),
        maxResults: Number(form.get('maxResults') || 5),
      });
      setNotice(true, '联网搜索配置已保存');
    } else {
      return false;
    }
  } catch (error) {
    setNotice(false, String(error && error.message || error));
  }
  res.writeHead(303, { Location: '/gateway' });
  res.end();
  return true;
}

module.exports = { renderGatewayPage, handleGateway };

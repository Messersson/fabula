'use strict';

// 在线更新页面（/update）：检查远端新版本、显示更新日志、一键拉取并重启。
//
// web/ 下只有预构建产物，加不了按钮，所以页面由服务端直渲染（和 /backup、/trash 同理）。
// 具体 git 操作与重启/回滚在 update-engine.js 与 scripts/update-runner.cjs。
//
// 路由：
//   GET  /update            检查并显示（当前版本 / 远端版本 / 新提交 / 本地改动）
//   GET  /update?updating=1 重启等待页（轮询 /update/status，新版本就绪后自动刷新）
//   GET  /update/status     更新进度 JSON（重启等待页轮询用）
//   POST /update            执行更新：git pull --ff-only → 语法预检 → 重启 → 失败回滚

const statusPage = require('./status-page');
const log = require('./log');
const { escapeHtml, sendHtml, readForm } = statusPage;

const REPO_URL = 'https://github.com/Messersson/fabula';
const TEAM_NAME = '节点动力';
const TEAM_EMAIL = 'L20240610@outlook.com';
const STATE_FRESH_MS = 24 * 60 * 60 * 1000;
const RESTARTING_FRESH_MS = 10 * 60 * 1000;

const CSS = `
:root{color-scheme:light;--bg:#f6f7f9;--card:#fff;--ink:#1c1f23;--sub:#6b7280;--line:#e5e7eb;--brand:#1d4ed8;--ok:#0f6e56;--warn:#b42318}
*{box-sizing:border-box}
body{margin:0;padding:24px 20px 64px;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:960px;margin:0 auto}
.nav{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px;font-size:13px}
.nav a{color:var(--brand);text-decoration:none;padding:4px 10px;border-radius:999px;background:#eaf1f7}
.nav a:hover{background:#dbeafe}
h1{font-size:20px;margin:0 0 6px}
.lead{color:var(--sub);font-size:13px;margin:0 0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:14px;box-shadow:0 1px 2px rgba(16,24,40,.05)}
.card h2{font-size:15px;margin:0 0 10px}
.banner{padding:10px 12px;border-radius:8px;margin-bottom:12px;font-size:13px}
.banner--ok{background:#e9f7ee;color:var(--ok)}
.banner--bad{background:#fdecec;color:var(--warn)}
.banner--warn{background:#fff6e5;color:#8a5a00}
.kv{display:flex;gap:18px;flex-wrap:wrap;font-size:13px;color:var(--sub);margin-bottom:6px}
.kv b{color:var(--ink)}
code{background:#f0f0f2;padding:1px 5px;border-radius:4px;font-size:12px}
.btn{font:inherit;font-size:13px;padding:7px 16px;border-radius:8px;border:1px solid #d5d9df;background:#fff;cursor:pointer;text-decoration:none;color:var(--ink);display:inline-block}
.btn--primary{background:var(--brand);border-color:var(--brand);color:#fff}
.btn--primary[disabled]{opacity:.45;cursor:not-allowed}
.acts{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px}
ul.commits{list-style:none;margin:8px 0 0;padding:0;font-size:13px}
ul.commits li{padding:5px 0;border-bottom:1px dashed var(--line)}
ul.commits li:last-child{border-bottom:0}
ul.commits code{margin-right:6px}
.hint{font-size:12px;color:var(--sub)}
ul.plain{margin:6px 0 0;padding-left:18px;font-size:13px;color:var(--sub)}
.foot{margin-top:22px;font-size:12px;color:var(--sub);display:flex;gap:14px;flex-wrap:wrap}
.foot a{color:var(--brand);text-decoration:none}
`;

function fmtTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function shortCommit(commit) {
  return String(commit || '').slice(0, 7);
}

function renderNav() {
  return `<nav class="nav">
  <a href="/">📖 小说工作台</a>
  <a href="/docs">📄 文档工作台</a>
  <a href="/review">🧑‍⚖️ AI 评审团</a>
  <a href="/status">📊 任务状态</a>
  <a href="/gateway">⚙️ 模型网关</a>
  <a href="/backup">💾 备份与恢复</a>
  <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">🐙 GitHub 仓库</a>
</nav>`;
}

function renderFooter() {
  return `<div class="foot">
 <span>${escapeHtml(TEAM_NAME)}</span>
 <span>联系邮箱：<a href="mailto:${escapeHtml(TEAM_EMAIL)}">${escapeHtml(TEAM_EMAIL)}</a></span>
 <span>仓库：<a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${REPO_URL}</a></span>
</div>`;
}

function shell(title, body, script = '') {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Fabula</title>
<style>${CSS}</style></head>
<body><div class="wrap">${renderNav()}${body}${renderFooter()}</div>${script}</body></html>`;
}

function renderStateBanner(state) {
  if (!state || !state.phase) return '';
  const finishedAt = Number(state.finishedAt || state.startedAt || 0);
  const fresh = state.phase === 'restarting'
    ? Date.now() - Number(state.startedAt || 0) < RESTARTING_FRESH_MS
    : (finishedAt > 0 && Date.now() - finishedAt < STATE_FRESH_MS);
  if (!fresh) return '';
  const from = shortCommit(state.oldCommit);
  const to = shortCommit(state.newCommit);
  if (state.phase === 'restarting') {
    return `<div class="banner banner--warn"><b>正在重启服务以应用更新</b>（${escapeHtml(fmtTime(state.startedAt))} 开始，${escapeHtml(from)} → ${escapeHtml(to)}）。
 页面会在新版本就绪后自动刷新；也可以<a href="/update?updating=1">查看重启进度</a>。</div>`;
  }
  if (state.phase === 'done') {
    return `<div class="banner banner--ok"><b>更新成功</b>：${escapeHtml(from)} → ${escapeHtml(to)}（${escapeHtml(fmtTime(state.finishedAt))}）。${escapeHtml(state.message || '')}</div>`;
  }
  if (state.phase === 'rolled-back') {
    return `<div class="banner banner--bad"><b>更新失败，已回滚</b>：${escapeHtml(state.message || '')}（${escapeHtml(fmtTime(state.finishedAt))}）。当前仍运行在 ${escapeHtml(from)}。</div>`;
  }
  if (state.phase === 'pulled') {
    return `<div class="banner banner--warn"><b>代码已拉取</b>：${escapeHtml(from)} → ${escapeHtml(to)}（${escapeHtml(fmtTime(state.finishedAt))}）。${escapeHtml(state.message || '请手动重启服务后生效')}。</div>`;
  }
  if (state.phase === 'failed') {
    return `<div class="banner banner--bad"><b>更新未完成</b>：${escapeHtml(state.message || '更新失败')}</div>`;
  }
  return '';
}

function renderCurrentCard(info) {
  if (!info || !info.git) {
    return `<div class="card"><h2>当前版本</h2>
 <p class="hint">${escapeHtml((info && info.error) || '无法读取版本信息')}</p>
</div>`;
  }
  const head = info.headInfo || {};
  const remote = info.remoteInfo || {};
  const curVer = (info.current && info.current.version) || info.headShort || '-';
  const latVer = (info.latest && info.latest.version) || info.remoteShort || '';
  const rows = [
    `<span>分支 <b>${escapeHtml(info.branch || '-')}</b></span>`,
    `<span>当前版本 <code>${escapeHtml(curVer)}</code></span>`,
    remote.hash ? `<span>远端版本 <code>${escapeHtml(latVer || remote.hash)}</code></span>` : '',
  ].filter(Boolean).join('');
  const curLine = head.subject
    ? `<div class="hint">当前提交：<code>${escapeHtml(info.headShort || '-')}</code> ${escapeHtml(head.subject)}${head.date ? `（${escapeHtml(head.date)}）` : ''}</div>`
    : '';
  const remoteLine = remote.subject
    ? `<div class="hint">远端提交：<code>${escapeHtml(info.remoteShort || '-')}</code> ${escapeHtml(remote.subject)}${remote.author ? ` · ${escapeHtml(remote.author)}` : ''}${remote.date ? `（${escapeHtml(remote.date)}）` : ''}</div>`
    : '';
  return `<div class="card">
 <h2>当前版本</h2>
 <div class="kv">${rows}</div>
 ${curLine}${remoteLine}
</div>`;
}

function renderCheckCard({ csrf, enabled, info }) {
  if (!enabled) {
    return `<div class="card">
 <h2>检查更新</h2>
 <div class="banner banner--warn"><b>在线更新未开启</b></div>
 <p class="hint">本机回环访问（默认 <code>127.0.0.1</code>）默认开启在线更新；对外监听（如 <code>BIND=0.0.0.0</code>）默认关闭，
 需要设置环境变量 <code>FABULA_UPDATE_ENABLED=1</code> 后重启服务才会启用。页面仍受访问口令与 CSRF 令牌保护。</p>
</div>`;
  }
  if (!info || !info.git) {
    return `<div class="card">
 <h2>检查更新</h2>
 <div class="banner banner--bad">${escapeHtml((info && info.error) || '当前不是 Git 仓库部署，无法在线更新')}</div>
 <p class="hint">在线更新要求服务器上的部署目录是用 <code>git clone</code> 拉下来的仓库，并且装有 Git 且能访问 GitHub。
 如果是压缩包拷贝或 Docker 镜像部署，请改用 <code>git clone</code> 部署或走镜像更新。</p>
</div>`;
  }
  if (info.fetchError) {
    return `<div class="card">
 <h2>检查更新</h2>
 <div class="banner banner--bad">无法连接远端仓库：${escapeHtml(info.fetchError)}</div>
 <p class="hint">请检查服务器网络、Git 凭据（HTTPS 令牌 / SSH deploy key）以及远端地址是否可达。</p>
 <div class="acts"><a class="btn" href="/update?check=1">重新检查</a></div>
</div>`;
  }
  const dirtyBlock = info.dirty
    ? `<div class="banner banner--warn">部署目录有 ${info.dirtyFiles.length} 个已跟踪文件存在未提交的本地改动，更新会被拒绝：
 <ul class="plain">${info.dirtyFiles.map((f) => `<li><code>${escapeHtml(f)}</code></li>`).join('')}</ul>
 请先在服务器上提交或还原这些改动。</div>`
    : '';
  const diverged = info.ahead > 0 && info.behind > 0
    ? `<div class="banner banner--warn">本地分支与远端已分叉（领先 ${info.ahead} 个提交、落后 ${info.behind} 个提交），无法快进更新。</div>`
    : '';
  if (info.behind > 0) {
    const curVer = (info.current && info.current.version) || info.headShort || '-';
    const latVer = (info.latest && info.latest.version) || info.remoteShort || '-';
    const verSummary = info.code_only_update
      ? `有代码更新，无新版本号（落后 ${info.behind} 个提交）`
      : `当前 ${curVer} → 最新 ${latVer}`;
    const list = info.commits.length
      ? `<ul class="commits">${info.commits.map((c) => `<li><code>${escapeHtml(c.hash)}</code>${escapeHtml(c.subject)}${c.author ? ` <span class="hint">· ${escapeHtml(c.author)}</span>` : ''}${c.date ? ` <span class="hint">${escapeHtml(String(c.date).slice(0, 16))}</span>` : ''}</li>`).join('')}</ul>`
      : '';
    const blocked = info.dirty || !!diverged;
    const form = `<form method="post" action="/update" onsubmit="return confirm('将从 GitHub 仓库拉取最新代码并重启 Fabula 服务，确定继续？')">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <div class="acts"><button class="btn--primary" type="submit"${blocked ? ' disabled' : ''}>立即更新到最新版</button>
  <a class="btn" href="/update">重新检查</a></div>
 </form>`;
    return `<div class="card">
 <h2>检查更新</h2>
 <div class="banner banner--ok">${escapeHtml(verSummary)} · 发现 <b>${info.behind}</b> 个新提交（<code>${escapeHtml(info.headShort || '-')}</code> → <code>${escapeHtml(info.remoteShort || '-')}</code>${info.ahead > 0 ? `，本地领先 ${info.ahead} 个` : ''}）</div>
 ${dirtyBlock}${diverged}
 ${list}
 ${form}
</div>`;
  }
  if (info.ahead > 0) {
    return `<div class="card">
 <h2>检查更新</h2>
 <div class="banner banner--ok">本地有 ${info.ahead} 个未推送提交（领先远端 ${info.ahead} 个），远端没有可拉取的新版本。</div>
 <div class="acts"><a class="btn" href="/update?check=1">重新检查</a></div>
</div>`;
  }
  const upToDateVer = (info.current && info.current.version) || info.headShort || '-';
  return `<div class="card">
 <h2>检查更新</h2>
 <div class="banner banner--ok">已是最新版本 <code>${escapeHtml(upToDateVer)}</code>（<code>${escapeHtml(info.headShort || '-')}</code>）。</div>
 ${dirtyBlock}
 <div class="acts"><a class="btn" href="/update?check=1">重新检查</a></div>
</div>`;
}

function renderHowCard() {
  return `<div class="card">
 <h2>更新会做什么</h2>
 <ul class="plain">
  <li><code>git fetch origin</code> 比对远端新提交，先把更新日志列出来，不会自动改任何文件；</li>
  <li>点「立即更新」后执行 <code>git pull --ff-only origin &lt;分支&gt;</code>：只允许快进，有本地改动或与远端分叉会直接拒绝；</li>
  <li>对本次改动过的 JS 做 <code>node --check</code> 语法预检，不通过立即 <code>git reset --hard</code> 回滚；</li>
  <li>重启服务：裸跑由更新助手拉起新进程；systemd / pm2 / Docker 下退出后由守护者拉起（可用 <code>FABULA_UPDATE_RESTART=exit</code> 强制）；</li>
  <li>轮询 <code>/healthz</code>，失败自动 <code>git reset --hard</code> 回滚到更新前提交；</li>
  <li>只动代码：<code>data/</code>、<code>config.json</code> 已被 <code>.gitignore</code> 忽略，<code>git pull</code> 不会碰；数据库迁移仍由启动时自动执行（迁移前自动快照）。</li>
  <li>Docker 提示：容器内在线更新会直接更新当前容器的 <code>/app</code>；若后续在宿主机重建镜像（<code>docker compose up -d --build</code>），请先在宿主机执行 <code>git pull</code>，避免重建后回退到旧镜像代码。</li>
 </ul>
</div>`;
}

function renderUpdatePage({ csrf = '', enabled = true, info = null, state = null, notice = '', error = '' } = {}) {
  const banner = error
    ? `<div class="banner banner--bad">${escapeHtml(error)}</div>`
    : (notice ? `<div class="banner banner--ok">${escapeHtml(notice)}</div>` : '');
  const body = `<h1>检查更新</h1>
<p class="lead">从 GitHub 仓库拉取最新版到服务器并重启生效。更新只动代码，书稿、数据库与配置不受影响。</p>
${banner}
${renderStateBanner(state)}
${renderCurrentCard(info)}
${renderCheckCard({ csrf, enabled, info })}
${renderHowCard()}`;
  return shell('检查更新', body);
}

function renderUpdatingPage({ target = '' } = {}) {
  const safeTarget = String(target || '').replace(/[^0-9a-f]/gi, '').slice(0, 12);
  const body = `<h1>正在更新</h1>
<p class="lead">服务正在重启以应用新版本，本页会自动刷新。</p>
<div class="card">
 <h2>等待新版本就绪…</h2>
 <p class="hint" id="updMsg">旧进程正在退出并拉起新服务，通常只需要几秒钟。请保持本页打开。</p>
 <div class="acts"><a class="btn" href="/update">手动刷新</a></div>
</div>`;
  const script = `<script>
(function () {
  var target = ${JSON.stringify(safeTarget)};
  var started = Date.now();
  var msg = document.getElementById('updMsg');
  function done() { window.location.href = '/update'; }
  function poll() {
    if (Date.now() - started > 60000) {
      msg.textContent = '等待超时：服务可能没有自动拉起。请查看 data/update.log 与 data/update-server.log，或手动重启 Fabula 服务。';
      return;
    }
    fetch('/update/status', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j) { setTimeout(poll, 800); return; }
      if (j.phase === 'done' || j.phase === 'rolled-back' || j.phase === 'pulled') { done(); return; }
      if (target && j.head === target) { done(); return; }
      setTimeout(poll, 800);
    }).catch(function () { setTimeout(poll, 800); });
  }
  setTimeout(poll, 1000);
})();
</script>`;
  return shell('正在更新', body, script);
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function isIpAllowed(req, env = process.env) {
  const raw = String(env.FABULA_UPDATE_ALLOW_IPS || '').trim();
  if (!raw) return true;
  const allow = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  const addr = String(req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return allow.has(addr) || allow.has(String(req.socket && req.socket.remoteAddress || ''));
}

function readCsrfFromReq(req, form) {
  const header = String((req.headers && (req.headers['x-fabula-csrf'] || req.headers['x-csrf-token'])) || '').trim();
  if (header) return header;
  return form ? String(form.get('csrf') || '') : '';
}

async function handleUpdate(req, res, pathname, token, options = {}) {
  const engine = options.engine || require('./update-engine');
  const enabled = options.enabled !== undefined ? !!options.enabled : engine.isUpdateEnabled({ bind: options.bind });
  const u = new URL(req.url, 'http://localhost');
  if (!isIpAllowed(req)) {
    sendJson(res, { ok: false, error: '当前 IP 不在允许更新的白名单内' }, 403);
    return true;
  }

  if (req.method === 'GET' && pathname === '/update/version') {
    try {
      const ver = await engine.getCurrentVersion();
      sendJson(res, { ...ver, enabled });
    } catch (error) {
      sendJson(res, { ok: false, version: 'v0.0.0-dev', enabled, error: String(error && error.message || error) });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/update/check') {
    try {
      const info = await engine.checkForUpdate({ doFetch: true });
      sendJson(res, { ...info, enabled });
    } catch (error) {
      sendJson(res, {
        ok: false, git: false, enabled, has_update: false, behind_count: 0, tag_changed: false,
        current: { version: 'v0.0.0-dev', commit: '', commit_date: '' },
        latest: { version: 'v0.0.0-dev', commit: '', message: '', author: '', commit_time: '' },
        checked_at: new Date().toISOString(),
        error: String(error && error.message || error),
      });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/update') {
    if (u.searchParams.get('updating') === '1') {
      const state = engine.readState();
      sendHtml(res, renderUpdatingPage({ target: state && state.newCommit ? String(state.newCommit) : '' }));
      return true;
    }
    let info = null;
    try {
      info = await engine.checkForUpdate({ doFetch: enabled && u.searchParams.get('check') === '1' });
    } catch (error) {
      info = { git: true, ok: false, fetchError: `检查更新失败：${error.message || error}` };
    }
    sendHtml(res, renderUpdatePage({ csrf: token, enabled, info, state: engine.readState() }));
    return true;
  }

  if (req.method === 'GET' && pathname === '/update/status') {
    const state = engine.readState();
    let head = '';
    let version = 'v0.0.0-dev';
    try { head = await engine.currentHead(); }
    catch (error) { log.debug('update', '读取当前提交失败', error); }
    if (typeof engine.getCurrentVersion === 'function') {
      try {
        const ver = await engine.getCurrentVersion();
        if (ver && ver.version) version = ver.version;
      } catch (error) { log.debug('update', '读取当前版本失败', error); }
    }
    sendJson(res, {
      head: head || '',
      version,
      phase: (state && state.phase) || '',
      message: (state && state.message) || '',
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/update/run') {
    if (readCsrfFromReq(req, null) !== String(token || '')) {
      sendJson(res, { ok: false, error: 'bad csrf' }, 403);
      return true;
    }
    if (!enabled) {
      sendJson(res, { ok: false, error: '在线更新未开启：请设置 FABULA_UPDATE_ENABLED=1 后重启服务' }, 403);
      return true;
    }
    if (!engine.tryAcquireLock()) {
      sendJson(res, { ok: false, error: '已有更新任务正在执行中，请勿并发触发' }, 409);
      return true;
    }
    const logs = [];
    try {
      logs.push('1. 检查远端版本与工作区状态...');
      const info = await engine.checkForUpdate({ doFetch: true });
      if (!info.git) { sendJson(res, { ok: false, logs, error: info.error || '当前目录不是 Git 仓库' }, 400); return true; }
      if (info.fetchError) { sendJson(res, { ok: false, logs, error: `无法连接远端仓库：${info.fetchError}` }, 502); return true; }
      const inContainer = process.env.FABULA_CONTAINER === '1';
      if (info.dirty && inContainer && info.head) {
        logs.push(`容器环境检测到镜像层差异（${(info.dirtyFiles || []).join(', ')}），自动对齐 HEAD...`);
        await engine.rollbackHard(info.head);
      } else if (info.dirty) {
        const files = (info.dirtyFiles || []).join(', ');
        sendJson(res, { ok: false, logs, error: `部署目录存在未提交改动${files ? `（${files}）` : ''}，已拒绝更新` }, 400);
        return true;
      }
      if (info.ahead > 0 && info.behind > 0) {
        sendJson(res, { ok: false, logs, error: `分支已分叉（领先 ${info.ahead} / 落后 ${info.behind}），无法快进` }, 400);
        return true;
      }
      if (!info.has_update) {
        logs.push(`当前已是最新版本 ${info.current.version}`);
        sendJson(res, { ok: true, phase: 'up-to-date', logs, current: info.current });
        return true;
      }
      logs.push(`2. 拉取代码（${info.current.version} → ${info.latest.version}）...`);
      const pulled = await engine.pullUpdate({ branch: info.branch });
      if (pulled.output) logs.push(pulled.output);
      if (!pulled.ok) {
        sendJson(res, { ok: false, phase: 'failed', logs, error: pulled.error || 'git pull 失败' }, 500);
        return true;
      }
      logs.push('3. 执行语法预检（node --check）...');
      const pre = await engine.preflight({ from: pulled.oldCommit, to: pulled.newCommit });
      if (!pre.ok) {
        logs.push(`预检失败：${pre.errors.join('；')}，正在回滚...`);
        await engine.rollbackHard(pulled.oldCommit);
        const restored = await engine.getCurrentVersion();
        sendJson(res, { ok: false, phase: 'rolled-back', logs, current: restored, error: `语法检查未通过，已回滚：${pre.errors.join('；')}` }, 500);
        return true;
      }
      logs.push(`预检通过（已检查 ${pre.checked} 个 JS 文件）。`);
      const started = engine.beginRestart({
        oldCommit: pulled.oldCommit,
        newCommit: pulled.newCommit,
        port: options.port,
        mode: options.mode,
      });
      if (!started.ok) {
        logs.push(`启动更新助手失败，正在回滚到 ${pulled.oldCommit.slice(0, 7)}...`);
        await engine.rollbackHard(pulled.oldCommit);
        sendJson(res, { ok: false, phase: 'rolled-back', logs, error: started.error || '启动更新助手失败' }, 500);
        return true;
      }
      if (started.manual) {
        const afterVer = await engine.getCurrentVersion();
        logs.push('4. 已拉取最新代码，当前为手动重启模式，请重启服务生效。');
        sendJson(res, { ok: true, manual: true, phase: 'pulled', logs, current: afterVer });
        return true;
      }
      logs.push('4. 正在重启服务以应用新版本...');
      sendJson(res, {
        ok: true, manual: false, phase: 'restarting', logs,
        oldCommit: pulled.oldCommit, newCommit: pulled.newCommit,
      });
      if (typeof options.onRestart === 'function') setTimeout(options.onRestart, 500);
      return true;
    } finally {
      engine.releaseLock();
    }
  }

  if (req.method === 'POST' && pathname === '/update') {
    let form;
    try { form = await readForm(req, 16 * 1024); }
    catch (error) {
      res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('too large');
      return true;
    }
    if (String(form.get('csrf') || '') !== String(token || '')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('bad csrf');
      return true;
    }
    const fail = (message, status = 400) => sendHtml(res, renderUpdatePage({
      csrf: token, enabled, info: null, state: engine.readState(), error: message,
    }), status);
    if (!enabled) {
      fail('在线更新未开启：请设置环境变量 FABULA_UPDATE_ENABLED=1 后重启服务', 403);
      return true;
    }
    const state = engine.readState();
    if (state && state.phase === 'restarting' && Date.now() - Number(state.startedAt || 0) < RESTARTING_FRESH_MS) {
      res.writeHead(303, { Location: '/update?updating=1', 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    let info;
    try { info = await engine.checkForUpdate(); }
    catch (error) { fail(`检查更新失败：${error.message || error}`); return true; }
    if (!info.git) { fail(info.error || '当前目录不是 Git 仓库，无法在线更新'); return true; }
    if (info.fetchError) { fail(`无法连接远端仓库：${info.fetchError}`); return true; }
    if (info.dirty && process.env.FABULA_CONTAINER === '1' && info.head) {
      await engine.rollbackHard(info.head);
    } else if (info.dirty) {
      fail('部署目录有未提交的本地改动，已拒绝更新。请先在服务器上提交或还原这些文件后再试。');
      return true;
    }
    if (info.ahead > 0 && info.behind > 0) {
      fail(`本地分支与远端已分叉（领先 ${info.ahead} 个提交、落后 ${info.behind} 个提交），无法快进更新。请先在服务器上处理分支差异。`);
      return true;
    }
    if (!(info.behind > 0)) {
      sendHtml(res, renderUpdatePage({
        csrf: token, enabled, info, state: engine.readState(), notice: '当前已是最新版本，无需更新。',
      }));
      return true;
    }
    const pulled = await engine.pullUpdate({ branch: info.branch });
    if (!pulled.ok) {
      sendHtml(res, renderUpdatePage({
        csrf: token, enabled, info, state: engine.readState(),
        error: `拉取失败：${pulled.error || 'git pull 未成功'}${pulled.output ? `（${pulled.output.slice(0, 300)}）` : ''}`,
      }), 500);
      return true;
    }
    const pre = await engine.preflight({ from: pulled.oldCommit, to: pulled.newCommit });
    if (!pre.ok) {
      await engine.rollbackHard(pulled.oldCommit);
      sendHtml(res, renderUpdatePage({
        csrf: token, enabled, info, state: engine.readState(),
        error: `新版本语法检查未通过，已自动回滚到更新前版本：${pre.errors.join('；').slice(0, 300)}`,
      }), 500);
      return true;
    }
    const started = engine.beginRestart({
      oldCommit: pulled.oldCommit,
      newCommit: pulled.newCommit,
      port: options.port,
      mode: options.mode,
    });
    if (!started.ok) {
      sendHtml(res, renderUpdatePage({
        csrf: token, enabled, info, state: engine.readState(),
        error: started.error || '启动更新助手失败',
      }), 500);
      return true;
    }
    if (started.manual) {
      sendHtml(res, renderUpdatePage({
        csrf: token, enabled, info, state: engine.readState(),
        notice: '已拉取最新代码。当前为手动重启模式，请重启 Fabula 服务后生效。',
      }));
      return true;
    }
    res.writeHead(303, { Location: '/update?updating=1', 'Cache-Control': 'no-store' });
    res.end();
    if (typeof options.onRestart === 'function') setTimeout(options.onRestart, 500);
    return true;
  }

  return false;
}

module.exports = {
  REPO_URL,
  TEAM_NAME,
  TEAM_EMAIL,
  renderUpdatePage,
  renderUpdatingPage,
  handleUpdate,
};

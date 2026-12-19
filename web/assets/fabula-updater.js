(() => {
  'use strict';

  const csrfHeader = () => (window.__WX_IPC_TOKEN__ ? { 'X-Fabula-Csrf': window.__WX_IPC_TOKEN__ } : {});
  const safeText = (v, fallback = '') => (v == null || v === undefined ? fallback : String(v));

  let state = {
    version: '加载中…',
    hasUpdate: false,
    checking: false,
    updating: false,
    checkData: null,
  };

  function ensureStyles() {
    if (document.getElementById('__wx_upd_css')) return;
    const style = document.createElement('style');
    style.id = '__wx_upd_css';
    style.textContent = `
      #__wx_upd_group{display:inline-flex;align-items:center;gap:4px;margin-left:2px}
      .__wx_upd_ver{font-size:11.5px;padding:3px 8px;border-radius:999px;background:#f3f4f6;color:#374151;border:1px solid #e5e7eb;white-space:nowrap}
      .__wx_upd_btn{font:inherit;font-size:11.5px;padding:3px 8px;border-radius:999px;border:1px solid #d1d5db;background:#fff;color:#1f2937;cursor:pointer;white-space:nowrap}
      .__wx_upd_btn:hover:not(:disabled){background:#f9fafb;border-color:#9ca3af}
      .__wx_upd_btn:disabled{opacity:.48;cursor:not-allowed}
      .__wx_upd_btn.is-ready{background:#1d4ed8;border-color:#1d4ed8;color:#fff;font-weight:600}
      .__wx_upd_pop{position:fixed;top:52px;right:14px;z-index:9998;width:min(380px,calc(100vw - 24px));background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.14);padding:12px 14px;font-size:12.5px;color:#1f2937;line-height:1.6}
      .__wx_upd_pop h4{margin:0 0 6px;font-size:13.5px;display:flex;justify-content:space-between;align-items:center}
      .__wx_upd_close{border:0;background:none;color:#6b7280;cursor:pointer;font-size:15px;padding:0 4px}
      .__wx_upd_meta{color:#4b5563;font-size:12px;margin-top:4px;word-break:break-word}
      .__wx_upd_drawer{position:fixed;right:14px;bottom:14px;z-index:9999;width:min(440px,calc(100vw - 24px));background:#111827;color:#e5e7eb;border-radius:12px;box-shadow:0 14px 36px rgba(0,0,0,.28);padding:12px 14px;font-size:12px}
      .__wx_upd_drawer pre{margin:8px 0 0;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;line-height:1.5;color:#d1d5db}
    `;
    document.head.appendChild(style);
  }

  function renderControls() {
    const group = document.getElementById('__wx_upd_group');
    if (!group) return;
    const verEl = group.querySelector('.__wx_upd_ver');
    const chkEl = group.querySelector('[data-act="check"]');
    const runEl = group.querySelector('[data-act="run"]');
    if (verEl) verEl.textContent = `当前版本 ${safeText(state.version, 'v0.0.0-dev')}`;
    if (chkEl) {
      chkEl.disabled = state.checking || state.updating;
      chkEl.textContent = state.checking ? '检查中…' : '检查更新';
    }
    if (runEl) {
      runEl.disabled = !state.hasUpdate || state.checking || state.updating;
      runEl.classList.toggle('is-ready', Boolean(state.hasUpdate && !state.updating));
      runEl.textContent = state.updating ? '更新中…' : '立即更新';
    }
  }

  function showPopup(title, bodyHtml) {
    let pop = document.getElementById('__wx_upd_pop');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = '__wx_upd_pop';
      pop.className = '__wx_upd_pop';
      document.body.appendChild(pop);
    }
    pop.innerHTML = `<h4><span>${safeText(title)}</span><button type="button" class="__wx_upd_close" aria-label="关闭">×</button></h4><div>${bodyHtml}</div>`;
    pop.querySelector('.__wx_upd_close').onclick = () => pop.remove();
  }

  function esc(s) {
    return safeText(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  }

  async function loadCurrentVersion() {
    try {
      const r = await fetch('/update/version', { cache: 'no-store' });
      const j = await r.json();
      state.version = safeText(j && j.version, 'v0.0.0-dev');
    } catch {
      state.version = state.version === '加载中…' ? 'v0.0.0-dev' : state.version;
    }
    renderControls();
  }

  async function handleCheck() {
    if (state.checking || state.updating) return;
    state.checking = true;
    renderControls();
    try {
      const r = await fetch('/update/check', { cache: 'no-store' });
      const j = await r.json();
      state.checkData = j;
      const curVer = safeText(j && j.current && j.current.version, state.version || 'v0.0.0-dev');
      state.version = curVer;
      if (!j || !j.git) {
        state.hasUpdate = false;
        if (j && j.ok && j.latest && j.latest.hasTag) {
          const msg = j.has_update
            ? `<div><b>发现新版本 ${esc(j.latest.version)}</b>（当前 ${esc(curVer)}）</div><div class="__wx_upd_meta">Docker 部署请在宿主机执行：<br><code>git pull && docker compose up -d --build</code></div>`
            : `<div>已是最新版本 <b>${esc(curVer)}</b>（Docker 部署）</div>`;
          showPopup('检查更新', msg);
        } else {
          showPopup('检查更新', `<div>${esc((j && j.error) || '当前目录不是 Git 仓库，无法检查更新。')}</div>`);
        }
        return;
      }
      if (j.fetchError || j.error) {
        state.hasUpdate = false;
        showPopup('检查失败', `<div>无法访问远端仓库：${esc(j.fetchError || j.error)}</div>`);
        return;
      }
      if (j.has_update) {
        state.hasUpdate = true;
        const lat = j.latest || {};
        const headLine = j.code_only_update
          ? `<b>有代码更新，无新版本号</b>（落后 ${Number(j.behind_count || 0)} 个提交）`
          : `<b>当前 ${esc(curVer)} → 最新 ${esc(lat.version || curVer)}</b>（落后 ${Number(j.behind_count || 0)} 个提交）`;
        const meta = [
          lat.message ? `最新提交：${esc(lat.message)}` : '',
          lat.author ? `作者：${esc(lat.author)}` : '',
          lat.commit_time ? `时间：${esc(String(lat.commit_time).slice(0, 19))}` : '',
        ].filter(Boolean).join('<br>');
        showPopup('发现新版本', `<div>${headLine}</div>${meta ? `<div class="__wx_upd_meta">${meta}</div>` : ''}`);
      } else {
        state.hasUpdate = false;
        showPopup('检查更新', `<div>已是最新版本 <b>${esc(curVer)}</b></div><div class="__wx_upd_meta"><a href="/update" style="color:#1d4ed8">打开更新详情页 →</a></div>`);
      }
    } catch (e) {
      state.hasUpdate = false;
      showPopup('检查失败', `<div>网络或服务异常：${esc(e && e.message || e)}</div>`);
    } finally {
      state.checking = false;
      renderControls();
    }
  }

  function openLogDrawer(initialText) {
    let box = document.getElementById('__wx_upd_drawer');
    if (!box) {
      box = document.createElement('div');
      box.id = '__wx_upd_drawer';
      box.className = '__wx_upd_drawer';
      box.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center">
        <strong>在线更新日志</strong>
        <button type="button" class="__wx_upd_close" style="color:#9ca3af" aria-label="关闭">×</button>
      </div><pre></pre>`;
      box.querySelector('.__wx_upd_close').onclick = () => box.remove();
      document.body.appendChild(box);
    }
    const pre = box.querySelector('pre');
    pre.textContent = safeText(initialText);
    return (line) => {
      pre.textContent += (pre.textContent ? '\n' : '') + safeText(line);
      pre.scrollTop = pre.scrollHeight;
    };
  }

  async function waitForRestart(appendLog, targetCommit) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1200));
      try {
        const res = await fetch('/update/status', { cache: 'no-store' });
        if (!res.ok) continue;
        const st = await res.json();
        if (st.phase === 'done' || st.phase === 'pulled' || (targetCommit && st.head === targetCommit.slice(0, 7))) {
          appendLog(`服务已重启就绪，当前版本：${safeText(st.version, state.version)}`);
          await loadCurrentVersion();
          state.hasUpdate = false;
          renderControls();
          return;
        }
        if (st.phase === 'rolled-back') {
          appendLog(`更新回滚：${safeText(st.message || '新版本启动异常，已回滚到原版本')}`);
          await loadCurrentVersion();
          return;
        }
      } catch {
        /* 服务重启窗口期连接断开属正常现象，继续轮询 */
      }
    }
    appendLog('等待服务重启超时，请检查日志或手动刷新页面。');
  }

  async function handleRun() {
    if (!state.hasUpdate || state.updating) return;
    if (!window.confirm('确认立即拉取并更新到最新版本？更新期间服务将自动重启。')) return;
    state.updating = true;
    renderControls();
    const appendLog = openLogDrawer('开始执行在线更新…');
    try {
      const r = await fetch('/update/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...csrfHeader() },
        body: '{}',
      });
      const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
      if (Array.isArray(j.logs)) j.logs.forEach(appendLog);
      if (!r.ok || !j.ok) {
        appendLog(`更新未完成：${safeText(j.error || '未知错误')}`);
        await loadCurrentVersion();
        return;
      }
      if (j.phase === 'up-to-date' || j.manual) {
        if (j.current && j.current.version) state.version = j.current.version;
        state.hasUpdate = false;
        await loadCurrentVersion();
        return;
      }
      if (j.phase === 'restarting') {
        await waitForRestart(appendLog, j.newCommit || '');
      }
    } catch (e) {
      appendLog(`请求失败：${safeText(e && e.message || e)}`);
    } finally {
      state.updating = false;
      renderControls();
    }
  }

  function mountMoreTools(hdr, beforeNode) {
    if (!hdr || document.getElementById('__wx_more_tools')) return;
    ['__wx_trashlink', '__wx_backuplink', '__wx_updatelink'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.style.display = 'none';
    });
    const wrap = document.createElement('span');
    wrap.id = '__wx_more_tools';
    wrap.style.cssText = 'position:relative;display:inline-flex;align-items:center;margin-left:6px';
    wrap.innerHTML = `<button type="button" class="__wx_upd_btn" style="padding:4px 10px">更多工具 ▾</button>
      <div style="display:none;position:absolute;top:calc(100% + 6px);left:0;min-width:148px;background:#fff;border:1px solid #e5e7eb;border-radius:10px;box-shadow:0 10px 24px rgba(0,0,0,.12);padding:5px;z-index:9997;flex-direction:column;gap:2px">
        <a href="/gateway" style="display:block;padding:6px 10px;border-radius:7px;font-size:12.5px;color:#1f2937;text-decoration:none">⚙️ 模型网关</a>
        <a href="/status" style="display:block;padding:6px 10px;border-radius:7px;font-size:12.5px;color:#1f2937;text-decoration:none">📊 任务状态</a>
        <a href="/backup" style="display:block;padding:6px 10px;border-radius:7px;font-size:12.5px;color:#1f2937;text-decoration:none">💾 备份与恢复</a>
        <a href="/trash" style="display:block;padding:6px 10px;border-radius:7px;font-size:12.5px;color:#1f2937;text-decoration:none">🗑 回收站</a>
        <a href="/update" style="display:block;padding:6px 10px;border-radius:7px;font-size:12.5px;color:#1f2937;text-decoration:none">🔄 更新详情</a>
      </div>`;
    const btn = wrap.querySelector('button');
    const menu = wrap.querySelector('div');
    btn.onclick = (e) => {
      e.stopPropagation();
      menu.style.display = menu.style.display === 'flex' ? 'none' : 'flex';
    };
    document.addEventListener('click', () => { menu.style.display = 'none'; });
    if (beforeNode && beforeNode.parentElement === hdr) hdr.insertBefore(wrap, beforeNode);
    else hdr.appendChild(wrap);
  }

  function mount() {
    const repoLink = document.getElementById('__wx_repolink');
    const hdr = (repoLink && repoLink.parentElement) || document.querySelector('.header');
    if (!hdr || document.getElementById('__wx_upd_group')) return;
    ensureStyles();
    const group = document.createElement('span');
    group.id = '__wx_upd_group';
    group.innerHTML = `<span class="__wx_upd_ver">当前版本 ${esc(state.version)}</span>
      <button type="button" class="__wx_upd_btn" data-act="check">检查更新</button>
      <button type="button" class="__wx_upd_btn" data-act="run" disabled>立即更新</button>`;
    group.querySelector('[data-act="check"]').onclick = handleCheck;
    group.querySelector('[data-act="run"]').onclick = handleRun;
      if (repoLink && repoLink.parentElement === hdr) hdr.insertBefore(group, repoLink.nextSibling);
      else hdr.appendChild(group);
      const dupLink = document.getElementById('__wx_updatelink');
      if (dupLink) dupLink.style.display = 'none';
      mountMoreTools(hdr, repoLink);
      renderControls();
  }

  loadCurrentVersion();
  if (document.body) mount();
  new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
})();

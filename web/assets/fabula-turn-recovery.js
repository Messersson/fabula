import { u as useStore } from '/assets/index-CS9FKb-w.js';

(() => {
  const BAR_ID = '__wx_turn_recovery';
  const AUTO_KEY = 'wx_auto_retry';
  const autoTried = new Set();
  let busy = false;

  function autoRetryOn() {
    try { return localStorage.getItem(AUTO_KEY) === '1'; } catch (e) { return false; }
  }

  // 自动重试：只对「刚刚发生的流式报错」触发，每条用户消息最多一次，避免循环。
  function maybeAutoRetry(hit) {
    if (!autoRetryOn() || busy || !hit || !hit.errMsg || !hit.errMsg.streamError) return;
    const key = String(hit.userMsg && hit.userMsg.id || '');
    if (!key || autoTried.has(key)) return;
    const code = String(hit.errMsg.streamError.code || '');
    if (code === 'CANCELLED') return;
    autoTried.add(key);
    window.setTimeout(() => { handleRetry(); }, 1500);
  }

  function ensureCss() {
    if (document.getElementById('__wx_turn_recovery_css')) return;
    const style = document.createElement('style');
    style.id = '__wx_turn_recovery_css';
    style.textContent = `
      #${BAR_ID}{max-width:740px;margin:6px auto 18px;padding:10px 14px;border-radius:12px;border:1px solid #fed7aa;background:#fff7ed;color:#9a3412;font-size:13px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;box-shadow:0 2px 8px rgba(154,52,18,.06)}
      #${BAR_ID} .__wx_tr_btns{display:inline-flex;gap:8px;flex-wrap:wrap}
      #${BAR_ID} button{font:inherit;font-size:12.5px;padding:5px 12px;border-radius:999px;cursor:pointer;border:1px solid #fdba74;background:#fff;color:#9a3412;transition:filter .15s}
      #${BAR_ID} button.__wx_tr_pri{background:#ea580c;border-color:#ea580c;color:#fff;font-weight:600}
      #${BAR_ID} button:hover:not(:disabled){filter:brightness(.96)}
      #${BAR_ID} button:disabled{opacity:.55;cursor:not-allowed}
    `;
    document.head.appendChild(style);
  }

  function findFailedTurn(state) {
    if (!state || !state.sessionId || state.streaming) return null;
    if (state.messagesLoadingSessionId === state.sessionId) return null;
    if (state.sessionRuns && state.sessionRuns[state.sessionId]) return null;
    const msgs = Array.isArray(state.messages) ? state.messages : [];
    if (!msgs.length) return null;
    const last = msgs[msgs.length - 1];
    if (last.role === 'user') {
      return { userMsg: last, errMsg: null };
    }
    if (last.role === 'assistant') {
      const text = String(last.content || '').trim();
      const isErr = text.startsWith('⚠️') || Boolean(last.streamError);
      if (isErr) {
        const prev = [...msgs.slice(0, -1)].reverse().find((m) => m.role === 'user') || null;
        if (prev) return { userMsg: prev, errMsg: last };
      }
    }
    return null;
  }

  function normalizeUserCtx(userMsg) {
    const raw = userMsg && userMsg.context;
    if (Array.isArray(raw)) return { skills: [], files: raw, webSearch: false };
    return raw && typeof raw === 'object' ? raw : { skills: [], files: [], webSearch: false };
  }

  async function doRollback(sessionId, localMsgs) {
    const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    let nextMsgs = null;
    if (invoke) {
      const res = await invoke('rollback_last_user_turn', { sessionId });
      if (res && Array.isArray(res.messages)) nextMsgs = res.messages;
    }
    if (!nextMsgs) {
      nextMsgs = localMsgs.slice();
      if (nextMsgs.length && nextMsgs[nextMsgs.length - 1].role === 'assistant') nextMsgs.pop();
      if (nextMsgs.length && nextMsgs[nextMsgs.length - 1].role === 'user') nextMsgs.pop();
    }
    const skillsCheck = nextMsgs.some((m) => {
      const c = normalizeUserCtx(m);
      return Array.isArray(c.skills) && (c.skills.includes('新书共创') || c.skills.includes('设定整理'));
    });
    const hasSavedSetup = nextMsgs.some((m) => m.result && m.result.bookSetup && m.result.bookSetup.saved);
    useStore.setState((prev) => ({
      messages: prev.sessionId === sessionId ? nextMsgs : prev.messages,
      messagesBySession: { ...(prev.messagesBySession || {}), [sessionId]: nextMsgs },
      ...(skillsCheck && !hasSavedSetup ? { onboardingActive: true } : {}),
    }));
    return nextMsgs;
  }

  async function handleRetry() {
    if (busy) return;
    const state = useStore.getState();
    const hit = findFailedTurn(state);
    if (!hit || !hit.userMsg) return;
    busy = true;
    syncBar();
    try {
      const sessionId = state.sessionId;
      const userMsg = hit.userMsg;
      const ctx = normalizeUserCtx(userMsg);
      const skills = Array.isArray(ctx.skills) ? ctx.skills : [];
      await doRollback(sessionId, state.messages);
      if (skills.includes('新书共创') || skills.includes('设定整理')) {
        useStore.setState({
          onboardingActive: true,
          onboardingSkill: skills.includes('设定整理') ? '设定整理' : '新书共创',
        });
      }
      await useStore.getState().runChat({
        text: ctx.rawMessage || userMsg.content,
        displayText: ctx.displayText || userMsg.content,
        skills,
        skillSelection: ctx.skillSelection,
        humanizeOverride: ctx.humanizeOverride,
        files: Array.isArray(ctx.files) ? ctx.files : [],
        webSearch: Boolean(ctx.webSearch),
        runId: ctx.runId,
        clearComposer: false,
      });
    } catch (err) {
      const st = useStore.getState();
      if (st && typeof st.showToast === 'function') {
        st.showToast(`重试失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      busy = false;
      syncBar();
    }
  }

  async function handleUndoToPrev() {
    if (busy) return;
    const state = useStore.getState();
    const hit = findFailedTurn(state);
    if (!hit || !hit.userMsg) return;
    busy = true;
    syncBar();
    try {
      const userMsg = hit.userMsg;
      const ctx = normalizeUserCtx(userMsg);
      const disp = String(ctx.displayText || userMsg.content || '').trim();
      const isOptionClick = /^(?:确认选择|采用走向)[：:]/.test(disp);
      await doRollback(state.sessionId, state.messages);
      if (!isOptionClick && disp) {
        useStore.setState({ inputText: disp });
      }
    } catch (err) {
      const st = useStore.getState();
      if (st && typeof st.showToast === 'function') {
        st.showToast(`撤回失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      busy = false;
      syncBar();
    }
  }

  function removeBar() {
    const old = document.getElementById(BAR_ID);
    if (old) old.remove();
  }

  function syncBar() {
    const state = useStore.getState();
    const hit = findFailedTurn(state);
    const scroll = document.querySelector('.msgscroll');
    if (!hit || !scroll) {
      removeBar();
      return;
    }
    ensureCss();
    let bar = document.getElementById(BAR_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = BAR_ID;
      bar.innerHTML = `
        <span>⚠️ 当前轮次未完成（网络错误或连接中断），可重试本轮或撤回重新选择</span>
        <span class="__wx_tr_btns">
          <label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" data-act="auto"> 失败后自动重试一次</label>
          <button type="button" class="__wx_tr_pri" data-act="retry">🔄 重试本轮</button>
          <button type="button" data-act="undo">↩️ 撤回重选</button>
        </span>
      `;
      const autoBox = bar.querySelector('[data-act="auto"]');
      autoBox.checked = autoRetryOn();
      autoBox.onchange = () => {
        try { localStorage.setItem(AUTO_KEY, autoBox.checked ? '1' : '0'); } catch (e) { /* 可忽略：隐私模式下无法写 localStorage */ }
      };
      bar.querySelector('[data-act="retry"]').onclick = handleRetry;
      bar.querySelector('[data-act="undo"]').onclick = handleUndoToPrev;
      scroll.appendChild(bar);
      scroll.scrollTop = scroll.scrollHeight;
    } else if (bar.parentElement !== scroll) {
      scroll.appendChild(bar);
    }
    bar.querySelectorAll('button').forEach((b) => { b.disabled = busy; });
    maybeAutoRetry(hit);
  }

  useStore.subscribe(() => {
    window.requestAnimationFrame(syncBar);
  });
  new MutationObserver(() => syncBar()).observe(document.documentElement, { childList: true, subtree: true });
  if (document.body) syncBar();
})();

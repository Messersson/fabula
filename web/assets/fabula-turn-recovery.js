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
      const partial = hit.errMsg
        ? String(hit.errMsg.content || '').replace(/\n*⚠️[^\n]*$/g, '').trim()
        : '';
      if (partial.length >= 100) {
        const origin = String(ctx.rawMessage || userMsg.content || '');
        const contText = `【接续】上一轮生成中途断流了。请紧接下面已写出的末尾继续往下写，不要重复已写内容，不要重新开头，也不要先说明或总结，直接从断点处接着写。\n\n【原始要求】\n${origin.slice(0, 600)}\n\n【已写内容末尾】\n${partial.slice(-1500)}`;
        await useStore.getState().runChat({
          text: contText,
          displayText: '接着上文继续写（上一段生成中断）',
          skills,
          skillSelection: ctx.skillSelection,
          humanizeOverride: ctx.humanizeOverride,
          files: Array.isArray(ctx.files) ? ctx.files : [],
          webSearch: Boolean(ctx.webSearch),
          clearComposer: false,
        });
        return;
      }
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

  function inferNextBodyName(state, content) {
    const m = /第\s*(\d+)\s*章/.exec(String(content || '').slice(0, 120));
    if (m) return `第${m[1]}章.md`;
    const tree = Array.isArray(state.tree) ? state.tree : [];
    const bodyGroup = tree.find((g) => g && g.dir === '正文');
    const files = bodyGroup && Array.isArray(bodyGroup.files) ? bodyGroup.files : [];
    let maxCh = 0;
    for (const f of files) {
      const fm = /第\s*(\d+)\s*章/.exec(String(f && f.name || ''));
      if (fm) maxCh = Math.max(maxCh, Number(fm[1]) || 0);
    }
    return `第${Math.max(maxCh + 1, files.length + 1)}章.md`;
  }

  function mergeWithPreviousPartial(msgs, msgId, cleanBody) {
    const idx = msgs.findIndex((m) => m && m.id === msgId);
    if (idx < 2) return cleanBody;
    const prevUser = msgs[idx - 1];
    const prevAsst = msgs[idx - 2];
    if (!prevUser || prevUser.role !== 'user' || !prevAsst || prevAsst.role !== 'assistant') return cleanBody;
    if (!/接着上文继续写/.test(String(prevUser.content || ''))) return cleanBody;
    const head = String(prevAsst.content || '').replace(/\n*⚠️[^\n]*$/g, '').trim();
    if (!head || head.length < 20) return cleanBody;
    // 去掉续写开头可能重复的前半段尾句（最多对比末尾 60 字）
    let tail = cleanBody;
    const maxOverlap = Math.min(60, head.length, tail.length);
    for (let k = maxOverlap; k >= 6; k -= 1) {
      if (head.endsWith(tail.slice(0, k))) {
        tail = tail.slice(k).trimStart();
        break;
      }
    }
    return `${head}${tail.startsWith('\n') ? '' : '\n'}${tail}`.trim();
  }

  function syncSaveToBodyButtons() {
    const state = useStore.getState();
    if (!state || !state.bookId || state.streaming) return;
    const msgs = Array.isArray(state.messages) ? state.messages : [];
    document.querySelectorAll('.aimsg').forEach((node) => {
      if (node.querySelector('.savedoc, .askopts, .booksetup, [data-wx-savebody]')) return;
      if (node.querySelector('.aimsg__body--streaming')) return;
      const acts = node.querySelector('.aimsg__acts');
      if (!acts) return;
      const msgId = node.getAttribute('data-message-id');
      const msg = msgs.find((m) => m.id === msgId);
      const raw = String((msg && msg.content) || '').trim();
      if (raw.length < 200 || raw.startsWith('⚠️')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-ghost';
      btn.setAttribute('data-wx-savebody', '1');
      const isMerged = msgs.findIndex((m) => m && m.id === msgId) >= 2
        && /接着上文继续写/.test(String((msgs[msgs.findIndex((m) => m && m.id === msgId) - 1] || {}).content || ''));
      btn.textContent = isMerged ? '合并前文并存入正文' : '存入小说正文';
      btn.onclick = async () => {
        const st = useStore.getState();
        const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
        if (!invoke || !st.bookId) return;
        const clean = raw.replace(/\n+(?:#{1,3}\s*)?下一步[\s\S]*$/, '').trim();
        const mergedContent = mergeWithPreviousPartial(Array.isArray(st.messages) ? st.messages : [], msgId, clean);
        const defaultName = inferNextBodyName(st, mergedContent);
        const name = window.prompt('保存到「小说正文」的文件名：', defaultName);
        if (!name || !name.trim()) return;
        btn.disabled = true;
        btn.textContent = '保存中…';
        try {
          await invoke('save_doc', { bookId: st.bookId, group: '正文', name: name.trim(), content: mergedContent });
          if (typeof st.refreshTree === 'function') await st.refreshTree();
          if (typeof st.showToast === 'function') st.showToast(`已存入「小说正文 / ${name.trim()}」`);
          btn.textContent = '已存入正文';
        } catch (err) {
          btn.disabled = false;
          btn.textContent = isMerged ? '合并前文并存入正文' : '存入小说正文';
          if (typeof st.showToast === 'function') st.showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
        }
      };
      acts.appendChild(btn);
    });
  }

  function syncBar() {
    syncSaveToBodyButtons();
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

  let _syncTimer = null;
  function scheduleSync() {
    if (_syncTimer) return;
    _syncTimer = window.setTimeout(() => {
      _syncTimer = null;
      syncBar();
    }, 150);
  }
  useStore.subscribe(scheduleSync);
  new MutationObserver(scheduleSync).observe(document.documentElement, { childList: true, subtree: true });
  if (document.body) syncBar();
})();

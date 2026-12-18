import { u as useStore } from '/assets/index-CS9FKb-w.js';

// 生成卡住守护：流式生成静默一段时间后，在对话底部提示，并提供
// 「继续等待 / 停止并保留 / 停止后接着写」。接着写 = 把已写出的末尾作为前文，让模型紧接着往下写。
(() => {
  const BAR_ID = '__wx_stall_guard';
  const CHECK_MS = 2000;
  const DEFAULT_STALL_MS = 60000;
  const TAIL_CHARS = 1500;

  let lastSig = '';
  let lastChangeAt = Date.now();
  let lastSession = '';
  let snoozeUntil = 0;
  let busy = false;

  const stallMs = () => {
    // 调试/个性化：?stall=秒数 或 localStorage.wx_stall_sec 可调整卡住判定时长
    let sec = NaN;
    try { sec = Number(new URLSearchParams(location.search).get('stall')); } catch (e) { /* 可忽略 */ }
    if (!Number.isFinite(sec) || sec <= 0) {
      try { sec = Number(localStorage.getItem('wx_stall_sec')); } catch (e) { sec = NaN; }
    }
    if (Number.isFinite(sec) && sec >= 1) return sec * 1000;
    const n = Number(window.__WX_STALL_MS);
    return Number.isFinite(n) && n >= 1000 ? n : DEFAULT_STALL_MS;
  };

  function ensureCss() {
    if (document.getElementById('__wx_stall_css')) return;
    const style = document.createElement('style');
    style.id = '__wx_stall_css';
    style.textContent = `
      #${BAR_ID}{max-width:740px;margin:6px auto 18px;padding:10px 14px;border-radius:12px;border:1px solid #fde68a;background:#fffbeb;color:#92400e;font-size:13px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;box-shadow:0 2px 8px rgba(146,64,14,.08)}
      #${BAR_ID} .__wx_sg_btns{display:inline-flex;gap:8px;flex-wrap:wrap}
      #${BAR_ID} button{font:inherit;font-size:12.5px;padding:5px 12px;border-radius:999px;cursor:pointer;border:1px solid #fcd34d;background:#fff;color:#92400e}
      #${BAR_ID} button.__wx_sg_pri{background:#d97706;border-color:#d97706;color:#fff;font-weight:600}
      #${BAR_ID} button:disabled{opacity:.55;cursor:not-allowed}
    `;
    document.head.appendChild(style);
  }

  function normalizeCtx(userMsg) {
    const raw = userMsg && userMsg.context;
    if (Array.isArray(raw)) return { skills: [], files: raw };
    return raw && typeof raw === 'object' ? raw : { skills: [], files: [] };
  }

  function currentRun(state) {
    const sid = state.sessionId;
    if (!sid || !state.streaming) return null;
    const run = state.sessionRuns && state.sessionRuns[sid];
    if (!run) return null;
    const msgs = Array.isArray(state.messages) ? state.messages : [];
    const asst = msgs.find((m) => m.id === run.requestId && m.role === 'assistant') || null;
    const asstIdx = asst ? msgs.indexOf(asst) : -1;
    const userMsg = asstIdx > 0 ? [...msgs.slice(0, asstIdx)].reverse().find((m) => m.role === 'user') || null : null;
    return { sid, run, asst, userMsg };
  }

  function signature(state, cur) {
    const content = cur.asst ? String(cur.asst.content || '').length : 0;
    const reasoning = String(state.streamReasoning || '').length;
    const progress = Number(state.streamProgressChars || 0);
    const step = cur.asst && Array.isArray(cur.asst.steps) ? cur.asst.steps.length : 0;
    return `${cur.run.requestId}|${content}|${reasoning}|${progress}|${step}`;
  }

  function removeBar() {
    const old = document.getElementById(BAR_ID);
    if (old) old.remove();
  }

  async function stopNow(state, sid) {
    if (typeof state.stopStreaming === 'function') await state.stopStreaming(sid);
  }

  async function handleStop() {
    if (busy) return;
    const state = useStore.getState();
    const cur = currentRun(state);
    if (!cur) return;
    busy = true;
    try {
      await stopNow(state, cur.sid);
      if (typeof state.showToast === 'function') state.showToast('已停止，已生成的部分已保留');
    } finally {
      busy = false;
      removeBar();
    }
  }

  async function continueWith({ sid, asst, userMsg, needStop }) {
    const state = useStore.getState();
    const partial = asst ? String(asst.content || '').trim() : '';
    const ctx = normalizeCtx(userMsg);
    const origin = userMsg ? String(ctx.rawMessage || userMsg.content || '') : '';
    if (needStop) await stopNow(state, sid);
    removeBar();
    removeInterruptBar();
    busy = false;
    let text;
    let display;
    if (partial) {
      text = `【接续】上一轮生成中途停住了。请紧接下面已写出的末尾继续往下写，不要重复已写内容，不要重新开头，也不要先说明或总结，直接从断点处接着写。\n\n【原始要求】\n${origin.slice(0, 600)}\n\n【已写内容末尾】\n${partial.slice(-TAIL_CHARS)}`;
      display = '接着上文继续写（上一段生成中断）';
    } else {
      text = origin;
      display = ctx.displayText || origin;
    }
    if (!text) return;
    await useStore.getState().runChat({
      text,
      displayText: display,
      skills: Array.isArray(ctx.skills) ? ctx.skills : [],
      skillSelection: ctx.skillSelection,
      humanizeOverride: ctx.humanizeOverride,
      files: Array.isArray(ctx.files) ? ctx.files : [],
      webSearch: Boolean(ctx.webSearch),
      clearComposer: false,
    });
  }

  async function handleContinue() {
    if (busy) return;
    const cur = currentRun(useStore.getState());
    if (!cur) return;
    busy = true;
    try {
      await continueWith({ sid: cur.sid, asst: cur.asst, userMsg: cur.userMsg, needStop: true });
    } catch (err) {
      const st = useStore.getState();
      if (st && typeof st.showToast === 'function') {
        st.showToast(`接着写失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      busy = false;
    }
  }

  // 已经停下来（手动停止或断流）且保留了半段内容时，在底部给一个「接着写」。
  const INT_ID = '__wx_interrupt_bar';
  function removeInterruptBar() {
    const old = document.getElementById(INT_ID);
    if (old) old.remove();
  }
  function findInterrupted(state) {
    if (!state || !state.sessionId || state.streaming) return null;
    const msgs = Array.isArray(state.messages) ? state.messages : [];
    const last = msgs[msgs.length - 1];
    if (!last || last.role !== 'assistant' || !last.interrupted) return null;
    if (String(last.content || '').trim().length < 20) return null;
    const userMsg = [...msgs.slice(0, -1)].reverse().find((m) => m.role === 'user') || null;
    return { sid: state.sessionId, asst: last, userMsg };
  }
  function syncInterruptBar() {
    const hit = findInterrupted(useStore.getState());
    const scroll = document.querySelector('.msgscroll');
    if (!hit || !scroll) { removeInterruptBar(); return; }
    ensureCss();
    let bar = document.getElementById(INT_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = INT_ID;
      bar.style.cssText = 'max-width:740px;margin:6px auto 18px;padding:8px 14px;border-radius:12px;border:1px solid #bfdbfe;background:#eff6ff;color:#1e40af;font-size:13px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px';
      bar.innerHTML = '<span>✂️ 上面这段写到一半停了，可以让模型从断点接着往下写</span><button type="button" style="font:inherit;font-size:12.5px;padding:5px 14px;border-radius:999px;cursor:pointer;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:600">▶ 接着写</button>';
      bar.querySelector('button').onclick = async () => {
        if (busy) return;
        busy = true;
        try {
          const h = findInterrupted(useStore.getState());
          if (h) await continueWith({ ...h, needStop: false });
        } catch (err) {
          const st = useStore.getState();
          if (st && typeof st.showToast === 'function') st.showToast(`接着写失败：${err instanceof Error ? err.message : String(err)}`);
        } finally { busy = false; }
      };
      scroll.appendChild(bar);
      scroll.scrollTop = scroll.scrollHeight;
    } else if (bar.parentElement !== scroll) {
      scroll.appendChild(bar);
    }
  }

  function showBar(idleSec) {
    const scroll = document.querySelector('.msgscroll');
    if (!scroll) return;
    ensureCss();
    let bar = document.getElementById(BAR_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = BAR_ID;
      bar.innerHTML = `
        <span class="__wx_sg_txt"></span>
        <span class="__wx_sg_btns">
          <button type="button" data-act="wait">继续等待</button>
          <button type="button" data-act="stop">停止并保留</button>
          <button type="button" class="__wx_sg_pri" data-act="cont">停止后接着写</button>
        </span>`;
      bar.querySelector('[data-act="wait"]').onclick = () => {
        snoozeUntil = Date.now() + stallMs();
        removeBar();
      };
      bar.querySelector('[data-act="stop"]').onclick = handleStop;
      bar.querySelector('[data-act="cont"]').onclick = handleContinue;
      scroll.appendChild(bar);
      scroll.scrollTop = scroll.scrollHeight;
    } else if (bar.parentElement !== scroll) {
      scroll.appendChild(bar);
    }
    bar.querySelector('.__wx_sg_txt').textContent = `⏳ 已有 ${idleSec} 秒没有新内容，生成可能卡住了（也可能是模型在长时间思考）`;
    const isBusy = busy;
    bar.querySelectorAll('button').forEach((b) => { b.disabled = isBusy; });
  }

  function tick() {
    syncInterruptBar();
    const state = useStore.getState();
    const cur = currentRun(state);
    if (!cur) {
      lastSig = '';
      removeBar();
      return;
    }
    const sig = signature(state, cur);
    const now = Date.now();
    if (cur.sid !== lastSession || sig !== lastSig) {
      lastSession = cur.sid;
      lastSig = sig;
      lastChangeAt = now;
      removeBar();
      return;
    }
    const idle = now - lastChangeAt;
    if (idle >= stallMs() && now >= snoozeUntil) {
      showBar(Math.floor(idle / 1000));
    }
  }

  window.setInterval(tick, CHECK_MS);
})();

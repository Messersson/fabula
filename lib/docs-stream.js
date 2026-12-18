'use strict';

// 文档共创 SSE 流式传输与中断控制（零依赖，配合 docs-page 使用）。
const activeDocStreams = new Map(); // streamId -> AbortController

function sectionChatNotice(idx, result) {
  return result.type === 'plan'
    ? { at: Date.now(), ok: true,
        message: '方案已列在对话里——怎么分段、每段讲什么。不满意直接说要改什么；没问题就点「按这个方案写」' }
    : result.type === 'question'
      ? { at: Date.now(), ok: true,
          message: result.questions && result.questions.some((item) => item && item.options && item.options.length)
            ? 'AI 有几个问题要问你，每个问题下面都能直接点选答案；也可以在输入框自己写'
            : result.options && result.options.length
              ? `AI 把问题与 ${result.options.length} 个下一步方向列在对话里了——点方向按钮直接选，或自己回答`
              : 'AI 有问题要问你，已列在对话里；回答后它会接着推进下一段' }
      : result.type === 'rejected'
        ? { at: Date.now(), ok: false, message: `这一版没有落稿：${result.message}` }
        : { at: Date.now(), ok: true, message: `已写入第 ${idx} 节正文（${result.chars} 字）` };
}

function handleChatAbort(res, streamId) {
  const key = String(streamId || '').trim();
  const ac = key ? activeDocStreams.get(key) : null;
  if (ac) ac.abort();
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: true, aborted: !!ac }));
  return true;
}

async function handleChatStream({ req, res, projectId, idx, message, skillIds, streamId, docEngine, jobNotices }) {
  const key = String(streamId || '').trim() || `ds_${Date.now()}`;
  const ac = new AbortController();
  activeDocStreams.set(key, ac);
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
  const emit = (obj) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  try {
    docEngine.setProjectSkills(projectId, skillIds);
    const result = await docEngine.sectionChat({
      projectId,
      idx,
      message,
      signal: ac.signal,
      onDelta: (text) => emit({ type: 'delta', text }),
    });
    jobNotices.set(projectId, sectionChatNotice(idx, result));
    emit({ type: 'done', result: { type: result.type, chars: result.chars } });
  } catch (error) {
    if (ac.signal.aborted) emit({ type: 'aborted' });
    else emit({ type: 'error', message: String(error && error.message || error).slice(0, 200) });
  } finally {
    activeDocStreams.delete(key);
    if (!res.writableEnded) res.end();
  }
  return true;
}

// 注入到文档工作台页的内联流式客户端脚本（渐进增强：支持 SSE 边吐字边看与随时中止）
function renderChatStreamScript() {
  return String.raw`
  const chatForm = document.getElementById('chatForm');
  if (chatForm && window.fetch && window.ReadableStream) {
    chatForm.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (typeof syncSkills === 'function') syncSkills('skillSlotChat');
      const msgEl = chatForm.querySelector('textarea[name="message"]');
      const message = msgEl ? msgEl.value.trim() : '';
      if (!message) return;
      const csrf = (chatForm.querySelector('input[name="csrf"]') || {}).value || '';
      const projectId = (chatForm.querySelector('input[name="projectId"]') || {}).value || '';
      const idx = (chatForm.querySelector('input[name="idx"]') || {}).value || '1';
      const skillIdsJson = (chatForm.querySelector('input[name="skillIdsJson"]') || {}).value || '[]';
      const streamId = 'ds_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const sendBtn = chatForm.querySelector('button[type="submit"]');
      if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '…'; }
      if (msgEl) msgEl.disabled = true;

      const host = document.getElementById('chatThread');
      const details = host ? host.closest('details') : null;
      if (details) details.open = true;
      let liveBubble = null;
      let statusLine = null;
      const ac = new AbortController();
      if (host) {
        const uRow = document.createElement('div');
        uRow.className = 'chatmsg chatmsg--user';
        const uBub = document.createElement('div');
        uBub.className = 'chatmsg__bubble';
        uBub.textContent = message;
        uRow.appendChild(uBub);
        host.appendChild(uRow);

        const aRow = document.createElement('div');
        aRow.className = 'chatmsg chatmsg--ai';
        liveBubble = document.createElement('div');
        liveBubble.className = 'chatmsg__bubble';
        liveBubble.style.whiteSpace = 'pre-wrap';
        liveBubble.textContent = 'AI 正在思考…';
        aRow.appendChild(liveBubble);

        statusLine = document.createElement('div');
        statusLine.style.cssText = 'margin-top:6px;display:flex;align-items:center;gap:8px;font-size:12px;color:#666';
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'btn btn--sm btn--danger';
        stopBtn.textContent = '■ 停止生成';
        stopBtn.onclick = () => {
          ac.abort();
          const abortBody = new URLSearchParams({ csrf, streamId });
          fetch('/docs/section/chat-abort', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: abortBody.toString(),
          }).catch(() => { /* 可忽略：中止请求已发出，本地连接已断 */ });
        };
        statusLine.appendChild(stopBtn);
        aRow.appendChild(statusLine);
        host.appendChild(aRow);
        host.scrollTop = host.scrollHeight;
      }

      try {
        const params = new URLSearchParams({ csrf, projectId, idx, skillIdsJson, message, streamId });
        const resp = await fetch('/docs/section/chat-stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
          signal: ac.signal,
        });
        if (!resp.ok || !resp.body) throw new Error('流式请求失败（HTTP ' + resp.status + '）');
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let acc = '';
        let finished = false;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const line = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            let payload = null;
            try { payload = JSON.parse(line.slice(6)); } catch (parseErr) { continue; }
            if (payload.type === 'delta' && payload.text) {
              acc += payload.text;
              if (liveBubble) liveBubble.textContent = acc;
              if (host) host.scrollTop = host.scrollHeight;
            } else if (payload.type === 'done') {
              finished = true;
              location.href = '/docs?id=' + encodeURIComponent(projectId) + '&s=' + encodeURIComponent(idx);
              return;
            } else if (payload.type === 'aborted') {
              finished = true;
              if (statusLine) statusLine.textContent = '已停止生成';
              break;
            } else if (payload.type === 'error') {
              throw new Error(payload.message || '生成失败');
            }
          }
        }
        if (!finished) {
          location.href = '/docs?id=' + encodeURIComponent(projectId) + '&s=' + encodeURIComponent(idx);
        }
      } catch (err) {
        if (ac.signal.aborted) {
          if (statusLine) statusLine.textContent = '已停止生成';
        } else if (liveBubble) {
          liveBubble.textContent = '生成失败：' + (err && err.message ? err.message : err);
          if (statusLine) {
            statusLine.innerHTML = '';
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'btn btn--sm';
            retryBtn.textContent = '🔄 重试本轮';
            retryBtn.onclick = () => {
              if (msgEl && !msgEl.value.trim()) msgEl.value = message;
              if (typeof chatForm.requestSubmit === 'function') chatForm.requestSubmit();
              else chatForm.dispatchEvent(new Event('submit', { cancelable: true }));
            };
            statusLine.appendChild(retryBtn);
          }
        } else {
          alert('生成失败：' + (err && err.message ? err.message : err));
        }
      } finally {
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '↑'; }
        if (msgEl) msgEl.disabled = false;
      }
    });
  }`;
}

module.exports = {
  sectionChatNotice,
  handleChatAbort,
  handleChatStream,
  renderChatStreamScript,
};

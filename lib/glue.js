// 注入到 index.html 的浏览器端 Tauri 胶水。
// 让前端认为自己运行在 Tauri 里：window.isTauri = true，
// IPC 走 POST /ipc/<cmd>，响应为 NDJSON：{"ch":id,"ev":...} 通道事件 / {"r":...} 结果 / {"err":...} 错误。
const batchStepsSnippet = require('./glue-batch-steps');
module.exports = function glueScript() {
  const name = '__WRITERX_GLUE__';
  return `
(() => {
  if (window.${name}) return; window.${name} = true;
  window.isTauri = true;
  window.__ipcLog = window.__ipcLog || [];
  const _log = (kind, msg) => { window.__ipcLog.push(kind + ': ' + msg); if (window.__ipcLog.length > 500) window.__ipcLog.shift(); };
  // DOM 注入类操作的兜底：这类代码寄生在官方打包产物上，选择器随时可能失效。
  // 失效时页面还能用，所以不弹错、不中断，但必须记进 __ipcLog——
  // 否则「某个按钮突然不见了」在控制台里查不到任何线索。
  const _quiet = (where, e) => _log('SOFT', where + ' 失败：' + (e && e.message ? e.message : e));
  window.addEventListener('error', (e) => _log('ERR', (e.message || '') + ' || STACK: ' + String(e.error && e.error.stack || '') .slice(0, 1200)));
  window.addEventListener('unhandledrejection', (e) => _log('REJ', String(e.reason && e.reason.stack || e.reason || e)).slice(0, 1200));
  // 离线版清理：隐藏账号/会员相关 UI（左栏账号按钮 + 设置里的账号页）
  const purgeAccountUI = () => {
    try {
      if (!document.querySelector('style#__wx_no_account')) {
        const st = document.createElement('style');
        st.id = '__wx_no_account';
        st.textContent =
          '.notice-mask{display:none !important}' +
          '[class*="userbar"],button.mdrawer__user{display:none !important}' +
          'button.set__navitem[data-wx-hide]{display:none !important}' +
          '.acct__hd,.acct__vip,.acct__guest{display:none !important}' +
          // 主列顶部的 34px 空白带（官方客户端放会话标签的位置，web 版永远为空）：去掉并上提内容
          '.centerstage{padding-top:0 !important}' +
          // 会话标签条（fabula-planning.js 注入，左栏会话列表已覆盖其功能）：隐藏
          '.fabula-workspace-tabs{display:none !important}';
        document.head.appendChild(st);
      }
      // 官方痕迹文本过滤：命中黑名单的小部件直接隐藏，长文本中清词
      const OFFICIAL_WORDS = ['QQ交流群', 'QQ 交流群', '550954548', '免费会员', '正式会员', '点此了解会员', '点此订阅',
        '注册即送', '试用已结束', '订阅已到期', '内置免费模型', '会员专供', '次数包', '永久授权', '预览通道',
        'mochang', 'writerx.cn', 'hub.writerx', '墨知', '使用手册与更新日志', '官网 · 最新版本'];
      // 营销文案简化：离线版无次数概念，去掉「免费模型」话术
      const SIMPLIFY_WORDS = [['v1.0.3', ''], ['版本 1.0.3', ''], ['免费模型不限量', ''], ['余额跨章结算，不够写下一章会暂停', '长文连写可随时停止'], ['免费模型', '模型']];
      const simplifyText = () => {
        try {
          for (const root of document.querySelectorAll('.settings, .modal, [role="dialog"], .chmgr')) {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
              const n = walker.currentNode;
              for (const pair of SIMPLIFY_WORDS) { if (n.nodeValue && n.nodeValue.includes(pair[0])) n.nodeValue = n.nodeValue.split(pair[0]).join(pair[1]); }
            }
          }
        } catch (e) { _quiet('simplifyText', e); }
      };
      simplifyText();
      const purgeText = () => {
        try {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          const hits = [];
          while (walker.nextNode()) {
            const n = walker.currentNode;
            for (const w of OFFICIAL_WORDS) {
              if (n.nodeValue && n.nodeValue.includes(w)) { hits.push({ n, w }); break; }
            }
          }
          for (const { n, w } of hits) {
            let el = n.parentElement;
            if (el && el.closest && el.closest('#__wx_upd_group, #__wx_upd_pop, #__wx_upd_drawer, #__wx_updatelink')) continue;
            // 小元素：整块隐藏
            if (el && el.children.length <= 2 && el.textContent.length < 140) {
              el.closest('.userbar, [class*="userbar"], button, [class*="badge"], [class*="vip"], [class*="version"], [class*="chmgr"], [class*="builtin"]')?.style.setProperty('display', 'none', 'important');
              el.style.setProperty('display', 'none', 'important');
              continue;
            }
            // 卡片级容器（如「内置免费模型」整卡）：找最近的视觉卡再隐藏
            let card = el;
            for (let up = 0; up < 5 && card && card !== document.body; up++) {
              if (card.childElementCount <= 12 && (card.textContent || '').length <= 600) { if (up >= 2) break; card = card.parentElement; }
              else break;
            }
            if (card && card !== document.body && (card.textContent || '').length <= 600) {
              card.style.setProperty('display', 'none', 'important');
              continue;
            }
            n.nodeValue = n.nodeValue.split(w).join('');
          }
        } catch (e) { _quiet('purgeText', e); }
      };
      const markAccount = () => Array.from(document.querySelectorAll('button.set__navitem'))
        .forEach(b => { if (['账号', '反馈与支持'].includes(b.textContent.trim())) b.setAttribute('data-wx-hide', '1'); });
      purgeText();
      simplifyText();
      markAccount();
      // 设置面板打开时默认落在「模型」页（账号页已被隐藏）
      const modelBtn = Array.from(document.querySelectorAll('button.set__navitem'))
        .find(b => b.textContent.trim() === '模型' && !b.className.includes('is-active'));
      if (modelBtn && (!modelBtn.__wxLastClick || Date.now() - modelBtn.__wxLastClick > 1500)) {
        modelBtn.__wxLastClick = Date.now();
        modelBtn.click();
      }
      let _moTimer = null;
      const mo = purgeAccountUI._mo || (purgeAccountUI._mo = new MutationObserver(() => {
        if (_moTimer) return;
        _moTimer = setTimeout(() => {
          _moTimer = null; markAccount(); simplifyText();
          const mb = Array.from(document.querySelectorAll('button.set__navitem')).find(b => b.textContent.trim() === '模型' && !b.className.includes('is-active'));
          if (mb && (!mb.__wxLastClick || Date.now() - mb.__wxLastClick > 1500)) { mb.__wxLastClick = Date.now(); mb.click(); }
        }, 250);
      }));
      mo.observe(document.body, { childList: true, subtree: true });
    } catch (e) { _quiet('purgeAccountUI', e); }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { setTimeout(purgeAccountUI, 800); });
  } else {
    setTimeout(purgeAccountUI, 800);
  }

  // 自动关闭官方欢迎/免责声明弹窗（离线版无更新提示，属于纯打扰）
  // 欢迎弹窗在加载后约 4 秒才出现：轮询直到它出现并关闭（最多 20 秒）
  let welcomeTries = 0;
  const dismissWelcome = () => {
    try {
      const dlg = document.querySelector('[role="dialog"]');
      if (dlg) {
        const btns = Array.from(dlg.querySelectorAll('button'));
        const know = btns.find((b) => b.textContent.trim() === '我知道了');
        if (know) { know.click(); }
      }
    } catch (e) { _quiet('dismissWelcome', e); }
  };
  const welcomeTimer = setInterval(() => {
    try {
      const dlg = document.querySelector('[role="dialog"]');
      if (dlg) {
        const know = Array.from(dlg.querySelectorAll('button')).find((b) => b.textContent.trim() === '我知道了');
        if (know) know.click();
      }
    } catch (e) { _quiet('welcomeTimer', e); }
    if (++welcomeTries > 25) clearInterval(welcomeTimer);
  }, 800);
  setTimeout(dismissWelcome, 1500);
  const channels = new Map();
  // 官方 Tauri v2 协议：Channel 通过 transformCallback 注册回调，得到数字 id；
  // 序列化为 "__CHANNEL__:<id>" 字符串，事件经 runCallback(id, {index, message}) 送达。
  const cbRegistry = new Map();
  let cbSeq = 1;
  function transformCallback(cb, once = false) {
    const id = cbSeq++;
    cbRegistry.set(id, { cb: typeof cb === 'function' ? cb : () => {}, once: !!once });
    return id;
  }
  function unregisterCallback(id) { cbRegistry.delete(Number(id)); }

  const isChannel = (x) =>
    x && typeof x === 'object' && x.id != null && typeof x.onmessage === 'function';

  function clone(v, seen) {
    if (v === null || typeof v !== 'object') return v;
    // 官方 Channel：toJSON() -> "__CHANNEL__:<id>"，走 transformCallback 回调协议
    if (typeof v.toJSON === 'function' && !(v instanceof Date)) {
      const j = v.toJSON();
      if (typeof j === 'string' && j.startsWith('__CHANNEL__')) return j;
    }
    if (isChannel(v)) {
      channels.set(String(v.id), v);
      return { id: v.id };
    }
    if (seen.has(v)) return undefined;
    seen.set(v, true);
    let out;
    if (Array.isArray(v)) {
      out = v.map((x) => clone(x, seen));
    } else if (v instanceof Date) {
      out = v.toISOString();
    } else {
      out = {};
      for (const k of Object.keys(v)) {
        const c = clone(v[k], seen);
        if (c !== undefined) out[k] = c;
      }
    }
    seen.delete(v);
    return out;
  }

  function parseLine(line, state) {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch (e) { return; }
    if (m.e !== undefined && channels.has(String(m.ch))) {
      try { channels.get(String(m.ch))(m.e); } catch (e) { console.warn('[glue] channel cb error', e); }
    } else if (m.e !== undefined) {
      const idx = state.seq.get(String(m.ch)) || 0;
      state.seq.set(String(m.ch), idx + 1);
      runCallbackId(m.ch, { index: idx, message: m.e });
    } else if (m.r !== undefined) {
      state.result = m.r;
    } else if (m.err) {
      const err = new Error(m.err.message || 'IPC error');
      if (m.err.msg) err.msg = m.err.msg;
      state.error = err;
    }
  }

  const browserFiles = new Map();
  const browserGroups = new Map();
  const browserSaves = new Map();
  let browserSeq = 1;
  const browserId = () => 'browser-' + Date.now().toString(36) + '-' + (browserSeq++);
  const browserPick = (options) => new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    if (options && options.multiple) input.multiple = true;
    if (options && options.directory) input.webkitdirectory = true;
    const exts = [];
    for (const filter of (options && options.filters) || []) {
      for (const ext of (filter && filter.extensions) || []) exts.push('.' + ext);
    }
    if (exts.length && !(options && options.directory)) input.accept = exts.join(',');
    document.body.appendChild(input);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(value);
    };
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      const paths = files.map((file) => {
        const fake = 'browser-file://' + browserId();
        browserFiles.set(fake, file);
        return fake;
      });
      if (options && options.directory && paths.length) browserGroups.set(paths[0], files);
      finish(options && options.multiple ? paths : (paths[0] || null));
    });
    input.addEventListener('cancel', () => finish(options && options.multiple ? [] : null));
    input.click();
  });
  const browserSave = (options) => {
    const suggested = String((options && (options.defaultPath || options.suggestedName)) || 'download');
    const name = suggested.split(/[\\/]/).pop() || 'download';
    const fake = 'browser-save://' + browserId();
    browserSaves.set(fake, { name, handle: null });
    if (typeof window.showSaveFilePicker === 'function') {
      return window.showSaveFilePicker({ suggestedName: name }).then((handle) => {
        browserSaves.set(fake, { name: handle.name || name, handle });
        return fake;
      }).catch(() => null);
    }
    return Promise.resolve(fake);
  };
  const browserRead = async (fake, asText) => {
    const file = browserFiles.get(fake);
    if (!file) throw new Error('浏览器文件已失效，请重新选择');
    if (asText) return file.text();
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  };
  const browserDownload = async (save, bytes, name, type) => {
    const blob = new Blob([bytes], { type: type || 'application/octet-stream' });
    if (save && save.handle) {
      const writable = await save.handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name || (save && save.name) || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // 服务重启后 IPC token 会变：旧页面里任何脚本（官方前端或注入脚本）再调 /ipc/ 都会拿到 403。
  // 官方 invoke 自己会强刷，但注入脚本各自写的 fetch 不会——这里统一兜住：/ipc/ 返回 403 就自动刷新一次拿新 token。
  (function ipcAuthAutoReload() {
    if (window.__wxIpcFetchWrapped) return;
    window.__wxIpcFetchWrapped = true;
    var nativeFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : ((input && input.url) || '');
      var isIpc = url.indexOf('/ipc/') !== -1;
      return nativeFetch(input, init).then(function (resp) {
        if (isIpc && resp.status === 403 && !window.__wxReloading) {
          window.__wxReloading = true;
          setTimeout(function () { window.location.reload(); }, 30);
        }
        return resp;
      });
    };
  })();

  async function invoke(cmd, args = {}, options = {}) {
    _log('INVOKE', cmd);
    if (cmd === 'plugin:dialog|open') return browserPick(args || {});
    if (cmd === 'plugin:dialog|save') return browserSave(args || {});
    if (cmd === 'read_import_folder' && args && String(args.path || '').startsWith('browser-file://')) {
      const group = browserGroups.get(args.path) || [];
      const out = [];
      for (const file of group) out.push({ name: file.name, content: await file.text() });
      return out;
    }
    // 选封面：浏览器模式下拿到的是浏览器临时文件，服务端读不到；直接读成 data URL 返回，
    // 前端 setBookCover 期待的就是可直接展示的图片地址。
    if (cmd === 'set_book_cover' && args && String(args.sourcePath || '').startsWith('browser-file://')) {
      const file = browserFiles.get(args.sourcePath);
      if (!file) throw new Error('封面图片已失效，请重新选择');
      return await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => reject(new Error('读取封面失败'));
        fr.readAsDataURL(file);
      });
    }
    if (args && String(args.path || '').startsWith('browser-file://')) {
      if (cmd === 'import_book_zip') args = { data: await browserRead(args.path, false) };
      else if (cmd === 'inspect_skill_bundle' || cmd === 'install_skill_bundle' || cmd === 'inspect_skill_md') {
        args = { content: await browserRead(args.path, true), path: args.path };
      }
    }
    let browserSaveTarget = null;
    if (args && String(args.destPath || '').startsWith('browser-save://')) {
      browserSaveTarget = browserSaves.get(args.destPath) || { name: 'download', handle: null };
      const next = { ...args };
      delete next.destPath;
      args = next;
    }
    // 浏览器可本地完成的命令（含离线桩，彻底省去公网部署下的无意义后台轮询 RTT）
    if (cmd === 'open_url' && args && args.url) { window.open(args.url, '_blank', 'noopener'); return null; }
    if (cmd === 'check_feature' || cmd === 'payment_pending_order' || cmd === 'plugin:updater|check' || cmd === 'check_thread_update') return null;
    if (cmd === 'trial_signup_enabled') return false;
    if (cmd === 'llm_balance') return { enabled: false, totalRemaining: 0, packs: [] };
    if (cmd === 'license_status') return { state: 'active', trialDaysLeft: 0, licensee: '', expiresAt: 0, sku: '', betaUntil: 0, purchaseUrl: '', codeRevokedNote: '' };
    if (cmd === 'account_status') return { loggedIn: true, profile: { nickname: '本地版', email: 'local@fabula.local', avatarUrl: '' }, local: true };
    if (cmd === 'sync_app_config') return { ok: true };
    if (cmd === 'log_frontend_error') {
      console.warn('[frontend error]', args && (args.message || args.context));
      return null;
    }
    const body = clone(args, new Map());
    let resp;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (window.__WX_IPC_TOKEN__) headers['X-Fabula-Token'] = window.__WX_IPC_TOKEN__;
      resp = await fetch('/ipc/' + cmd, {
        method: 'POST',
        headers,
        body: JSON.stringify({ args: body, options: options || {} }),
      });
    } catch (e) {
      throw new Error('[glue] 无法连接复刻后端，请确认 node server.js 正在运行：' + e.message);
    }
    if (!resp.ok) {
      let t = '';
      try { t = await resp.text(); } catch (e) { _quiet('ipcErrorBody', e); }
      if (resp.status === 403 && !window.__wxReloading) { window.__wxReloading = true; setTimeout(() => location.reload(), 50); }
      throw new Error('[glue] IPC HTTP ' + resp.status + ': ' + (t || '').slice(0, 300));
    }
    const state = { result: undefined, error: null, seq: new Map() };
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl, pendingDelta = null;
      const flushDelta = () => { if (pendingDelta) { parseLine(JSON.stringify(pendingDelta), state); pendingDelta = null; } };
      while ((nl = buf.indexOf('\\n')) !== -1) {
        const raw = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (raw.includes('"type":"delta"')) {
          try {
            const p = JSON.parse(raw);
            if (p && p.e && p.e.type === 'delta' && typeof p.e.text === 'string') {
              if (pendingDelta && pendingDelta.ch === p.ch) { pendingDelta.e.text += p.e.text; continue; }
              flushDelta(); pendingDelta = p; continue;
            }
          } catch (e) { /* 回落逐行解析 */ }
        }
        flushDelta();
        parseLine(raw, state);
      }
      flushDelta();
    }
    if (state.error) throw state.error;
    if (browserSaveTarget) {
      if (cmd === 'export_diagnostics' && state.result && state.result.content != null) {
        await browserDownload(browserSaveTarget, new TextEncoder().encode(String(state.result.content)), state.result.file || browserSaveTarget.name, 'text/plain');
        return { ...state.result, path: browserSaveTarget.name, downloaded: true };
      }
      if (state.result && state.result.path) {
        const file = await invoke('read_export_file', { path: state.result.path });
        const binary = atob(file.data || '');
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        await browserDownload(browserSaveTarget, bytes, file.name || browserSaveTarget.name, 'application/octet-stream');
        return { ...state.result, path: browserSaveTarget.name, downloaded: true };
      }
    }
    return state.result;
  }

  const runCallbackId = (cbId, value) => {
    const entry = cbRegistry.get(Number(cbId));
    if (entry) {
      if (entry.once) cbRegistry.delete(Number(cbId));
      try { entry.cb(value); } catch (e) { console.warn('[glue] cb error', e); }
    }
  };
  const internals = {
    invoke,
    convertFileSrc(p) { return p; },
    transformCallback,
    unregisterCallback,
    runCallback: runCallbackId,
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { label: 'main' },
      currentWebviewWindow: { label: 'main' },
    },
  };
  // 让对话「技能」菜单可选到技能广场里的全部技能：
  // 官方前端把 kind=style（文风卡）与官方写法绑定（剧情推演/细纲/正文）排除在菜单外，
  // 这里在 IPC 响应层为它们追加 kind=user 的可选副本——文风卡选择器（按 kind=style 过滤）不受影响。
  const __rawListSkills = internals.invoke;
  internals.invoke = async function (cmd, args, options) {
    // 建书弹窗里勾的「创作技能」：官方前端建书时写死 skills:['新书共创']，
    // 作者选什么都没处可放。选择器是这里注入的，选中的名字存在 window 上，
    // 提交这一轮时并进去——不改前端产物，重新构建也不会丢。
    try {
      if (cmd === 'chat_stream' && args && Array.isArray(args.skills)) {
        const picked = Array.isArray(window.__wxCreateSkills) ? window.__wxCreateSkills : [];
        const creating = args.skills.indexOf('新书共创') >= 0 || args.skills.indexOf('设定整理') >= 0;
        if (creating && picked.length) {
          const merged = args.skills.slice();
          for (const name of picked) if (merged.indexOf(name) < 0) merged.push(name);
          args = Object.assign({}, args, { skills: merged });
        }
        // 建书弹窗里配的写作设置（篇制/字数/偏好/去味/文风/四类写法）：
        // 这些和书卡「本书写作配置」是同一套 settings，创建那一轮之前写进去，
        // 第一段正文就按它写——否则作者得先建书、再进书卡改一遍，等于白配。
        if (creating && args.bookId && window.__wxCreateConfig) {
          const cfg = window.__wxCreateConfig;
          for (const rawKey of Object.keys(cfg)) {
            const parts = String(rawKey).split(':');
            const full = parts[0] + '__' + args.bookId + (parts[1] ? '__' + parts[1] : '');
            try { await __rawListSkills('set_setting', { key: full, value: String(cfg[rawKey]) }); } catch (e) { _quiet('createConfig:' + full, e); }
          }
        }
        if (creating) { window.__wxCreateSkills = []; window.__wxCreateConfig = {}; }
      }
    } catch (e) { /* 合并失败不影响原请求 */ }
    const result = await __rawListSkills(cmd, args, options);
    // 小说全托管跑完：把引擎给的下一步渲染成可点的按钮。
    // 前端产物里没有这块 UI（它只报一个「已完成」），而源码不可改，
    // 所以只能在这里补。不补的话，无人值守写完几十章就断了——
    // 作者不知道还剩几章、该体检还是该导出，只能自己猜。
    try {
      if (cmd === 'batch_generate_full' && result && Array.isArray(result.nextSteps) && result.nextSteps.length) {
        showBatchSteps(result);
      }
    } catch (e) { /* 渲染失败不影响生成结果 */ }
    try {
      if (cmd === 'list_skills' && Array.isArray(result)) {
        // 技能按工作台隔离：doc 域技能只服务文档工作台，小说前端不显示。
        // （作者要求过：公文/合同/可行性研究这类技能不该出现在小说对话里。）
        // 官方写法（剧情推演/细纲/正文）是 primary，聊天里用不到，追加 kind=user 的
        // targets=['chat'] 副本让它们可选。
        const out = [];
        for (const s of result) {
          if (s.domain === 'doc') continue;
          out.push(s);
          const hidden = s.usageMode === 'primary' &&
            ['method.plot', 'method.outline', 'method.body'].includes(String(s.builtinKey || ''));
          if (hidden) {
            out.push({ ...s, kind: 'user', origin: 'user', id: s.id + '::chat', builtinKey: null, targets: ['chat'] });
          }
        }
        return out;
      }
    } catch (e) { /* 响应增强失败不影响原结果 */ }
    return result;
  };
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: internals, configurable: true });
  // 部分内部代码会读 window.__TAURI__（如 isTauri 检查的另一形态）
  Object.defineProperty(window, '__TAURI__', { value: internals, configurable: true });

  // ============ 移动端紧凑样式：动态注入并常驻 head 末尾（压过应用内字号设置） ============
  (function mobileCss() {
    var ID = '__WX_MOBILE_CSS__';
    var CSS = [
      '@media (max-width:720px){',
      'html:root{--fs-body:17px !important;--font-ui:-apple-system,BlinkMacSystemFont,"PingFang SC","HarmonyOS Sans SC","MiSans","Microsoft YaHei",sans-serif !important;--font-prose:-apple-system,BlinkMacSystemFont,"PingFang SC","HarmonyOS Sans SC","MiSans","Microsoft YaHei",sans-serif !important}',
      '.mshell__top{height:40px !important}.header{height:40px !important}.header__tag{display:none !important}',
      'html .chathead{height:42px !important;padding:0 10px !important;gap:8px !important}',
      '.chathead__tools{gap:5px !important}',
      'html .chathead__toolbtn{height:28px !important;padding:0 8px !important;font-size:12px !important}',
      '.chathead__msgcount{display:none !important}',
      '.aimsg{gap:10px !important}',
      'html .usermsg__bubble{padding:8px 12px !important;font-size:17px !important}',
      '.dockwrap{padding:0 8px calc(6px + env(safe-area-inset-bottom,0px)) !important}',
      'html .dock__compose{padding:8px 10px 4px !important;font-size:17px !important}',
      'html .dock__textarea{max-height:38vh !important;font-size:17px !important}',
      '.dock__refs{top:8px !important;left:10px !important}',
      'html .dock__toolbar{padding:4px 8px 6px !important;gap:5px !important}',
      '.dock__tool,.dock__skill,.dock__file,.dock__web-search,.dock__next,.dock__model,.dock__reasoning{height:28px !important;padding:0 8px !important;font-size:12px !important}',
      'html .dock__send{flex:0 0 28px !important;width:28px !important;height:28px !important}',
      '.dock__disclaimer{display:none !important}',
      '.dock__batchhint{padding:6px 8px !important;font-size:11px !important}',
      '.dock__quota{margin-left:4px !important;font-size:10px !important}',
      '.dock__model{max-width:150px !important}',
      'html .editorpane__bar{min-height:42px !important;padding:5px 8px !important}',
      'html .editorpane__ai{height:28px !important;padding:0 8px !important;font-size:12px !important}',
      'html .mtool__scroll{padding:8px 10px 10px !important}',
      'html .modal__sub{font-size:12.5px !important}',
      'html .aimsg__body,html .aimsg__prose{font-size:17px !important;line-height:1.78 !important}',
      'html .aimsg__prose h1{font-size:21px !important}',
      'html .aimsg__prose h2{font-size:19px !important}',
      'html .aimsg__prose h3{font-size:17.5px !important}',
      'html .aimsg__prose h4{font-size:16.5px !important}',
      'html .aimsg__prose table{font-size:15px !important}',
      'html .aimsg__prose pre code{font-size:14px !important}',
      'html .usermsg__text{font-size:17px !important}',
      'html .mdock__input{font-size:17px !important}',
      'html .mdrawer__row{font-size:16.5px !important}',
      'html .chathead__title{font-size:17px !important}',
      'html .mshell__title{font-size:17px !important}',
      '}'
    ].join('');
    var ensure = function () {
      var el = document.getElementById(ID);
      if (!el) {
        el = document.createElement('style');
        el.id = ID;
        el.textContent = CSS;
      }
      // 常驻 head 末尾：被其它脚本挤掉位置就重新追加
      if (el.parentNode !== document.head || document.head.lastElementChild !== el) {
        document.head.appendChild(el);
      }
    };
    setInterval(ensure, 700);
    if (document.body) ensure();
    else document.addEventListener('DOMContentLoaded', ensure);
  })();

  // ============ 构建版本检测：服务器更新后客户端自动强刷一次 ============
  (function buildCheck() {
    try {
      var ts = window.__WX_BUILD__ || '';
      if (!ts) return;
      var k = '__wx_build_seen';
      var seen = localStorage.getItem(k);
      localStorage.setItem(k, ts);
      if (seen && seen !== ts) {
        sessionStorage.setItem('__wx_hard_reload', '1');
        window.location.reload();
      }
    } catch (e) {
      // 无痕模式/隐私设置会禁用 localStorage，读不到版本号最多是不自动刷新，不影响使用
      _quiet('buildVersionCheck', e);
    }
  })();

  // ============ 移动端自动识别：触屏小屏设备强制 ?mobile=1 进入移动布局 ============
  // 官方前端只认 Android UA（lt() 判定），iPhone/iPad 会被判成桌面三栏。这里补齐：
  (function mobileDetect() {
    try {
      var q = new URLSearchParams(window.location.search);
      if (q.get('mobile') === '1' || q.get('mobile') === '0') return; // 用户已显式指定
      var touch = ('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0;
      var small = Math.min(window.screen.width, window.screen.height) <= 820;
      var mobileUA = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent);
      if ((mobileUA && touch) || (touch && small)) {
        q.set('mobile', '1');
        window.location.replace(window.location.pathname + '?' + q.toString() + window.location.hash);
      }
    } catch (e) { _quiet('mobileDetect', e); }
  })();

  // ============ 移动抽屉：注入「书本目录」入口（直达资料库目录页） ============
  (function mdrawerLibrary() {
    setInterval(function () {
      try {
        var drawer = document.querySelector('.mdrawer');
        if (!drawer || drawer.querySelector('.__mdl_injected')) return;
        var rows = Array.prototype.slice.call(drawer.querySelectorAll('.mdrawer__row'));
        var searchRow = null;
        for (var i = 0; i < rows.length; i++) {
          if (rows[i].textContent.indexOf('搜索') >= 0) { searchRow = rows[i]; break; }
        }
        if (!searchRow) return;
        var btn = document.createElement('button');
        btn.className = 'mdrawer__row __mdl_injected';
        btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path></svg><span>书本目录</span>';
        btn.addEventListener('click', function () {
          var openLib = function () {
            var lib = document.querySelector('.mshell__top button[aria-label="资料库"]');
            if (lib) lib.click();
          };
          if (document.querySelector('.mshell__top button[aria-label="资料库"]')) {
            var burger = document.querySelector('.mshell__top button[aria-label="会话"]');
            if (burger) burger.click();
            setTimeout(openLib, 180);
          } else {
            var back = document.querySelector('button[aria-label="返回"]');
            if (back) back.click();
            setTimeout(openLib, 400);
          }
        });
        searchRow.insertAdjacentElement('afterend', btn);
      } catch (e) {
        // 这个 800ms 轮询会一直重试，失败信息只报第一次，否则 __ipcLog 会被刷满
        if (!window.__mdlErr) { window.__mdlErr = 1; _quiet('mdrawerLibrary', e); }
      }
    }, 800);
  })();

  // ============ 风格蒸馏：书源搜索增强（DOM 注入，不改打包 JS） ============
  const installDistillSearch = () => {
    const STYLE_ID = '__DSRC_STYLE__';
    if (!document.getElementById(STYLE_ID)) {
      const st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent =
        '.dsrc{border:1px dashed #c9d4e3;border-radius:12px;padding:10px 12px;margin:10px 0;background:#f7fafd}' +
        '.dsrc__row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}' +
        '.dsrc__select,.dsrc__input{border:1px solid #d8e0ea;border-radius:8px;padding:6px 10px;font-size:13px;background:#fff;color:#33404f}' +
        '.dsrc__input{flex:1;min-width:160px}' +
        '.dsrc__btn{border:1px solid #d8e0ea;border-radius:8px;padding:6px 12px;font-size:13px;background:#fff;color:#33404f;cursor:pointer}' +
        '.dsrc__btn:hover{border-color:#8ab4ff;color:#1a73e8}' +
        '.dsrc__btn[disabled]{opacity:.5;cursor:default}' +
        '.dsrc__list{margin-top:8px;max-height:220px;overflow:auto;display:flex;flex-direction:column;gap:4px}' +
        '.dsrc__hit{display:flex;justify-content:space-between;gap:10px;align-items:center;border:0;border-radius:8px;padding:7px 10px;background:#eef3f9;cursor:pointer;font-size:13px;text-align:left}' +
        '.dsrc__hit:hover{background:#e2ecf7}' +
        '.dsrc__hit b{color:#22303f;font-weight:600}' +
        '.dsrc__hit span{color:#7c8a99;font-size:12px}' +
        '.dsrc__chs{margin-top:8px;max-height:240px;overflow:auto;border-top:1px solid #e6ecf3;padding-top:8px;display:flex;flex-direction:column;gap:2px}' +
        '.dsrc__ch{display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 6px;border-radius:6px;cursor:pointer;color:#33404f}' +
        '.dsrc__ch:hover{background:#eef3f9}' +
        '.dsrc__ch input{accent-color:#1a73e8}' +
        '.dsrc__foot{display:flex;gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap}' +
        '.dsrc__status{font-size:12px;color:#7c8a99}' +
        '.dsrc__busy{color:#1a73e8}' +
        '.modal.dsrc-host{max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);overflow-y:auto;overscroll-behavior:contain;padding-bottom:0}.modal.dsrc-host .modal__foot{position:sticky;bottom:0;z-index:2;margin:18px -22px 0;padding:12px 22px 16px;background:var(--c-white);border-top:1px solid var(--c-border);border-radius:0 0 var(--r-dock) var(--r-dock)}.modal.dsrc-host .dsrc__list{max-height:160px}.modal.dsrc-host .dsrc__chs{max-height:180px}'; // 官方 .modal 无高度上限：书源面板撑高后底部按钮被挤出视口；限高让弹窗整体滚动，底部按钮 sticky 常驻
      document.head.appendChild(st);
    }
    const ipc = async (cmd, args) => {
      const headers = { 'Content-Type': 'application/json' };
      if (window.__WX_IPC_TOKEN__) headers['X-Fabula-Token'] = window.__WX_IPC_TOKEN__;
      const resp = await fetch('/ipc/' + cmd, {
        method: 'POST',
        headers,
        body: JSON.stringify({ args: args || {} }),
      });
      let text = '';
      if (resp.status === 403) throw new Error('页面授权已过期，正在刷新页面重试…');
      try { text = await resp.text(); } catch (e) { _quiet('ipcReadBody', e); }
      let last = null;
      for (const line of text.split('\\n')) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line);
          if (j && j.r !== undefined) last = j.r;
          if (j && j.err) throw new Error(j.err.message || 'IPC error');
        } catch (e) { if (e.message !== 'IPC error') throw e; }
      }
      return last;
    };
    // 先确认「提炼写作风格」弹窗在场，再建面板；否则每次 DOM 变动都会白建一次并打 IPC。
    const findHost = () => {
      const dialog = document.querySelector('.modal[class*="modal--"], .mtool, .modal-overlay .modal');
      if (!dialog) return null;
      const textEl = dialog.querySelector('textarea, textarea.mtool__textarea');
      if (!textEl) return null;
      const field = dialog.querySelector('input[placeholder*="风格名称"]') || dialog.querySelector('.modal__field') || dialog.querySelector('.mtool__field');
      if (!field) return null;
      const sub = dialog.querySelector('.modal__sub, p.mtool__desc');
      if (!sub || !sub.textContent.includes('提炼写作风格')) return null;
      const fieldBox = field.closest('.modal__field, .mtool__field');
      const parent = fieldBox ? fieldBox.parentElement : null;
      if (!parent) return null;
      return { dialog, fieldBox, parent };
    };
    const mount = (panel) => {
      const host = findHost();
      if (!host) return null;
      if (host.parent.contains(panel) || host.dialog.contains(panel)) return null;
      host.dialog.classList.add('dsrc-host'); // 标记宿主弹窗：限高、底部按钮常驻可见
      // 插到风格名称输入行之前
      host.parent.insertBefore(panel, host.fieldBox);
      return panel;
    };
    const build = () => {
      if (document.querySelector('.dsrc')) return document.querySelector('.dsrc');
      const panel = document.createElement('div');
      panel.className = 'dsrc';
      const s = {};
      panel.innerHTML =
        '<div class="dsrc__row">' +
        '<select class="dsrc__select"></select>' +
        '<input class="dsrc__input" placeholder="输入书名搜索，如：斗破苍穹" />' +
        '<button class="dsrc__btn dsrc__go">搜索</button>' +
        '<button class="dsrc__btn dsrc__refresh" title="刷新云端书源">刷新书源</button>' +
        '</div>' +
        '<div class="dsrc__list"></div>' +
        '<div class="dsrc__chs"></div>' +
        '<div class="dsrc__foot">' +
        '<button class="dsrc__btn dsrc__load" disabled>载入为蒸馏文本</button>' +
        '<button class="dsrc__btn dsrc__clear" disabled>清空</button>' +
        '<span class="dsrc__status"></span>' +
        '</div>';
      const $ = (sel) => panel.querySelector(sel);
      const status = (txt, busy) => { $('.dsrc__status').textContent = txt || ''; $('.dsrc__status').className = 'dsrc__status' + (busy ? ' dsrc__busy' : ''); };
      s.selected = new Set();
      const paintLoad = () => {
        $('.dsrc__load').disabled = s.selected.size === 0;
        $('.dsrc__load').textContent = s.selected.size > 0 ? ('载入为蒸馏文本（' + s.selected.size + ' 章）') : '载入为蒸馏文本';
      };
      s.reloadSources = async () => {
        try {
          const list = await ipc('list_book_sources');
          const sel = $('.dsrc__select');
          sel.innerHTML = '';
          for (const src of list || []) {
            const op = document.createElement('option');
            op.value = src.id;
            op.textContent = src.name + (src.remote === false ? '（本地）' : '');
            sel.appendChild(op);
          }
          if (list && list.length) sel.selectedIndex = 0;
        } catch (e) { status('书源加载失败：' + (e.message || e)); }
      };
      s.refreshBookSources = async () => {
        try { await ipc('sync_book_sources'); status('已刷新'); await s.reloadSources(); }
        catch (e) { status('刷新失败：' + (e.message || e)); }
      };
      s.search = async () => {
        const kw = $('.dsrc__input').value.trim();
        if (!kw) { status('先输入书名'); return; }
        const sourceId = $('.dsrc__select').value;
        if (!sourceId) { status('先选择书源'); return; }
        $('.dsrc__go').disabled = true;
        status('正在搜索“' + kw + '”…', true);
        const list = $('.dsrc__list');
        list.innerHTML = '';
        try {
          const hits = await ipc('search_books', { sourceId, keyword: kw });
          list.innerHTML = '';
          if (!hits || !hits.length) { status('没有搜到结果——换个更短的关键词试试'); return; }
          hits.slice(0, 20).forEach((h) => {
            const b = document.createElement('button');
            b.className = 'dsrc__hit';
            const title = document.createElement('span');
            const strong = document.createElement('b');
            strong.textContent = h.name || h.title || '';
            title.appendChild(strong);
            const author = document.createElement('span');
            author.textContent = h.author || '';
            b.append(title, author);
            b.addEventListener('click', async () => { await s.showCatalog(sourceId, h); });
            list.appendChild(b);
          });
          status('搜索结果（' + hits.length + '）——点书名选章');
        } catch (e) { status('搜索失败：' + (e.message || e)); }
        finally { $('.dsrc__go').disabled = false; }
      };
      s.showCatalog = async (sourceId, book) => {
        $('.dsrc__go').disabled = true;
        $('.dsrc__input').value = book.name || book.title || '';
        status('正在取《' + (book.name || '') + '》章节目录…', true);
        $('.dsrc__list').innerHTML = '';
        try {
          const cat = await ipc('fetch_book_catalog', { sourceId, bookUrl: book.url });
          const chs = $('.dsrc__chs');
          chs.innerHTML = '';
          s.selected = new Set();
          (cat && cat.chapters || []).slice(0, 60).forEach((c, idx) => {
            const el = document.createElement('label');
            el.className = 'dsrc__ch';
            el.dataset.url = c.url || '';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = idx < 10; // 默认前10章
            if (cb.checked) s.selected.add(c.url);
            cb.addEventListener('change', () => {
              if (cb.checked) s.selected.add(c.url); else s.selected.delete(c.url);
              paintLoad();
            });
            el.appendChild(cb);
            const span = document.createElement('span');
            span.textContent = c.title || c.name || '';
            el.appendChild(span);
            el.addEventListener('click', (ev) => { if (ev.target !== cb) { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); } });
            chs.appendChild(el);
          });
          const total = (cat && cat.chapters || []).length;
          status('《' + (cat.bookName || book.name || '') + '》共 ' + total + ' 章（已载入前 60 章，默认选前 10 章）');
          $('.dsrc__clear').disabled = false;
          paintLoad();
        } catch (e) { status('目录获取失败：' + (e.message || e)); }
        finally { $('.dsrc__go').disabled = false; }
      };
      s.loadTexts = async () => {
        if (!s.selected.size) return;
        const sourceId = $('.dsrc__select').value;
        // 按 DOM 顺序收集勾选的章节（URL 挂在 label.dataset.url）
        const chapters = [];
        const seen = new Set();
        for (const el of panel.querySelectorAll('.dsrc__ch')) {
          const cb = el.querySelector('input');
          if (!cb || !cb.checked) continue;
          const title = el.querySelector('span').textContent || '';
          const url = el.dataset.url || '';
          if (url && !seen.has(url)) { seen.add(url); chapters.push({ name: title, title, url }); }
        }
        if (!chapters.length) { status('未选中章节'); return; }
        $('.dsrc__load').disabled = true;
        status('正在抓取正文（共 ' + chapters.length + ' 章）…', true);
        let parts = [];
        for (let i = 0; i < chapters.length; i++) {
          status('正在抓取第 ' + (i + 1) + '/' + chapters.length + ' 章 · ' + chapters[i].title + '…', true);
          try {
            const txt = await ipc('fetch_chapter_texts', { sourceId, chapters: [chapters[i]] });
            if (txt) parts.push('## ' + chapters[i].title + '\\n' + txt);
          } catch (e) { parts.push('## ' + chapters[i].title + '\\n（第 ' + (i + 1) + ' 章抓取失败：' + (e.message || e) + '）'); }
        }
        const full = parts.join('\\n\\n');
        // 写入 React 受控 textarea：native setter + input 事件触发 onChange
        const dlg = panel.closest('.modal, .mtool'); const ta = dlg ? dlg.querySelector('textarea') : null;
        if (!ta) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, full);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        status('已载入 ' + chapters.length + ' 章 · 约 ' + full.replace(/\s/g, '').length.toLocaleString() + ' 字，可点「开始蒸馏」');
        $('.dsrc__clear').disabled = false;
      };
      s.clearTexts = () => {
        const dlg = panel.closest('.modal, .mtool'); const ta = dlg ? dlg.querySelector('textarea') : null;
        if (ta) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, '');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        s.selected = new Set();
        $('.dsrc__chs').querySelectorAll('input').forEach((cb) => { cb.checked = false; });
        paintLoad();
        status('');
      };
      $('.dsrc__go').addEventListener('click', s.search);
      $('.dsrc__refresh').addEventListener('click', s.refreshBookSources);
      $('.dsrc__load').addEventListener('click', s.loadTexts);
      $('.dsrc__clear').addEventListener('click', s.clearTexts);
      $('.dsrc__input').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') s.search(); });
      s.reloadSources();
      return panel;
    };
    const watch = () => {
      const panel = document.querySelector('.dsrc');
      if (panel) return;
      if (!findHost()) return;
      const p = build();
      if (p) mount(p);
    };
    if (document.body) {
      new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
      watch();
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
        watch();
      });
    }
  };

  // 工作台入口 dock：小说主界面右下角常驻三个入口——文档工作台 / 技能广场 / 任务状态。
  // 这些页面由服务端直渲染（web/ 无源码，新能力进不去主界面），dock 只是跳转入口。
  // ============ 工作台入口：Fabula 标志旁的胶囊（同页跳转） ============
  // 两个入口：文档工作台、评审团。技能广场/任务状态从文档工作台的左栏底部进入。
  //
  // 评审团必须有小说侧的入口：这套机制是给两个工作台做的，
  // 而小说主界面是官方前端（web/ 无源码），只能靠这里注入。
  // 没有这个胶囊，小说用户永远进不去评审机制——功能做了等于没做。
  const installHeaderLink = () => {
    // 评审团入口改到输入坞（技能/文件旁边）——写东西的时候就在手边，
    // 不用先回标题栏找。这里只留工作台入口。
    const pills = [
      { id: "__wx_docslink", href: "/docs", text: "文档工作台", color: "#1d4ed8", bg: "#eef3ff", border: "#cdd9f5" },
      { id: "__wx_biblelink", href: "/bible", text: "小说档案", color: "#5b5b66", bg: "#f6f6f8", border: "#e2e2e8",
        title: "小说档案：人物状态、伏笔追踪、世界规则、一致性审计与 Word/EPUB 导出" },
      // 回收站必须有入口，否则「删掉的书去哪了」没人答得上来。
      // 官方前端删书是软删除（只打 deleted_at），而且它调 list_trash 时总带 bookId，
      // 只会命中文件回收站——书籍回收站在界面上完全打不开，
      // 删掉的书就只能在 books 表里越堆越多。这里给一个常驻入口。
      { id: "__wx_trashlink", href: "/trash", text: "回收站", color: "#5b5b66", bg: "#f6f6f8", border: "#e2e2e8",
        title: "回收站：删除的书都在这里，可恢复或彻底删除" },
      // 备份只有导出入口（设置里「导出全部数据」），恢复没有入口——
      // 换机器/误删时备份 zip 无处可用。这里和文档侧一样给一个常驻入口。
      { id: "__wx_backuplink", href: "/backup", text: "备份与恢复", color: "#5b5b66", bg: "#f6f6f8", border: "#e2e2e8",
        title: "备份与恢复：导出全量 zip，或从备份 zip 恢复（需重启生效）" },
      // 在线更新：从 GitHub 仓库拉取最新版并自动重启，不用再登服务器手动 git pull。
      { id: "__wx_updatelink", href: "/update", text: "检查更新", color: "#166534", bg: "#f0fdf4", border: "#bbf7d0",
        title: "检查更新：从 GitHub 仓库检查新版本，一键拉取并重启（失败自动回滚）" },
      // 仓库地址常驻入口：团队「节点动力」的 GitHub 仓库与联系方式。
      { id: "__wx_repolink", href: "https://github.com/Messersson/fabula", text: "GitHub 仓库", color: "#5b5b66", bg: "#f6f6f8", border: "#e2e2e8",
        title: "节点动力 · Fabula 仓库：https://github.com/Messersson/fabula（联系 L20240610@outlook.com）", external: true },
    ];
    const build = () => {
      const header = document.querySelector(".header");
      if (!header) return;
      const brand = header.querySelector(".header__brand");
      let anchor = brand;
      for (const spec of pills) {
        if (document.getElementById(spec.id)) {
          anchor = document.getElementById(spec.id);
          continue;
        }
        const link = document.createElement("a");
        link.id = spec.id;
        link.href = spec.href;
        if (spec.external) { link.target = "_blank"; link.rel = "noopener noreferrer"; }
        link.textContent = spec.text;
        link.title = spec.title || "文档工作台：15 种文档类型 + 自定义";
        // 注意：本文件整体是一个模板字符串，这里只能用字符串拼接，
        // 不能用反引号或美元花括号插值——那会被外层模板先解释掉。
        link.style.cssText = "display:inline-flex;align-items:center;gap:5px;padding:4px 12px;border-radius:999px;"
          + "background:" + spec.bg + ";border:1px solid " + spec.border + ";color:" + spec.color
          + ";font-size:12.5px;text-decoration:none;margin-left:8px;";
        link.onmouseenter = () => { link.style.filter = "brightness(.96)"; };
        link.onmouseleave = () => { link.style.filter = ""; };
        if (anchor && anchor.parentElement === header) header.insertBefore(link, anchor.nextSibling);
        else header.appendChild(link);
        anchor = link;
      }
    };
    if (document.body) build();
    onDomChange(build);
  };


  installDistillSearch();
  // 建书弹窗有两个分支：「开启新书」有 .nb__modes 标签栏，「我有设定·带稿共建」是子弹窗、
  // 没有标签栏但同样有「章节计划」。只按 .nb__modes 判断会把后者漏掉——
  // 那正是用户截图里「全托管/带稿共建没有技能和写作配置」的原因。
  const isCreateModal = (modal) => !!(modal.querySelector('.nb__modes')
    || /章节计划/.test(modal.textContent || ''));

  // ============ 建书弹窗：补一个「创作技能」选择器 ============
  // 官方前端的建书弹窗只有题材/书名/章数，没有技能选择，而建书时写死只带
  // 「新书共创」——作者想指定写法（剧情推演/细纲/正文/文风）无处可选。
  // 这里往弹窗里插一块复选框，选中结果存在 window.__wxCreateSkills，
  // 由上面的 IPC 包装在提交 chat_stream 时并进 skills。
  const installCreateSkillPicker = () => {
    var listCache = null;
    var renderList = function (box) {
      if (!listCache) return;
      var picked = Array.isArray(window.__wxCreateSkills) ? window.__wxCreateSkills : [];
      var html = '';
      for (var i = 0; i < listCache.length; i++) {
        var sk = listCache[i];
        var on = picked.indexOf(sk.name) >= 0;
        html += '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;'
          + 'padding:4px 9px;border-radius:999px;border:1px solid ' + (on ? '#cdd9f5' : '#e6e8ec')
          + ';background:' + (on ? '#eef3ff' : '#fff') + ';cursor:pointer;color:#202124">'
          + '<input type="checkbox" data-wxskill="' + encodeURIComponent(sk.name) + '"'
          + (on ? ' checked' : '') + ' style="margin:0">'
          + sk.name.replace(/[<>&]/g, '')
          + '</label>';
      }
      box.innerHTML = html;
      var inputs = box.querySelectorAll('input[data-wxskill]');
      for (var j = 0; j < inputs.length; j++) {
        inputs[j].addEventListener('change', function (ev) {
          var name = decodeURIComponent(ev.target.getAttribute('data-wxskill'));
          var cur = Array.isArray(window.__wxCreateSkills) ? window.__wxCreateSkills.slice() : [];
          var at = cur.indexOf(name);
          if (ev.target.checked && at < 0) cur.push(name);
          if (!ev.target.checked && at >= 0) cur.splice(at, 1);
          window.__wxCreateSkills = cur;
          renderList(box);
        });
      }
    };
    var build = function () {
      var modal = document.querySelector('.modal--file');
      if (!modal || !isCreateModal(modal)) return;
      if (modal.querySelector('#__wx_createskills')) return;
      var foot = modal.querySelector('.modal__foot');
      if (!foot || !foot.parentNode) return;
      var box = document.createElement('div');
      box.id = '__wx_createskills';
      box.className = 'nb__field';
      box.innerHTML = '<div class="nb__label">创作技能<span class="nb__opt">选填</span></div>'
        + '<div class="nb__hint">勾上会在共创的每一轮里生效；不勾就只走「新书共创」的固定工作流。</div>'
        + '<div id="__wx_createskills_list" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;'
        + 'max-height:132px;overflow:auto;padding:2px"></div>';
      foot.parentNode.insertBefore(box, foot);
      var listBox = box.querySelector('#__wx_createskills_list');
      if (listCache) { renderList(listBox); return; }
      Promise.resolve(internals.invoke('list_skills')).then(function (rows) {
        if (!Array.isArray(rows)) return;
        var seen = {};
        listCache = rows.filter(function (s) {
          if (!s || s.enabled === false) return false;
          if (String(s.id || '').slice(-6) === '::chat') return false;
          if (seen[s.name]) return false;
          seen[s.name] = 1;
          return true;
        }).sort(function (a, b) {
          var ao = a.origin === 'official' ? 0 : 1;
          var bo = b.origin === 'official' ? 0 : 1;
          if (ao !== bo) return ao - bo;
          return String(a.name).localeCompare(String(b.name), 'zh-CN');
        });
        if (box.isConnected) renderList(listBox);
      }).catch(function (e) { _quiet('renderList', e); });
    };
    if (document.body) build();
    onDomChange(build);
  };

  // ============ 建书弹窗：补「写作配置」（篇制/字数/偏好/去味/文风/四类写法） ============
  // 官方前端把这些都放在建书之后的「本书写作配置」里，建书时只有题材和章数。
  // 结果是：建完书、AI 已经按默认值开始共创，作者还得回头进书卡改一遍。
  // 这里把同一套 settings 提前到弹窗里，创建那一轮之前写入（见 IPC 包装）。
  const installCreateConfigPanel = () => {
    var skillsCache = null;
    var FORM_OPTS = [['', '未设 · 默认'], ['short', '短篇 1–3万'], ['medium', '中篇 3–15万'],
      ['midlong', '中长篇 15–50万'], ['long', '长篇 50万+']];
    var LEN_OPTS = [['short', '短章'], ['standard', '标准'], ['long', '长章']];
    var PREFS = [
      ['book_pref_dialogue', '对白', [['dense', '对白流'], ['', '均衡'], ['narrative', '叙述流']]],
      ['book_pref_emotion', '情绪', [['restrained', '克制'], ['', '适中'], ['intense', '浓烈']]],
      ['book_pref_pacing', '节奏', [['fast', '快爆'], ['', '稳步'], ['slow', '慢热']]],
      ['book_pref_style', '描写', [['oral', '直白'], ['', '适中'], ['literary', '文学']]],
    ];
    var HUMANIZE = [['official:standard', '官方标准'], ['official:deep', '官方深度'], ['none', '关闭']];
    var TASKS = [['plot', '剧情规划'], ['outline', '细纲'], ['body', '正文'], ['revise', '改写']];
    var cfg = function () { return (window.__wxCreateConfig = window.__wxCreateConfig || {}); };
    var label = '<span style="flex:0 0 72px;color:#70757d;font-size:12.5px">';
    var btnStyle = function (on) {
      return 'font-size:12.5px;padding:3px 10px;border-radius:999px;cursor:pointer;'
        + 'border:1px solid ' + (on ? '#cdd9f5' : '#e6e8ec') + ';'
        + 'background:' + (on ? '#eef3ff' : '#fff') + ';color:' + (on ? '#1d4ed8' : '#202124') + ';';
    };
    var seg = function (key, opts, current) {
      var html = '';
      for (var i = 0; i < opts.length; i++) {
        var on = String(opts[i][0]) === String(current);
        html += '<button type="button" data-cfg="' + key + '" data-val="' + opts[i][0] + '" style="'
          + btnStyle(on) + '">' + opts[i][1] + '</button>';
      }
      return '<span style="display:flex;gap:6px;flex-wrap:wrap">' + html + '</span>';
    };
    var sel = function (key, opts, current) {
      var html = '<select data-cfg="' + key + '" style="font:inherit;font-size:12.5px;padding:3px 8px;'
        + 'border-radius:8px;border:1px solid #e6e8ec;background:#fff;max-width:260px">';
      for (var i = 0; i < opts.length; i++) {
        var on = String(opts[i][0]) === String(current);
        html += '<option value="' + opts[i][0] + '"' + (on ? ' selected' : '') + '>' + opts[i][1] + '</option>';
      }
      return html + '</select>';
    };
    var row = function (title, control) {
      return '<div style="display:flex;align-items:center;gap:10px;margin-top:8px">'
        + label + title + '</span>' + control + '</div>';
    };
    var renderBody = function (box) {
      var c = cfg();
      var html = '';
      html += row('篇制', sel('book_form', FORM_OPTS, c.book_form == null ? '' : c.book_form));
      html += row('单章字数', seg('book_body_length', LEN_OPTS,
        c.book_body_length == null ? 'standard' : c.book_body_length));
      for (var i = 0; i < PREFS.length; i++) {
        var p = PREFS[i];
        html += row(p[1], seg(p[0], p[2], c[p[0]] == null ? '' : c[p[0]]));
      }
      html += row('自动去味', sel('book_humanize', HUMANIZE,
        c.book_humanize == null ? 'official:standard' : c.book_humanize));
      var styles = [['auto', '自动 · 跟随题材'], ['off', '关闭 · 不注入文风']];
      var prim = {};
      if (skillsCache) {
        for (var k = 0; k < skillsCache.length; k++) {
          var sk = skillsCache[k];
          if (sk.kind === 'style') styles.push(['style:' + sk.id, '' + sk.name]);
          if (sk.usageMode === 'primary' && sk.targets && sk.targets.length) {
            for (var t = 0; t < sk.targets.length; t++) {
              var tk = sk.targets[t];
              if (tk !== 'plot' && tk !== 'outline' && tk !== 'body' && tk !== 'revise') continue;
              if (!prim[tk]) prim[tk] = [];
              prim[tk].push([sk.id, sk.name]);
            }
          }
        }
      }
      html += row('文风', sel('book_style', styles, c.book_style == null ? 'auto' : c.book_style));
      for (var j = 0; j < TASKS.length; j++) {
        var task = TASKS[j];
        var opts = [['', '官方默认']].concat(prim[task[0]] || []);
        html += row(task[1] + '写法', sel('book_primary_skill:' + task[0], opts,
          c['book_primary_skill:' + task[0]] == null ? '' : c['book_primary_skill:' + task[0]]));
      }
      box.innerHTML = html;
      var nodes = box.querySelectorAll('[data-cfg]');
      for (var n = 0; n < nodes.length; n++) {
        var node = nodes[n];
        var handler = function (ev) {
          var el = ev.currentTarget;
          var key = el.getAttribute('data-cfg');
          var val = el.tagName === 'SELECT' ? el.value : el.getAttribute('data-val');
          var c2 = cfg();
          c2[key] = val;
          window.__wxCreateConfig = c2;
          renderBody(box);
        };
        if (node.tagName === 'SELECT') node.addEventListener('change', handler);
        else node.addEventListener('click', handler);
      }
    };
    var build = function () {
      var modal = document.querySelector('.modal--file');
      if (!modal || !isCreateModal(modal)) return;
      if (modal.querySelector('#__wx_createcfg')) return;
      var foot = modal.querySelector('.modal__foot');
      if (!foot || !foot.parentNode) return;
      var wrap = document.createElement('div');
      wrap.id = '__wx_createcfg';
      wrap.className = 'nb__field';
      wrap.innerHTML = '<details><summary class="nb__label" style="cursor:pointer">写作配置'
        + '<span class="nb__opt">选填</span></summary>'
        + '<div class="nb__hint">和书卡里的「本书写作配置」是同一套设置，建书后也能改；这里配好，第一段正文就按它写。</div>'
        + '<div id="__wx_createcfg_body"></div></details>';
      foot.parentNode.insertBefore(wrap, foot);
      var box = wrap.querySelector('#__wx_createcfg_body');
      if (skillsCache) { renderBody(box); return; }
      Promise.resolve(internals.invoke('list_skills')).then(function (rows) {
        if (!Array.isArray(rows)) return;
        var seen = {};
        skillsCache = rows.filter(function (sk) {
          if (!sk || sk.enabled === false) return false;
          if (String(sk.id || '').slice(-6) === '::chat') return false;
          if (seen[sk.id]) return false;
          seen[sk.id] = 1;
          return true;
        });
        if (box.isConnected) renderBody(box);
      }).catch(function (e) { _quiet('renderBody', e); });
    };
    if (document.body) build();
    onDomChange(build);
  };

  ${batchStepsSnippet()}

  // ============ 输入坞：在「技能 / 文件」旁边加「评审」 ============
  // 写作时最需要的两个动作是「继续写」和「让人看看」，后者不该藏在标题栏。
  const installDockReview = () => {
    var build = function () {
      var bar = document.querySelector('.dock__toolbar');
      if (!bar || bar.querySelector('#__wx_dockreview')) return;
      var fileBtn = bar.querySelector('.dock__file');
      var a = document.createElement('a');
      a.id = '__wx_dockreview';
      a.href = '/review?workbench=novel';
      a.className = 'dock__file';
      a.title = '打开评审团：多厂商独立评审 → 交叉验证 → 按意见改稿';
      a.style.textDecoration = 'none';
      a.innerHTML = '<span class="dock__control-label">评审</span>';
      if (fileBtn) bar.insertBefore(a, fileBtn.nextSibling);
      else bar.appendChild(a);
    };
    if (document.body) build();
    onDomChange(build);
  };

  const _domHooks = [];
  let _domTimer = null;
  const onDomChange = (fn) => { _domHooks.push(fn); };
  new MutationObserver(() => {
    if (_domTimer) return;
    _domTimer = setTimeout(() => { _domTimer = null; for (const fn of _domHooks) { try { fn(); } catch (e) { /* ignore */ } } }, 140);
  }).observe(document.documentElement, { childList: true, subtree: true });

  installHeaderLink();
  installDockReview();
  installCreateSkillPicker();
  installCreateConfigPanel();
})();
`.trim();
};

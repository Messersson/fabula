'use strict';

// 全量备份的恢复入口（对应前端的「导出全部数据」exportAllData）。
//
// 为什么需要：exportAllData 能把 fabula.db、配置与书稿目录打成一个 zip，
// 但界面上只有「导出」没有「恢复」——换机器、误删、库损坏时，手上那个备份 zip
// 没有任何入口用得上。web/ 下只有预构建产物，加不了按钮，只能服务端直渲染页面。
//
// 恢复不是「上传即覆盖」：
//   1. 上传的 zip 先校验（能解开、里面确实是 Fabula 的库、integrity_check 通过）；
//   2. 校验过的备份先放进 DATA_DIR/.restore 暂存，页面列出里面有什么，要求二次确认；
//   3. 确认后只写一份「排队」标记，真正的覆盖在下次启动、开库之前执行——
//      服务正在读写同一个库和书稿目录，半路替换只会两边都坏；
//   4. 覆盖前把当前库 VACUUM INTO 成 writerx.backup-before-restore-<时间戳>.db（保留最近 5 份），
//      旧的书稿目录改名到 restore-old-<时间戳>/ 留底；
//   5. 备份里 channel_key__% 在导出时被脱敏成 '***'，恢复后渠道 Key 需要重填；
//      config.json 里同样的 Key 也是 '***'，所以不覆盖当前 config.json。
//
// 路由：GET /backup（页面）、GET /backup/export（导出一份新备份）、
//       POST /backup/inspect（上传校验）、POST /backup/restore（确认并排队）、
//       POST /backup/cancel（撤销排队/暂存）。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderTeamFooter } = require('./team-footer');
const { DatabaseSync } = require('node:sqlite');
const { one, DATA_DIR, DB_PATH } = require('./db');
const { parseZip } = require('./zip');
const { readJsonObject, readJsonArray } = require('./json-safe');
const { assertInside } = require('./fs-safe');
const log = require('./log');
const { escapeHtml, sendHtml, readForm } = require('./status-page');

const FOLDERS = ['books', 'versions', 'trash', 'asset_updates', 'exports'];
const ASSET_FILES = ['prompts.defaults.json', 'sources.json', 'sensitive_words.txt'];
const ROOT_FILES = new Set([...ASSET_FILES, 'config.json', 'fabula.db']);
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;       // 单个备份 zip 上限
const MAX_FORM_BYTES = 96 * 1024 * 1024;         // base64 后约 4/3，留足余量
const RESTORE_DIR = path.join(DATA_DIR, '.restore');
const SNAPSHOT_KEEP = 5;

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function fmtTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function timeStamp() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// 校验压缩包并读取其中数据库的概况。entries 返回给 stageRestore 复用，避免二次解压。
function parseAndValidate(buffer, fileName = '') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('没有收到备份文件');
  if (buffer.length > MAX_BACKUP_BYTES) {
    throw new Error(`备份文件过大（${fmtSize(buffer.length)}），上限 ${fmtSize(MAX_BACKUP_BYTES)}`);
  }
  let entries;
  try {
    entries = parseZip(buffer);
  } catch (error) {
    throw new Error(`备份文件损坏或不是 zip：${error.message}`);
  }
  const dbEntry = entries.find((item) => item.name === 'fabula.db');
  if (!dbEntry) throw new Error('这不是 Fabula 的全量备份：压缩包里没有 fabula.db');
  const meta = inspectDatabase(dbEntry.data, entries, { fileName, zipSize: buffer.length });
  return { entries, meta };
}

function inspectDatabase(dbBuffer, entries, extra = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-inspect-'));
  const tempDb = path.join(tempDir, 'fabula.db');
  try {
    fs.writeFileSync(tempDb, dbBuffer);
    let db;
    try {
      db = new DatabaseSync(tempDb, { readOnly: true });
    } catch (error) {
      throw new Error(`备份里的 fabula.db 打不开：${error.message}`);
    }
    try {
      let check;
      try { check = db.prepare('PRAGMA integrity_check').all(); }
      catch (error) { throw new Error(`备份里的 fabula.db 打不开：${error.message}`); }
      const verdict = check.map((row) => Object.values(row)[0]).join('; ');
      if (verdict !== 'ok') throw new Error(`备份里的数据库已损坏（${String(verdict).slice(0, 120)}）`);
      let names;
      try {
        names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
      } catch (error) { throw new Error(`备份里的 fabula.db 打不开：${error.message}`); }
      for (const need of ['settings', 'books']) {
        if (!names.includes(need)) throw new Error(`这不是 Fabula 的全量备份：库里缺少 ${need} 表`);
      }
      const has = (table) => names.includes(table);
      const cols = (table) => {
        try { return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name); }
        catch (error) { log.debug('backup', `读取 ${table} 表结构失败`, error); return []; }
      };
      const num = (sql, ...args) => {
        try {
          const row = db.prepare(sql).get(...args);
          return Number((row && Object.values(row)[0]) || 0);
        } catch (error) { log.debug('backup', '统计备份表数据失败', error); return 0; }
      };
      const activeCount = (table) => (cols(table).includes('deleted_at')
        ? num(`SELECT COUNT(*) FROM ${table} WHERE deleted_at IS NULL`)
        : num(`SELECT COUNT(*) FROM ${table}`));
      const books = activeCount('books');
      const docs = has('doc_projects') ? activeCount('doc_projects') : 0;
      const sessions = has('sessions') ? num('SELECT COUNT(*) FROM sessions') : 0;
      const messages = has('messages') ? num('SELECT COUNT(*) FROM messages') : 0;
      let version = 0;
      try {
        const row = db.prepare('PRAGMA user_version').get();
        version = Number((row && (row.user_version != null ? row.user_version : row['user_version'])) || 0);
      } catch (error) { log.debug('backup', '读取库结构版本失败', error); }
      let channels = [];
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key='channels'").get();
        channels = readJsonArray(row && row.value, []);
      } catch (error) { log.debug('backup', '读取备份里的渠道列表失败', error); }
      const redactedKeys = num("SELECT COUNT(*) FROM settings WHERE key LIKE 'channel_key__%' AND value='***'");

      const entryNames = entries.map((item) => item.name);
      const folders = FOLDERS.filter((folder) => entryNames.some((n) => n.startsWith(`${folder}/`)));
      const configFiles = [...ASSET_FILES, 'config.json'].filter((name) => entryNames.includes(name));
      const skipped = entryNames.filter((n) => !ROOT_FILES.has(n) && !FOLDERS.some((f) => n.startsWith(`${f}/`))).length;
      return {
        fileName: extra.fileName || '',
        zipSize: extra.zipSize || 0,
        fileCount: entries.length,
        dbSize: dbBuffer.length,
        userVersion: version,
        stats: { books, docs, sessions, messages, channels: channels.length, redactedKeys },
        folders,
        configFiles,
        skipped,
        checkedAt: Date.now(),
      };
    } finally {
      try { db.close(); } catch (error) { log.debug('backup', '关闭校验用数据库连接失败', error); }
    }
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (error) { log.debug('backup', '清理校验临时目录失败', error); }
  }
}

// 只校验，不落盘。
function inspectBackup(buffer) {
  return parseAndValidate(buffer).meta;
}

// 把校验过的备份写进暂存区（只取白名单内的条目：fabula.db、三个资产文件、config.json
// 与五个数据目录；其余条目忽略并计数）。
function stageRestore(buffer, { fileName = '' } = {}) {
  const { entries, meta } = parseAndValidate(buffer, fileName);
  const payload = path.join(RESTORE_DIR, 'payload');
  fs.mkdirSync(payload, { recursive: true });
  for (const name of fs.readdirSync(payload)) fs.rmSync(path.join(payload, name), { recursive: true, force: true });
  let wrote = 0;
  for (const entry of entries) {
    const name = entry.name;
    const isRoot = ROOT_FILES.has(name);
    const isFolder = FOLDERS.some((folder) => name.startsWith(`${folder}/`));
    if (!isRoot && !isFolder) continue;
    const target = assertInside(payload, path.join(payload, ...name.split('/')), '备份条目路径');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.data);
    wrote += 1;
  }
  const staged = { ...meta, stagedAt: Date.now(), stagedFiles: wrote };
  fs.writeFileSync(path.join(RESTORE_DIR, 'meta.json'), JSON.stringify(staged, null, 2), 'utf-8');
  // 上一次的排队标记作废——新上传的备份还没被确认
  fs.rmSync(path.join(RESTORE_DIR, 'armed.json'), { force: true });
  return staged;
}

function readStateFile(file) {
  const fp = path.join(RESTORE_DIR, file);
  if (!fs.existsSync(fp)) return null;
  let raw = '';
  try { raw = fs.readFileSync(fp, 'utf-8'); }
  catch (error) { log.warn('backup', '读取恢复状态失败', error); return null; }
  return readJsonObject(raw, null);
}

function readRestoreState() {
  const meta = readStateFile('meta.json');
  const armed = readStateFile('armed.json');
  const staged = !!meta && fs.existsSync(path.join(RESTORE_DIR, 'payload', 'fabula.db'));
  return { staged, meta, armed };
}

function armRestore() {
  const state = readRestoreState();
  if (!state.staged || !state.meta) throw new Error('还没有通过校验的备份，请先上传备份文件');
  const armed = { ...state.meta, armedAt: Date.now() };
  fs.writeFileSync(path.join(RESTORE_DIR, 'armed.json'), JSON.stringify(armed, null, 2), 'utf-8');
  return armed;
}

function cancelPendingRestore() {
  if (fs.existsSync(RESTORE_DIR)) fs.rmSync(RESTORE_DIR, { recursive: true, force: true });
  return { ok: true };
}

function pruneSnapshots(dir) {
  try {
    const files = fs.readdirSync(dir)
      .filter((name) => /^writerx\.backup-before-restore-\d{8}-\d{6}(?:-\d+)?\.db$/.test(name))
      .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const item of files.slice(SNAPSHOT_KEEP)) fs.rmSync(path.join(dir, item.name), { force: true });
  } catch (error) {
    log.warn('backup', '清理旧恢复快照失败', error);
  }
}

function pruneOldDirs(keepName) {
  let entries = [];
  try { entries = fs.readdirSync(DATA_DIR, { withFileTypes: true }); }
  catch (error) { log.debug('backup', '列出数据目录失败', error); return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^restore-old-/.test(entry.name) || entry.name === keepName) continue;
    try { fs.rmSync(path.join(DATA_DIR, entry.name), { recursive: true, force: true }); }
    catch (error) { log.warn('backup', `清理旧留底目录 ${entry.name} 失败`, error); }
  }
}

// 覆盖前给当前库留一份能直接打开的完整快照。VACUUM INTO 会把 WAL 内容一并写入，
// 比直接复制库文件更可靠；失败时退回复制并保留原因，两步都失败才算快照失败。
function snapshotCurrentDb(stamp) {
  if (!fs.existsSync(DB_PATH)) return '';
  const dir = path.dirname(DB_PATH);
  let target = path.join(dir, `writerx.backup-before-restore-${stamp}.db`);
  let seq = 1;
  while (fs.existsSync(target)) target = path.join(dir, `writerx.backup-before-restore-${stamp}-${seq++}.db`);
  let live = null;
  try {
    live = new DatabaseSync(DB_PATH);
    try { live.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }
    catch (error) { log.warn('backup', '恢复前 WAL 合并失败，快照可能缺少最近写入', error); }
    live.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    live.close();
    live = null;
    pruneSnapshots(dir);
    return target;
  } catch (error) {
    log.warn('backup', 'VACUUM INTO 快照失败，改为直接复制库文件', error);
    try { if (live) live.close(); } catch (closeError) { log.debug('backup', '关闭快照数据库连接失败', closeError); }
    try {
      fs.copyFileSync(DB_PATH, target);
      pruneSnapshots(dir);
      return target;
    } catch (copyError) {
      log.error('backup', '复制当前数据库失败', copyError);
      return '';
    }
  }
}

// 在服务启动、开库之前调用（见 server.js）。没有排队标记时什么都不做。
function applyArmedRestore() {
  const armedFile = path.join(RESTORE_DIR, 'armed.json');
  if (!fs.existsSync(armedFile)) return { applied: false };
  let meta = {};
  try { meta = readJsonObject(fs.readFileSync(armedFile, 'utf-8'), {}); }
  catch (error) { log.warn('backup', '读取恢复标记失败', error); }
  const payload = path.join(RESTORE_DIR, 'payload');
  const stagedDb = path.join(payload, 'fabula.db');
  if (!fs.existsSync(stagedDb)) {
    fs.rmSync(RESTORE_DIR, { recursive: true, force: true });
    throw new Error('恢复暂存区不完整（缺少 fabula.db），已取消本次恢复');
  }
  const stamp = timeStamp();
  const snapshot = snapshotCurrentDb(stamp);
  if (snapshot === '' && fs.existsSync(DB_PATH)) {
    throw new Error('覆盖前备份当前数据库失败，已中止恢复（原数据未改动）');
  }
  // 1) 换库：先清掉旧库的 WAL/SHM，避免旧日志把新库覆盖回去
  for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(DB_PATH + suffix, { force: true });
  const incoming = `${DB_PATH}.restoring`;
  fs.copyFileSync(stagedDb, incoming);
  fs.renameSync(incoming, DB_PATH);
  // 2) 换书稿/版本/回收站等目录：旧的改名留底，新的整目录搬进来；备份里没有的目录也照样清走
  const oldRoot = path.join(DATA_DIR, `restore-old-${stamp}`);
  pruneOldDirs(path.basename(oldRoot));
  fs.mkdirSync(oldRoot, { recursive: true });
  const moved = [];
  for (const folder of FOLDERS) {
    const current = path.join(DATA_DIR, folder);
    if (fs.existsSync(current)) fs.renameSync(current, path.join(oldRoot, folder));
    const staged = path.join(payload, folder);
    if (fs.existsSync(staged)) {
      fs.renameSync(staged, current);
      moved.push(folder);
    }
  }
  // 3) 默认资源（提示词/书源/敏感词）跟着备份走；config.json 不动（里面的 Key 已脱敏）
  for (const name of ASSET_FILES) {
    const src = path.join(payload, name);
    if (!fs.existsSync(src)) continue;
    fs.copyFileSync(src, path.join(DATA_DIR, name));
  }
  // 4) 清掉暂存；恢复后的库由调用方重新 open
  fs.rmSync(RESTORE_DIR, { recursive: true, force: true });
  return { applied: true, snapshot, oldRoot, folders: moved, meta };
}

function countActiveRuns() {
  try {
    const a = one(`SELECT COUNT(*) AS n FROM generation_runs WHERE status IN ('running','retrying')`);
    const b = one(`SELECT COUNT(*) AS n FROM review_rounds WHERE status='running'`);
    return Number((a && a.n) || 0) + Number((b && b.n) || 0);
  } catch (error) {
    log.debug('backup', '统计运行中任务失败', error);
    return 0;
  }
}

function currentSummary() {
  const num = (sql) => {
    try { return Number((one(sql) || {}).n || 0); }
    catch (error) { log.debug('backup', '统计当前数据失败', error); return 0; }
  };
  let dbSize = 0;
  try { dbSize = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0; }
  catch (error) { log.debug('backup', '读取数据库大小失败', error); }
  let lastBackup = null;
  const fp = path.join(DATA_DIR, 'exports', 'fabula_backup.zip');
  try {
    if (fs.existsSync(fp)) {
      const st = fs.statSync(fp);
      lastBackup = { name: 'fabula_backup.zip', size: st.size, mtime: st.mtimeMs };
    }
  } catch (error) { log.debug('backup', '读取备份文件信息失败', error); }
  return {
    books: num('SELECT COUNT(*) AS n FROM books WHERE deleted_at IS NULL'),
    docs: num('SELECT COUNT(*) AS n FROM doc_projects WHERE deleted_at IS NULL'),
    dbSize,
    lastBackup,
  };
}

const CSS = `
  :root { color-scheme: light; --bg:#fafafa; --card:#fff; --line:#e6e6e8; --text:#1a1a1c; --sub:#6b6b73;
    --danger:#b3261e; --danger-bg:#fdf3f2; --ok:#0f6e56; --ok-bg:#eef8f3; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
    font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; }
  .wrap { max-width:860px; margin:0 auto; padding:32px 20px 60px; }
  h1 { font-size:20px; margin:0; }
  .bar { display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; gap:12px; }
  .back { color:var(--sub); text-decoration:none; font-size:13px; }
  .back:hover { color:var(--text); }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px 18px; margin-bottom:14px; }
  .card h2 { font-size:15px; margin:0 0 8px; }
  .kv { display:flex; flex-wrap:wrap; gap:6px 18px; font-size:13px; color:var(--sub); }
  .kv b { color:var(--text); font-weight:600; }
  .banner { border-radius:10px; padding:10px 14px; font-size:13px; margin-bottom:14px; }
  .banner--bad { background:var(--danger-bg); border:1px solid #f0cfcb; color:#7a1a14; }
  .banner--ok { background:var(--ok-bg); border:1px solid #bfe0d2; color:#0f6e56; }
  .banner--warn { background:#fff7e6; border:1px solid #f0dcb0; color:#6b4a00; }
  button, .btn { font:inherit; font-size:13px; padding:7px 16px; border-radius:999px; border:1px solid var(--line);
    background:#fff; color:var(--text); cursor:pointer; text-decoration:none; display:inline-block; }
  button:hover, .btn:hover { background:#f5f5f7; }
  .btn--primary { background:#2563eb; border-color:#2563eb; color:#fff; }
  .btn--primary:hover { background:#1d4ed8; }
  .btn--danger { border-color:#e8c4c1; color:var(--danger); }
  .btn--danger:hover { background:var(--danger-bg); }
  .hint { font-size:12px; color:var(--sub); margin-top:8px; }
  .acts { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-top:12px; }
  input[type="file"] { font:inherit; font-size:13px; }
  ul.plain { margin:6px 0 0; padding-left:18px; font-size:13px; color:var(--sub); }
  code { background:#f0f0f2; padding:1px 5px; border-radius:4px; font-size:12px; }
`;

function shell(title, body) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Fabula</title>
<style>${CSS}</style></head>
<body><div class="wrap">${body}${renderTeamFooter()}</div></body></html>`;
}

const PICK_SCRIPT = `<script>
  function bkPick(input) {
    var file = input.files && input.files[0];
    var info = document.getElementById('bkInfo');
    var field = document.getElementById('bkData');
    field.value = '';
    if (!file) { info.textContent = ''; return; }
    if (file.size > 64 * 1024 * 1024) { alert('备份文件太大（上限 64MB）'); input.value = ''; return; }
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      field.value = text.slice(text.indexOf(',') + 1);
      info.textContent = '已读取 ' + file.name + '（' + (file.size / 1048576).toFixed(1) + ' MB），点下方按钮开始校验';
    };
    reader.onerror = function () { alert('读取文件失败'); input.value = ''; };
    reader.readAsDataURL(file);
  }
  function bkSubmit(form) {
    var field = document.getElementById('bkData');
    if (!field || !field.value) { alert('请先选择一个备份 zip 文件'); return false; }
    var btn = form.querySelector('button[type="submit"]');
    if (btn) { btn.disabled = true; btn.textContent = '校验中…'; }
    return true;
  }
</script>`;

function renderBackupPage({ csrf = '', notice = '', error = '' } = {}) {
  const state = readRestoreState();
  const summary = currentSummary();
  const banner = error
    ? `<div class="banner banner--bad">${escapeHtml(error)}</div>`
    : (notice ? `<div class="banner banner--ok">${escapeHtml(notice)}</div>` : '');
  let pending = '';
  if (state.armed) {
    const redacted = state.armed.stats && state.armed.stats.redactedKeys;
    pending = `<div class="banner banner--warn"><b>恢复已排队</b>（${escapeHtml(fmtTime(state.armed.armedAt))}）：重启 Fabula 服务后才会真正覆盖，
 重启前当前数据保持不变${redacted ? '；恢复后渠道 Key 需在「设置 → 渠道管理」重填' : ''}。</div>
 <form method="post" action="/backup/cancel" style="margin-bottom:14px">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <button type="submit">撤销恢复计划</button>
 </form>`;
  } else if (state.staged && state.meta) {
    pending = `<div class="banner banner--warn">有一份通过校验的备份等待确认：${escapeHtml(state.meta.fileName || '未命名备份')}
 （${escapeHtml(fmtTime(state.meta.stagedAt))}）。<a href="/backup?confirm=1">查看内容并确认恢复</a>
 <form method="post" action="/backup/cancel" style="display:inline">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <button type="submit" style="padding:2px 10px;font-size:12px">丢弃</button>
 </form></div>`;
  }
  const lastLine = summary.lastBackup
    ? `exports 里最近一次导出：${escapeHtml(summary.lastBackup.name)} · ${fmtSize(summary.lastBackup.size)} · ${escapeHtml(fmtTime(summary.lastBackup.mtime))}`
    : '还没有在服务里导出过备份。';
  const body = `<div class="bar">
 <div><h1>备份与恢复</h1></div>
 <span><a class="back" href="/docs">← 文档工作台</a>　<a class="back" href="/">小说工作台</a></span>
</div>
<p class="hint" style="margin:0 0 14px">全量备份包含数据库（书籍、文档、会话、设置）、提示词/书源/敏感词与书稿/版本/回收站目录。换了机器、误删或库损坏时，用这里的「从备份恢复」找回。</p>
${banner}
${pending}
<div class="card">
 <h2>当前数据</h2>
 <div class="kv"><span>书籍 <b>${summary.books}</b> 本</span><span>文档 <b>${summary.docs}</b> 份</span><span>数据库 <b>${fmtSize(summary.dbSize)}</b></span></div>
 <p class="hint">${lastLine}</p>
 <div class="acts"><a class="btn btn--primary" href="/backup/export">导出新备份（.zip）</a><span class="hint" style="margin:0">渠道 Key 在备份里会被脱敏成 ***</span></div>
</div>
${renderAutoBackupCard(csrf)}
<div class="card">
 <h2>从备份恢复</h2>
 <p class="hint" style="margin:0 0 6px">上传之前导出的 zip（上限 64MB）。先校验内容、再确认一次；确认后要重启 Fabula 服务才会覆盖。</p>
 <form method="post" action="/backup/inspect" id="bkForm" onsubmit="return bkSubmit(this)">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="zipFile" id="bkData" value="">
  <input type="file" id="bkInput" accept=".zip" onchange="bkPick(this)">
  <div class="hint" id="bkInfo"></div>
  <div class="acts"><button class="btn--primary" type="submit">上传并校验备份</button></div>
 </form>
</div>
<div class="card">
 <h2>恢复会做什么</h2>
 <ul class="plain">
  <li>先校验压缩包与其中的数据库（完整性检查不通过直接拒绝）；</li>
  <li>确认后排队，重启服务时在开库之前覆盖数据库与书稿目录；</li>
  <li>覆盖前自动把当前数据库快照到 <code>writerx.backup-before-restore-*.db</code>（保留最近 5 份），旧目录改名到 <code>restore-old-*</code> 留底；</li>
  <li>备份里的渠道 Key 在导出时已脱敏成 <code>***</code>，恢复后需在「设置 → 渠道管理」重填；当前 <code>config.json</code> 不会被覆盖；</li>
  <li>重启前请等正在进行的生成/评审任务结束，否则重启会中断它们（下次启动可从断点续跑）。</li>
 </ul>
</div>
${PICK_SCRIPT}`;
  return shell('备份与恢复', body);
}

function renderRestoreConfirm({ csrf = '', meta = {}, error = '', activeRuns = 0 } = {}) {
  const stats = meta.stats || {};
  const facts = [
    `备份文件：${meta.fileName || '上传的 zip'}（${fmtSize(meta.zipSize)}，压缩包内 ${Number(meta.fileCount || 0)} 个文件）`,
    `备份里的数据：书籍 ${Number(stats.books || 0)} 本 · 文档 ${Number(stats.docs || 0)} 份 · 会话 ${Number(stats.sessions || 0)} 条 · 消息 ${Number(stats.messages || 0)} 条`,
    `数据库：${fmtSize(meta.dbSize)}（库结构版本 v${Number(meta.userVersion || 0)}，完整性检查通过）`,
    `渠道：${Number(stats.channels || 0)} 个，其中 ${Number(stats.redactedKeys || 0)} 个的 Key 在备份里已脱敏（恢复后要重填）`,
    `包含的目录：${(meta.folders || []).join('、') || '（无书稿目录）'}`,
  ];
  const body = `<div class="bar"><h1>确认恢复</h1><a class="back" href="/backup">← 取消并返回</a></div>
${error ? `<div class="banner banner--bad">${escapeHtml(error)}</div>` : ''}
<div class="banner banner--bad">恢复会用这份备份<b>覆盖当前全部数据</b>（书籍、文档、会话、设置与书稿目录）。确认后需重启 Fabula 服务才会真正生效。</div>
${activeRuns > 0 ? `<div class="banner banner--warn">当前有 ${activeRuns} 个生成/评审任务在运行，重启会中断它们（下次启动可从断点续跑）。</div>` : ''}
<div class="card"><h2>这份备份里有什么</h2>
 <ul class="plain">${facts.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
</div>
<div class="card">
 <form method="post" action="/backup/restore" id="rForm">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;cursor:pointer">
   <input type="checkbox" name="confirm" value="1" required> 我确认用这份备份覆盖当前全部数据
  </label>
  <div class="acts">
   <button class="btn--danger" type="submit">确认覆盖并排队恢复</button>
   <a class="btn" href="/backup">取消</a>
  </div>
  <p class="hint">覆盖前会自动把当前数据库快照成 writerx.backup-before-restore-*.db，旧书稿目录改名到 restore-old-*，留底可回退。</p>
 </form>
</div>`;
  return shell('确认恢复', body);
}

// 读取 POST 表单并校验 CSRF。过大或令牌不对时已写好响应，返回 null 让调用方直接结束。
async function readPost(req, res, token) {
  const tooLarge = '上传内容过大（上限 96MB）';
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_FORM_BYTES) {
    sendHtml(res, renderBackupPage({ csrf: token, error: tooLarge }), 413);
    return null;
  }
  let form;
  try { form = await readForm(req, MAX_FORM_BYTES); }
  catch (error) { sendHtml(res, renderBackupPage({ csrf: token, error: tooLarge }), 413); return null; }
  if (String(form.get('csrf') || '') !== String(token || '')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('bad csrf');
    return null;
  }
  return form;
}

async function handleBackup(req, res, pathname, token) {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && pathname === '/backup') {
    if (u.searchParams.get('confirm') === '1') {
      const state = readRestoreState();
      if (state.staged && state.meta) {
        sendHtml(res, renderRestoreConfirm({ csrf: token, meta: state.meta, activeRuns: countActiveRuns() }));
        return true;
      }
    }
    const ok = u.searchParams.get('ok') || '';
    const notice = ok === 'cancelled' ? '已撤销待生效的恢复计划，数据没有变化。' : '';
    sendHtml(res, renderBackupPage({ csrf: token, notice }));
    return true;
  }
  if (req.method === 'GET' && pathname === '/backup/export') {
    try {
      const mis = require('./handlers-misc');
      const outPath = path.join(DATA_DIR, 'exports', 'fabula_backup.zip');
      const result = mis.exportAllData({ destPath: outPath });
      const data = fs.readFileSync(result.path);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="fabula_backup_${timeStamp()}.zip"`,
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch (error) {
      sendHtml(res, renderBackupPage({ csrf: token, error: `导出失败：${error.message || error}` }), 500);
    }
    return true;
  }
  if (req.method !== 'POST') return false;

  if (pathname === '/backup/inspect') {
    const form = await readPost(req, res, token);
    if (!form) return true;
    const base64 = String(form.get('zipFile') || '').replace(/\s+/g, '').replace(/ /g, '+');
    if (!base64) {
      sendHtml(res, renderBackupPage({ csrf: token, error: '没有收到备份文件，请重新选择 zip 后再试' }), 400);
      return true;
    }
    try {
      const buffer = Buffer.from(base64, 'base64');
      const staged = stageRestore(buffer, { fileName: String(form.get('fileName') || '').trim().slice(0, 160) });
      sendHtml(res, renderRestoreConfirm({ csrf: token, meta: staged, activeRuns: countActiveRuns() }));
    } catch (error) {
      sendHtml(res, renderBackupPage({ csrf: token, error: error.message || '校验失败' }), 400);
    }
    return true;
  }

  if (pathname === '/backup/restore') {
    const form = await readPost(req, res, token);
    if (!form) return true;
    if (String(form.get('confirm') || '') !== '1') {
      const state = readRestoreState();
      sendHtml(res, renderRestoreConfirm({
        csrf: token,
        meta: state.meta || {},
        error: '请勾选确认后再覆盖',
        activeRuns: countActiveRuns(),
      }), 400);
      return true;
    }
    try {
      armRestore();
      sendHtml(res, renderBackupPage({
        csrf: token,
        notice: '恢复已排队。请先等正在运行的任务结束，再重启 Fabula 服务；重启后恢复才会真正生效（覆盖前会自动留快照）。',
      }));
    } catch (error) {
      sendHtml(res, renderBackupPage({ csrf: token, error: error.message || '排队失败' }), 400);
    }
    return true;
  }

  if (pathname === '/backup/cancel') {
    const form = await readPost(req, res, token);
    if (!form) return true;
    cancelPendingRestore();
    res.writeHead(303, { Location: '/backup?ok=cancelled' });
    res.end();
    return true;
  }

  if (pathname === '/backup/auto') {
    const form = await readPost(req, res, token);
    if (!form) return true;
    if (String(form.get('now') || '') === '1') {
      const snap = runAutoBackup();
      sendHtml(res, renderBackupPage({ csrf: token, notice: `已生成自动快照：${path.basename(snap.path)}` }));
      return true;
    }
    const cfg = saveAutoBackupConfig({
      enabled: String(form.get('enabled') || '') === '1',
      intervalHours: Number(form.get('intervalHours') || 24),
      keep: Number(form.get('keep') || 7),
    });
    sendHtml(res, renderBackupPage({
      csrf: token,
      notice: cfg.enabled ? `已开启定时自动快照（每 ${cfg.intervalHours} 小时，保留最近 ${cfg.keep} 份）` : '已关闭定时自动快照',
    }));
    return true;
  }

  return false;
}

function getAutoBackupConfig() {
  try {
    const row = require('./db').one(`SELECT value FROM settings WHERE key='auto_backup_config'`);
    const cfg = row && row.value ? JSON.parse(row.value) : {};
    return {
      enabled: !!cfg.enabled,
      intervalHours: Math.max(1, Math.min(168, Number(cfg.intervalHours) || 24)),
      keep: Math.max(1, Math.min(30, Number(cfg.keep) || 7)),
      lastRunAt: Number(cfg.lastRunAt || 0),
    };
  } catch {
    return { enabled: false, intervalHours: 24, keep: 7, lastRunAt: 0 };
  }
}

function saveAutoBackupConfig(next = {}) {
  const prev = getAutoBackupConfig();
  const saved = {
    enabled: next.enabled == null ? prev.enabled : !!next.enabled,
    intervalHours: Math.max(1, Math.min(168, Number(next.intervalHours || prev.intervalHours) || 24)),
    keep: Math.max(1, Math.min(30, Number(next.keep || prev.keep) || 7)),
    lastRunAt: next.lastRunAt != null ? Number(next.lastRunAt) : prev.lastRunAt,
  };
  require('./db').run(`INSERT INTO settings(key, value) VALUES('auto_backup_config', ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(saved));
  return saved;
}

function runAutoBackup({ keep } = {}) {
  const cfg = getAutoBackupConfig();
  const maxKeep = Math.max(1, Math.min(30, Number(keep || cfg.keep) || 7));
  const dir = path.join(DATA_DIR, 'exports');
  fs.mkdirSync(dir, { recursive: true });
  const destPath = path.join(dir, `auto_backup_${timeStamp()}.zip`);
  const result = require('./handlers-misc').exportAllData({ destPath });
  const old = fs.readdirSync(dir)
    .filter((name) => /^auto_backup_.*\.zip$/i.test(name))
    .sort()
    .reverse();
  for (const drop of old.slice(maxKeep)) {
    try { fs.rmSync(path.join(dir, drop), { force: true }); } catch { /* 清理旧快照失败不影响新备份 */ }
  }
  saveAutoBackupConfig({ lastRunAt: Date.now() });
  return result;
}

function startAutoBackupScheduler() {
  const timer = setInterval(() => {
    try {
      const cfg = getAutoBackupConfig();
      if (!cfg.enabled) return;
      if (Date.now() - cfg.lastRunAt >= cfg.intervalHours * 3600_000) runAutoBackup({ keep: cfg.keep });
    } catch { /* 后台定时任务异常不拖垮主服务 */ }
  }, 15 * 60_000);
  if (timer.unref) timer.unref();
  return timer;
}

function renderAutoBackupCard(csrf) {
  const cfg = getAutoBackupConfig();
  const last = cfg.lastRunAt ? `上次自动快照：${fmtTime(cfg.lastRunAt)}` : '尚未执行过自动快照';
  return `<div class="card">
 <h2>定时自动快照</h2>
 <p class="hint" style="margin:0 0 8px">${escapeHtml(last)}（存放在 data/exports/auto_backup_*.zip）</p>
 <form method="post" action="/backup/auto" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <label style="display:flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" name="enabled" value="1"${cfg.enabled ? ' checked' : ''}> 开启定时快照</label>
  <label style="font-size:12.5px">间隔(小时) <input type="number" name="intervalHours" min="1" max="168" value="${cfg.intervalHours}" style="width:64px;padding:4px 6px"></label>
  <label style="font-size:12.5px">保留份数 <input type="number" name="keep" min="1" max="30" value="${cfg.keep}" style="width:56px;padding:4px 6px"></label>
  <button class="btn" type="submit">保存策略</button>
  <button class="btn" type="submit" name="now" value="1">立即快照一次</button>
 </form>
</div>`;
}

module.exports = {
  inspectBackup, stageRestore, armRestore, cancelPendingRestore, readRestoreState,
  applyArmedRestore, renderBackupPage, renderRestoreConfirm, handleBackup, MAX_BACKUP_BYTES,
  getAutoBackupConfig, saveAutoBackupConfig, runAutoBackup, startAutoBackupScheduler,
};

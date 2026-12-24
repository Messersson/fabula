// 核心业务命令：设置 / 书 / 会话 / 消息 / 文件树 / 版本 / 回收站 / 字数统计。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dbmod = require('./db');
const { q, one, run, transaction, DATA_DIR } = dbmod;
const { atomicWriteFileSync, assertInside, isInside, safeFileName } = require('./fs-safe');
const { readJson, readJsonArray, readJsonObject } = require('./json-safe');
// 稿件存储已下沉到 L1（manuscript-store），这里改为转发。
// 保留原导出名是为了让 registry 与前端命令零改动；实现只有一份，在 manuscript-store。
const store = require('./manuscript-store');

const BOOKS_DIR = path.join(DATA_DIR, 'books');
const VERSIONS_DIR = path.join(DATA_DIR, 'versions');
const TRASH_DIR = path.join(DATA_DIR, 'trash');
const MAX_VERSION_SNAPSHOTS = 50;

// 分组定义（与前端 Jv 树一致）
const GROUPS = [
  { key: 'settings', label: '设定资料', groupDir: '设定', icon: 'green' },
  { key: 'outline', label: '章节细纲', groupDir: '细纲', icon: 'amber' },
  { key: 'chapters', label: '小说正文', groupDir: '正文', icon: 'gray' },
  { key: 'reference', label: '参考拆解', groupDir: '参考', icon: 'muted' },
];

function ensureBookDir(bookId) {
  const base = path.join(BOOKS_DIR, safeName(bookId));
  for (const g of GROUPS) fs.mkdirSync(path.join(base, g.groupDir), { recursive: true });
  fs.mkdirSync(TRASH_DIR, { recursive: true });
  return base;
}
function safeName(n) {
  return safeFileName(n, 'untitled');
}
function bookBase(bookId, group, name) {
  const g = GROUPS.find((x) => x.groupDir === group || x.key === group) || GROUPS.find((x) => x.groupDir === group);
  const gd = g ? g.groupDir : '设定';
  return assertInside(BOOKS_DIR, path.join(BOOKS_DIR, safeName(bookId), gd, safeName(name)), '书稿路径');
}

function now() { return Date.now(); }
function uid() { return crypto.randomUUID(); }
function localDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function rowBook(r) {
  if (!r) return null;
  return {
    id: r.id, title: r.title, genre: r.genre || '', pov: r.pov || '', status: r.status || '',
    coverChar: r.cover_char || '', wordCount: r.word_count || 0, chapterCount: r.chapter_count || 0,
    createdAt: r.created_at || 0, updatedAt: r.updated_at || 0,
  };
}

// ---------- 设置 ----------
// 实现已下沉到 book-settings（L1）：小说生成每步都要读章数/字数/文风，
// 若只能经处理器层拿，从 handlers-misc 拆出的模块就会反向依赖本层。
const {
  normalizeChannelsJson, getSettings, getSetting, setSetting, positiveInt,
  getBookPlanSettings, setBookPlanSettings,
  getBookMeta, setBookMeta, getBookStyle,
} = require('./book-settings');

// ---------- 书 ----------
function listBooks() {
  return q(`SELECT * FROM books WHERE deleted_at IS NULL ORDER BY updated_at DESC`).map(rowBook);
}
function createBook({ title, genre = '', pov = '', status = '连载中', coverChar = '' }) {
  const id = uid();
  const t = now();
  run(`INSERT INTO books(id,title,genre,pov,status,cover_char,word_count,chapter_count,created_at,updated_at)
       VALUES(?,?,?,?,?,?,0,0,?,?)`, id, title, genre, pov, status, coverChar, t, t);
  ensureBookDir(id);
  run(`INSERT INTO book_meta(book_id,style_json,humanize,primary_skill,support_skills_json)
       VALUES(?,?,0,NULL,'[]')`, id, 'null');
  return rowBook(one(`SELECT * FROM books WHERE id=?`, id));
}
function updateBookMeta({ bookId, ...fields }) {
  const allowed = { title: 'title', genre: 'genre', pov: 'pov', status: 'status', cover_char: 'cover_char' };
  const sets = []; const args = [];
  for (const [k, col] of Object.entries(allowed)) {
    // 列名直接进 SET 子句：不能带 SET 前缀，否则多列会拼成
    // “SET a=?, SET b=?” → SQLite 报 near "SET": syntax error。
    if (fields[k] !== undefined) { sets.push(`${col}=?`); args.push(fields[k]); }
  }
  if (sets.length) {
    const sql = `UPDATE books SET ${sets.join(', ')}, updated_at=? WHERE id=?`;
    run(sql, ...args, now(), bookId);
  } else {
    run(`UPDATE books SET updated_at=? WHERE id=?`, now(), bookId);
  }
  return rowBook(one(`SELECT * FROM books WHERE id=?`, bookId));
}
function deleteBook({ bookId }) {
  run(`UPDATE books SET deleted_at=?, deleted_reason='user' WHERE id=?`, now(), bookId);
  return { ok: true };
}
function listTrash() {
  return q(`SELECT * FROM books WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`).map(rowBook);
}
function restoreTrash({ id }) {
  run(`UPDATE books SET deleted_at=NULL, deleted_reason=NULL WHERE id=?`, id);
  return { ok: true };
}
// 彻底删除一本**已在回收站里**的书。
//
// 只删 deleted_at 有值的行：这个函数会连带清掉 20 多张表和整个书籍目录，
// 一旦被误传一个在用的 bookId，作者的正文就没了。把判断放在这里而不是调用方，
// 是因为调用方（页面 / IPC / 脚本）会越来越多，总有一处会忘记先检查。
function purgeBook(bookId) {
  const id = String(bookId || '');
  if (!id) throw new Error('缺少 bookId');
  const row = one(`SELECT id FROM books WHERE id=? AND deleted_at IS NOT NULL`, id);
  if (!row) throw new Error('这本书不在回收站里，不能彻底删除');

  store.invalidateWordCache(id);
  fs.rmSync(path.join(store.BOOKS_DIR, store.safeName(id)), { recursive: true, force: true });
  fs.rmSync(path.join(store.VERSIONS_DIR, store.safeName(id)), { recursive: true, force: true });
  // 按真实表结构清理，而不是手写几张表的清单。
  // 原来只删 sessions/messages/book_meta/books，其余 18 张带 book_id 的表
  // （章节计划、摘要、设定规则、生成记录、正文向量……）全部留成孤儿数据，
  // 越积越多且再也删不掉——「彻底删除」名不副实。
  for (const table of tablesWithBookId()) {
    run(`DELETE FROM ${table} WHERE book_id=?`, id);
  }
  // messages 挂在 session 上，没有 book_id，要在 sessions 删之前先清
  run(`DELETE FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE book_id=?)`, id);
  run(`DELETE FROM sessions WHERE book_id=?`, id);
  run(`DELETE FROM books WHERE id=?`, id);
  // 评审数据按 (workbench, work_id) 关联，没有 book_id 列，要单独清
  try { require('./review-store').deleteWorkData({ workbench: 'novel', workId: id }); } catch (error) {
    // 评审表不存在时（老库）忽略
  }
  try { require('./vector-store').removeBook(id); } catch (error) {
    // 向量库清理失败不阻断删除：数据库记录已删，残留向量下次重建时会被覆盖
  }
  return { ok: true };
}

function clearTrash() {
  const rows = q(`SELECT id FROM books WHERE deleted_at IS NOT NULL`);
  for (const r of rows) purgeBook(r.id);
  return { ok: true, removed: rows.length };
}

// 缓存：所有带 book_id 的表名（启动后第一次调用时扫描一遍，之后复用）
let bookIdTables = null;
function tablesWithBookId() {
  if (bookIdTables) return bookIdTables;
  const tables = q(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`);
  const found = [];
  for (const row of tables) {
    const name = String(row.name);
    // 跳过由上面单独处理、或以其它方式关联的表
    if (name === 'books' || name === 'sessions' || name === 'messages') continue;
    const cols = q(`PRAGMA table_info(${name})`);
    if (cols.some((c) => c.name === 'book_id')) found.push(name);
  }
  bookIdTables = found;
  return found;
}

// ---------- 书本级 meta ----------
function setBookStyle({ bookId, style, key }) {
  const value = style !== undefined ? style : key;
  setBookMeta(bookId, { styleJson: value ?? null });
  return { ok: true, style: getBookStyle({ bookId }) };
}
function setBookCover({ bookId, char }) { setBookMeta(bookId, { styleJson: undefined }); run(`UPDATE books SET cover_char=? WHERE id=?`, char, bookId); return { ok: true }; }
function setBookHumanize({ bookId, value }) { setBookMeta(bookId, { humanize: value }); return { ok: true }; }
function setBookPrimarySkill({ bookId, taskKind, skillId }) {
  if (taskKind) setSetting(`book_primary_skill__${bookId}__${taskKind}`, skillId || '');
  setBookMeta(bookId, { primarySkill: skillId || null });
  return { ok: true };
}
function setBookSupportSkills({ bookId, taskKind, skillIds }) {
  const ids = Array.isArray(skillIds) ? skillIds : [];
  if (taskKind) setSetting(`book_support_skills__${bookId}__${taskKind}`, JSON.stringify(ids));
  setBookMeta(bookId, { supportSkills: ids });
  return { ok: true };
}
function saveLead({ bookId, text }) { setBookMeta(bookId, { leadText: text }); return { ok: true }; }
function getLead(bookId) { return getBookMeta(bookId).leadText; }

// ---------- 会话 / 消息 ----------
function listSessions({ bookId }) {
  return q(`SELECT * FROM sessions WHERE book_id=? ORDER BY updated_at DESC`, bookId).map((r) => ({
    id: r.id, bookId: r.book_id, title: r.title || '', preview: r.preview || '',
    msgCount: r.msg_count || 0, updatedAt: r.updated_at || 0,
  }));
}
function createSession({ bookId, title = '新会话' }) {
  const id = uid(); const t = now();
  run(`INSERT INTO sessions(id,book_id,title,preview,msg_count,updated_at) VALUES(?,?,?,NULL,0,?)`, id, bookId, title, t);
  return { id, bookId, title, preview: '', msgCount: 0, updatedAt: t };
}
function renameSession({ sessionId, title }) {
  run(`UPDATE sessions SET title=?, updated_at=? WHERE id=?`, title, now(), sessionId);
  return { ok: true };
}
function deleteSession({ sessionId }) {
  run(`DELETE FROM messages WHERE session_id=?`, sessionId);
  run(`DELETE FROM sessions WHERE id=?`, sessionId);
  return { ok: true };
}
function normalizeContext(context) {
  // 前端消息渲染假设：context 为对象（非数组），且带 skills/files 等字段
  if (context == null) return {};
  if (Array.isArray(context)) return { skills: [], files: context, webSearch: false };
  const c = { ...context };
  if (!Array.isArray(c.skills)) c.skills = [];
  if (!Array.isArray(c.files)) c.files = [];
  return c;
}
function normalizeResult(result) {
  // 前端消息卡渲染假设：result.ask 必带 options；sections/assetProposals/saveDocs/chapters/arcPlan 等数组字段兜底
  if (result == null || typeof result !== 'object') return result;
  const r = { ...result };
  // 官方前端消息卡约定：result = { ask: { question, options } }（两层结构）
  if (typeof r.ask === 'string' && Array.isArray(r.options)) {
    r.ask = { question: r.ask, options: r.options };
    delete r.options;
  }
  if (r.ask && typeof r.ask === 'object' && !Array.isArray(r.ask.options)) r.ask.options = [];
  for (const k of ['sections', 'assetProposals', 'saveDocs', 'chapters', 'files', 'skills', 'arcPlan', 'library']) {
    if (r[k] != null && !Array.isArray(r[k])) r[k] = [r[k]];
  }
  return r;
}
function msgRow(r) {
  // 对话消息的这三列是历史累积的 JSON，一行坏掉不该让整个会话打不开。
  const context = normalizeContext(readJson(r.context_json, null));
  const steps = readJson(r.steps_json, null);
  const result = normalizeResult(readJson(r.result_json, null));
  return {
    id: r.id, sessionId: r.session_id, role: r.role, content: r.content || '',
    context, steps, result,
    contextJson: r.context_json || '', stepsJson: r.steps_json || '', resultJson: r.result_json || '',
    createdAt: r.created_at || 0, interrupted: !!r.interrupted,
  };
}
function listMessages({ sessionId }) {
  return q(`SELECT * FROM messages WHERE session_id=? ORDER BY created_at ASC`, sessionId).map(msgRow);
}
function saveMessage(row) {
  const id = row.id || uid();
  if (!row.id) {
    run(`INSERT INTO messages(id,session_id,role,content,context_json,steps_json,result_json,created_at,interrupted)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      id, row.session_id, row.role || 'user', row.content || '',
      row.context_json || null, row.steps_json || null, row.result_json || null,
      row.created_at || now(), row.interrupted ? 1 : 0);
  } else {
    run(`UPDATE messages SET content=?, context_json=?, steps_json=?, result_json=?, interrupted=? WHERE id=?`,
      row.content || '', row.context_json || null, row.steps_json || null, row.result_json || null,
      row.interrupted ? 1 : 0, id);
  }
  const s = one(`UPDATE sessions SET msg_count=(SELECT COUNT(*) FROM messages WHERE session_id=?), preview=?, updated_at=? WHERE id=? RETURNING id`,
    row.session_id, String(row.content || '').slice(0, 80), now(), row.session_id);
  return id;
}
function rollbackLastUserTurn({ sessionId }) {
  if (!sessionId) throw new Error('缺少 sessionId');
  const all = q(`SELECT * FROM messages WHERE session_id=? ORDER BY created_at ASC`, sessionId);
  if (!all.length) return { ok: true, removed: 0, messages: [] };
  const toDelete = [];
  const last = all[all.length - 1];
  if (last.role === 'user') {
    toDelete.push(last.id);
  } else if (last.role === 'assistant' && (!String(last.content || '').trim() || String(last.content || '').trim().startsWith('⚠️'))) {
    toDelete.push(last.id);
    const prev = all[all.length - 2];
    if (prev && prev.role === 'user') toDelete.push(prev.id);
  }
  if (toDelete.length) {
    for (const mid of toDelete) run(`DELETE FROM messages WHERE id=? AND session_id=?`, mid, sessionId);
    const remain = q(`SELECT * FROM messages WHERE session_id=? ORDER BY created_at ASC`, sessionId);
    const tail = remain[remain.length - 1];
    run(`UPDATE sessions SET msg_count=?, preview=?, updated_at=? WHERE id=?`,
      remain.length, tail ? String(tail.content || '').slice(0, 80) : '', now(), sessionId);
    return { ok: true, removed: toDelete.length, messages: remain.map(msgRow) };
  }
  return { ok: true, removed: 0, messages: all.map(msgRow) };
}
// 会话消息搜索：前端全局搜索（Ctrl+K）按 bookId 调用，拼出来的每条结果要能直接渲染：
// sessionTitle（所属会话名）、preview（命中片段）、messageId（React key）。
// 之前这里既不过滤 bookId（会跨书命中），也不返回这三个字段，前端只能显示「未命名会话」。
function searchMessages({ sessionId, bookId, query }) {
  const like = `%${query || ''}%`;
  const rows = sessionId
    ? q(`SELECT m.*, s.title AS session_title FROM messages m JOIN sessions s ON s.id=m.session_id
         WHERE m.session_id=? AND m.content LIKE ? ORDER BY m.created_at ASC`, sessionId, like)
    : bookId
      ? q(`SELECT m.*, s.title AS session_title FROM messages m JOIN sessions s ON s.id=m.session_id
           WHERE s.book_id=? AND m.content LIKE ? ORDER BY m.created_at DESC LIMIT 200`, bookId, like)
      : q(`SELECT m.*, s.title AS session_title FROM messages m JOIN sessions s ON s.id=m.session_id
           WHERE m.content LIKE ? ORDER BY m.created_at DESC LIMIT 200`, like);
  return rows.map((r) => {
    const base = msgRow(r);
    const preview = String(r.content || '').replace(/\s+/g, ' ').slice(0, 60);
    return {
      ...base,
      messageId: r.id,
      sessionTitle: r.session_title || '',
      preview,
    };
  });
}

// 全书搜索：前端 Ctrl+K 同时搜「资料库文件」与「会话消息」。
// 文件搜索扫描 设定/细纲/正文/参考 四个分组的文本文件，命中行返回
// { group, name, line, preview }——前端点结果会 openFile(group, name) 并跳到该行。
// 之前这个命令查的是 messages 表，既搜不到正文，返回结构也对不上，点「内容命中」会直接 TypeError。
function searchBook({ bookId, query }) {
  const kw = String(query || '').trim();
  if (!bookId || !kw) return [];
  const lower = kw.toLowerCase();
  let tree = [];
  try { tree = store.scanTree({ bookId }) || []; } catch (error) { tree = []; }
  const hits = [];
  const MAX_HITS = 200;
  for (const group of tree) {
    for (const file of group.files || []) {
      if (!/\.(md|txt|markdown)$/i.test(file.name)) continue;
      const content = store.readFileFrom({ bookId, group: group.groupDir || group.dir, name: file.name });
      if (content == null) continue;
      const lines = String(content).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.toLowerCase().includes(lower)) continue;
        const idx = line.toLowerCase().indexOf(lower);
        const start = Math.max(0, idx - 30);
        const preview = `${start > 0 ? '…' : ''}${line.slice(start, start + 80).trim()}`;
        hits.push({ group: group.groupDir || group.dir, name: file.name, line: i + 1, preview });
        if (hits.length >= MAX_HITS) return hits;
      }
    }
  }
  return hits;
}
function createSceneMessage({ sessionId, docName, scenePlanJson }) {
  const id = uid(); const t = now();
  const parsed = typeof scenePlanJson === 'string' ? readJson(scenePlanJson, null) : scenePlanJson;
  const plan = parsed || null;
  run(`INSERT INTO messages(id,session_id,role,content,context_json,steps_json,result_json,created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
    id, sessionId, 'scene', plan ? (plan.title || docName || '场景') : String(docName || ''), '',
    JSON.stringify({ docName, plan }), null, t);
  run(`UPDATE sessions SET updated_at=? WHERE id=?`, t, sessionId);
  return msgRow(one(`SELECT * FROM messages WHERE id=?`, id));
}
function refreshEmptySceneMessages({ sessionId }) {
  return q(`SELECT * FROM messages WHERE session_id=? AND role='scene' ORDER BY created_at ASC`, sessionId).map(msgRow);
}
function updateScenePlan({ messageId, plan }) {
  const msg = one(`SELECT * FROM messages WHERE id=?`, messageId);
  if (!msg) throw new Error('场景消息不存在');
  // 旧 context 坏掉时按空对象继续：这一个场景的 plan 写不进去，
  // 不能让「改场景」整个失败。
  const context = readJsonObject(msg.context_json, {});
  context.plan = plan || null;
  const content = plan && plan.title ? String(plan.title) : (msg.content || '场景');
  // messages 表没有 updated_at 列（只有 created_at）；这里写 updated_at 会直接报
  // “no such column: updated_at”，导致改场景方案失败。
  run(`UPDATE messages SET content=?, context_json=?, result_json=? WHERE id=?`,
    content, JSON.stringify(context), plan ? JSON.stringify({ scenePlan: plan }) : null, messageId);
  return msgRow(one(`SELECT * FROM messages WHERE id=?`, messageId));
}
function updateArcPlan({ messageId, chaptersJson }) {
  run(`UPDATE messages SET result_json=? WHERE id=?`, JSON.stringify({ arcPlan: chaptersJson }), messageId);
  return { ok: true };
}

// ---------- 文件树 / 版本 ----------
function scanTree({ bookId }) { return store.scanTree({ bookId }); }

function setFileAiFlag({ bookId, group, name, flag, value }) {
  if (!bookId || !group || !name) throw new Error('缺少文件标识');
  if (!['aiOff', 'locked'].includes(flag)) throw new Error('未知文件标记');
  const key = `file_flags__${bookId}`;
  let flags = {};
  try {
    const row = one(`SELECT value FROM settings WHERE key=?`, key);
    flags = row && row.value ? JSON.parse(row.value) : {};
  } catch (e) { flags = {}; }
  const fileKey = `${group}/${name}`;
  flags[fileKey] = { ...(flags[fileKey] || {}), [flag]: !!value };
  setSetting(key, JSON.stringify(flags));
  return { ok: true, flags: flags[fileKey] };
}
function readFileFrom({ bookId, group, name }) { return store.readFileFrom({ bookId, group, name }); }
function fileStatFrom({ bookId, group, name }) { return store.fileStatFrom({ bookId, group, name }); }
function writeFileTo({ bookId, group, name, content }) { return store.writeFileTo({ bookId, group, name, content }); }

// Append-only materialization avoids rewriting a multi-megabyte summary file
// after every chapter. Knowledge indexing is refreshed separately at checkpoints.
function appendFileTo({ bookId, group, name, content }) { return store.appendFileTo({ bookId, group, name, content }); }
function truncateFileTo({ bookId, group, name, size }) { return store.truncateFileTo({ bookId, group, name, size }); }
function createFolder({ bookId, name }) {
  const dir = assertInside(BOOKS_DIR, path.join(BOOKS_DIR, safeName(bookId), safeName(name)), '文件夹路径');
  fs.mkdirSync(dir, { recursive: true });
  return { ok: true };
}
function createFile({ bookId, group, name }) {
  const fp = bookBase(bookId, group, name);
  if (!fs.existsSync(fp)) atomicWriteFileSync(fp, '', { encoding: 'utf-8' });
  if (group === '正文' || group === 'chapters') refreshWords(bookId);
  return { ok: true };
}
function renameFile({ bookId, group, name, newName }) {
  const old = bookBase(bookId, group, name);
  const neu = bookBase(bookId, group, newName);
  if (old !== neu && fs.existsSync(neu)) throw new Error('目标文件已存在');
  let warning = '';
  if (fs.existsSync(old)) {
    const content = fs.readFileSync(old, 'utf-8');
    fs.renameSync(old, neu);
    try {
      const kb = require('./vector-store');
      kb.removeFile({ bookId, group, name });
      kb.indexFile({ bookId, group, name: newName, content, mtime: Math.floor(fs.statSync(neu).mtimeMs) });
    } catch (error) {
      warning = `文件已重命名，但长期记忆索引更新失败：${error.message}`;
    }
  }
  if (group === '正文' || group === 'chapters') refreshWords(bookId);
  return { ok: true, indexed: !warning, ...(warning ? { warning } : {}) };
}
function deleteFile({ bookId, group, name }) {
  const fp = bookBase(bookId, group, name);
  let warning = '';
  if (fs.existsSync(fp)) {
    // 移入文件级回收站（内容留存可恢复），不直接删除
    const content = fs.readFileSync(fp, 'utf-8');
    const meta = { id: crypto.randomUUID(), kind: 'file', bookId, group, name, deletedAt: now(), content };
    const out = path.join(TRASH_DIR, safeName(bookId), meta.id + '.json');
    atomicWriteFileSync(out, JSON.stringify(meta), { encoding: 'utf-8' });
    fs.unlinkSync(fp);
    try { require('./vector-store').removeFile({ bookId, group, name }); } catch (error) {
      warning = `文件已移入回收站，但长期记忆索引清理失败：${error.message}`;
    }
    if (group === '正文' || group === 'chapters') {
      const current = store.cachedWordTotal(bookId);
      const baseline = current == null ? store.bookChars(bookId) + content.length : current;
      store.setCachedWordTotal(bookId, Math.max(0, baseline - content.length));
    }
  }
  if (group === '正文' || group === 'chapters') refreshWords(bookId);
  return { ok: true, indexed: !warning, ...(warning ? { warning } : {}) };
}

// ---------- 文件级回收站（书内文件/文件夹；与书本回收站并存，用 bookId 分流） ----------
function listFileTrash({ bookId }) {
  const dir = path.join(TRASH_DIR, safeName(bookId || ''));
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    // 回收站是逐个 JSON 文件存的，个别文件损坏只跳过这一个，
    // 不能让整个回收站列表打不开——否则用户连能恢复的文件都看不到。
    const j = readJson(fs.readFileSync(path.join(dir, f), 'utf-8'), null);
    if (j && typeof j === 'object' && j.bookId === bookId) {
      items.push({ id: j.id, kind: j.kind || 'file', group: j.group || '', name: j.name, deletedAt: j.deletedAt || 0 });
    }
  }
  return items.sort((a, b) => b.deletedAt - a.deletedAt);
}
function restoreFileTrash({ bookId, id }) {
  const out = path.join(TRASH_DIR, safeName(bookId), safeName(id) + '.json');
  if (!fs.existsSync(out)) return { ok: false };
  const j = readJson(fs.readFileSync(out, 'utf-8'), null);
  if (!j || typeof j !== 'object') return { ok: false };
  if (j.bookId !== bookId || !j.name) return { ok: false };
  writeFileTo({ bookId, group: j.group, name: j.name, content: String(j.content ?? '') });
  fs.unlinkSync(out);
  return { ok: true };
}
function clearFileTrash({ bookId }) {
  const dir = path.join(TRASH_DIR, safeName(bookId || ''));
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true };
}
function saveVersion(bookId, group, name, content) {
  if (content == null) return 0;
  const dir = path.join(VERSIONS_DIR, safeName(bookId), safeName(group), safeName(name));
  fs.mkdirSync(dir, { recursive: true });
  let ts = now();
  while (fs.existsSync(path.join(dir, ts + '.json'))) ts++;
  atomicWriteFileSync(path.join(dir, ts + '.json'), JSON.stringify({ ts, content, note: '' }), { encoding: 'utf-8' });
  const snapshots = fs.readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => ({ file, ts: Number(file.slice(0, -5)) || 0 }))
    .sort((a, b) => b.ts - a.ts);
  for (const stale of snapshots.slice(MAX_VERSION_SNAPSHOTS)) {
    // 超出保留份数的旧快照删不掉不影响本次保存：这次写入已经落盘，
    // 最坏情况只是多留几个文件，下次保存还会再试。
    try { fs.rmSync(path.join(dir, stale.file), { force: true }); } catch { /* 可忽略：旧快照清理失败，本次保存仍成功 */ }
  }
  return ts;
}
function listVersions({ bookId, group, name }) {
  const dir = path.join(VERSIONS_DIR, safeName(bookId), safeName(group), safeName(name));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map((f) => {
    try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')); return { ts: j.ts, size: j.content ? j.content.length : 0 }; }
    catch (e) { return { ts: Number(f.split('.')[0]) || 0, size: 0 }; }
  }).sort((a, b) => b.ts - a.ts);
}
function restoreVersion({ bookId, group, name, ts }) {
  const version = Number(ts);
  if (!Number.isSafeInteger(version) || version <= 0) return { ok: false };
  const fp = path.join(VERSIONS_DIR, safeName(bookId), safeName(group), safeName(name), String(version) + '.json');
  if (fs.existsSync(fp)) {
    const j = readJson(fs.readFileSync(fp, 'utf-8'), null);
    if (!j || typeof j !== 'object') return { ok: false };
    writeFileTo({ bookId, group, name, content: j.content });
    return { ok: true };
  }
  return { ok: false };
}
function zhChapterNum(s) {
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100, 千: 1000 };
  let r = 0, cur = 0;
  for (const ch of String(s)) {
    const v = map[ch];
    if (v == null) return NaN;
    if (v >= 10) { r += (cur || 1) * v; cur = 0; }
    else cur = v;
  }
  return r + cur;
}
function chapterNumFromText(text) {
  const m = String(text || '').match(/第\s*([0-9一二三四五六七八九十百千零两]+)\s*章/);
  if (!m) return 0;
  const n = zhChapterNum(m[1]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function nextBodyChapterNumber(bookId) {
  const base = path.join(BOOKS_DIR, safeName(bookId), '正文');
  if (!fs.existsSync(base)) return 1;
  let max = 0, unnumbered = 0;
  for (const f of fs.readdirSync(base)) {
    const n = chapterNumFromText(f);
    if (n) max = Math.max(max, n);
    else if (/\.(md|txt)$/i.test(f) && !/^全文\.(md|txt)$/i.test(f)) unnumbered += 1;
  }
  return max > 0 ? max + 1 : unnumbered + 1;
}
function titleFromBody(content, n) {
  const heading = String(content || '').split(/\r?\n/).map((line) => line.trim()).find((line) => /^#{1,3}\s+/.test(line));
  if (heading && chapterNumFromText(heading) === n) return heading.replace(/^#{1,3}\s+/, '').trim();
  return `第${n}章`;
}
function chapterNumFromMessageContext(msg) {
  if (!msg) return 0;
  // 这里只是「猜这是第几章」，context 坏掉时猜不出（返回 0）比抛错合理。
  const c = readJsonObject(msg.context_json, {});
  for (const f of c.files || []) {
    const name = typeof f === 'string' ? f : f && f.name;
    const n = chapterNumFromText(name);
    if (n) return n;
  }
  return 0;
}
function saveDoc({ bookId, messageId, draft, replace, group: rawGroup, name, content: rawContent }) {
  // 直写模式（前端注入的「存入小说正文」按钮传 {bookId, group, name, content}）：
  // 没有 messageId，按 group/name 直接落盘。以前只认 messageId/draft，
  // 这种调用会写出一个空文件（正文目录看着有文件、点开没内容）。
  if (!messageId && name && rawContent != null) {
    const g = GROUPS.find((x) => x.groupDir === rawGroup || x.key === rawGroup || x.label === rawGroup)
      || GROUPS.find((x) => x.groupDir === '正文');
    let docName = safeName(String(name).trim());
    if (!/\.(md|txt)$/i.test(docName)) docName += '.md';
    writeFileTo({ bookId, group: g.groupDir, name: docName, content: String(rawContent) });
    return { ok: true, group: g.groupDir, name: docName };
  }
  const msg = one(`SELECT * FROM messages WHERE id=?`, messageId);
  let docName = '', group = '正文', content = replace != null ? String(replace) : String(draft || '');
  if (msg) {
    const c = readJsonObject(msg.context_json, {});
    docName = c.docName || (msg.content || '');
  }
  if (docName.endsWith('.md') || docName.includes('|')) {
    if (docName.includes('|')) { const [g, n] = docName.split('|'); group = g; docName = n; }
  }
  if (!docName) docName = '正文_' + msgIdShort(messageId) + '.md';
  if ((group === '正文' || group === 'chapters') && !chapterNumFromText(docName)) {
    const n = chapterNumFromText(content) || chapterNumFromMessageContext(msg) || nextBodyChapterNumber(bookId);
    docName = `${titleFromBody(content, n)}.md`;
  }
  docName = safeName(docName);
  if (!/\.(md|txt)$/.test(docName)) docName += '.md';
  if (msg) {
    run(`UPDATE messages SET content=? WHERE id=?`, docName, messageId);
  }
  writeFileTo({ bookId, group, name: docName, content });
  return { ok: true, group, name: docName };
}
function msgIdShort(id) { return String(id || 'x').slice(0, 8); }

// ---------- 字数统计 ----------
// 字数统计已下沉到 manuscript-store。
// 这里必须转发而不是保留第二份实现：两套 bodyWordTotals 缓存互不同步，
// 会造成「写完正文但字数没变」这类难查的错乱。
function bookChars(bookId, opts) { return store.bookChars(bookId, opts); }
function chapterCount(bookId) {
  // 章节数 = 正文目录下「第X章」文件数（兼容中文数字/阿拉伯数字/纯 md 文件）
  const base = path.join(BOOKS_DIR, safeName(bookId), '正文');
  if (!fs.existsSync(base)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(base)) {
    if (/第[0-9一二三四五六七八九十百千零两]+章/.test(f)) n++;
    else if (/\.(md|txt)$/i.test(f)) n++;
  }
  return n;
}
function updateBookStatsAfterWrite(bookId, beforeTotal, afterTotal) {
  const date = localDateKey();
  const chCount = chapterCount(bookId);
  const latest = Math.max(0, Number(afterTotal) || 0);
  const before = Math.max(0, Number(beforeTotal) || 0);
  transaction(() => {
    const row = one(`SELECT date FROM word_stats WHERE date=? AND book_id=?`, date, bookId);
    if (!row) {
      run(`INSERT INTO word_stats(date,book_id,start_words,latest_words) VALUES(?,?,?,?)`, date, bookId, before, latest);
    } else {
      run(`UPDATE word_stats SET latest_words=? WHERE date=? AND book_id=?`, latest, date, bookId);
    }
    run(`UPDATE books SET word_count=?, chapter_count=?, updated_at=? WHERE id=?`, latest, chCount, now(), bookId);
  });
}
function refreshWords(bookId, { fresh = false } = {}) {
  if (!bookId) return;
  const d = localDateKey();
  const recorded = Number((one(`SELECT word_count FROM books WHERE id=?`, bookId) || {}).word_count || 0);
  const cached = store.cachedWordTotal(bookId);
  const before = cached != null ? cached : (fresh ? recorded : bookChars(bookId));
  const chars = bookChars(bookId, { fresh });
  const chCount = chapterCount(bookId);
  const r = one(`SELECT * FROM word_stats WHERE date=? AND book_id=?`, d, bookId);
  if (!r) run(`INSERT INTO word_stats(date,book_id,start_words,latest_words) VALUES(?,?,?,?)`, d, bookId, before, chars);
  else run(`UPDATE word_stats SET latest_words=? WHERE date=? AND book_id=?`, chars, d, bookId);
  run(`UPDATE books SET word_count=?, chapter_count=?, updated_at=? WHERE id=?`, chars, chCount, now(), bookId);
}
function getWritingStats({ bookId } = {}) {
  const dailyRows = bookId
    ? q(`SELECT * FROM word_stats WHERE book_id=? ORDER BY date DESC LIMIT 7`, bookId)
    : q(`SELECT date, SUM(start_words) AS start_words, SUM(latest_words) AS latest_words
         FROM word_stats GROUP BY date ORDER BY date DESC LIMIT 7`);
  const daily = dailyRows.map((r) => ({
    date: r.date, startWords: r.start_words, latestWords: r.latest_words,
  }));
  const today = localDateKey();
  const m = daily.find((r) => r.date === today) || null;
  const totalBooks = bookId
    ? Number((one(`SELECT word_count FROM books WHERE id=? AND deleted_at IS NULL`, bookId) || {}).word_count || 0)
    : Number((q(`SELECT COALESCE(SUM(word_count),0) AS s FROM books WHERE deleted_at IS NULL`)[0] || {}).s || 0);
  return {
    totalWords: totalBooks,
    todayWords: m ? Math.max(0, Number(m.latestWords || 0) - Number(m.startWords || 0)) : 0,
    weekWords: daily.reduce((s, r) => s + Math.max(0, r.latestWords - r.startWords), 0),
    daily,
  };
}

// ---------- 导入导出 ----------
function exportTxt({ bookId, mode = 'full' }) {
  const book = one(`SELECT * FROM books WHERE id=?`, bookId);
  const base = path.join(BOOKS_DIR, safeName(bookId), '正文');
  const lines = [book ? `《${book.title}》` : '', ''];
  if (fs.existsSync(base)) {
    const files = fs.readdirSync(base).sort((a, b) => {
      const an = chapterNumFromText(a), bn = chapterNumFromText(b);
      return (an || 999999) - (bn || 999999) || a.localeCompare(b, 'zh-CN');
    });
    for (const f of files) {
      lines.push('\n\n' + f.replace(/\.\w+$/, '') + '\n\n' + fs.readFileSync(path.join(base, f), 'utf-8'));
    }
  }
  return { content: lines.join(''), count: lines.length, chars: lines.join('').length, path: null };
}
function importBook({ title, files, genre = '' }) {
  const b = createBook({ title, genre, status: '连载中' });
  for (const f of (files || [])) {
    if (!f || !f.name) continue;
    const parts = String(f.name).split(/[\\/]+/).filter(Boolean);
    const inferredGroup = parts.find((part) => GROUPS.some((g) => g.groupDir === part));
    const group = f.group || inferredGroup || (f.content != null ? '正文' : '设定');
    const name = parts.at(-1) || '章节.md';
    writeFileTo({ bookId: b.id, group, name, content: f.content != null ? f.content : '' });
  }
  refreshWords(b.id);
  return { bookId: b.id };
}

module.exports = {
  getSettings, setSetting, getBookPlanSettings, setBookPlanSettings, setFileAiFlag,
  listBooks, createBook, updateBookMeta, deleteBook, listTrash, restoreTrash, clearTrash, purgeBook,
  getBookStyle, setBookStyle, setBookCover, setBookHumanize, setBookPrimarySkill, setBookSupportSkills,
  saveLead, getLead, getBookMeta,
  listSessions, createSession, renameSession, deleteSession, listMessages, saveMessage, rollbackLastUserTurn, searchMessages,
  searchBook, createSceneMessage, refreshEmptySceneMessages, updateScenePlan, updateArcPlan,
  scanTree, readFileFrom, fileStatFrom, writeFileTo, appendFileTo, truncateFileTo, createFolder, createFile, renameFile, deleteFile, saveDoc,
  listVersions, restoreVersion, refreshWords, updateBookStatsAfterWrite, getWritingStats, exportTxt, importBook,
  listFileTrash, restoreFileTrash, clearFileTrash,
  GROUPS, BOOKS_DIR, ensureBookDir, safeName,
};

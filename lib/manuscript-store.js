// 稿件存储：书稿的文件树、读写、版本快照、字数统计。
//
// 为什么单独抽出来：
// 这些能力原来长在 handlers-core（IPC 处理器层）里，于是 review-engine 和
// vector-store 必须反向 require 处理器层才能读写书稿，形成循环依赖。
// 依赖方向应该是单向的——存储能力属于最底层，谁都可以用，它不依赖任何人。
//
// 关于索引更新：写文件后要刷新长期记忆索引，但 vector-store 又依赖本模块。
// 所以这里不 require vector-store，改为「钩子注入」：由上层在启动时注册索引回调，
// 本模块只负责在写入/追加后触发它。这样依赖方向保持单向，功能完全不变。
'use strict';
const fs = require('fs');
const path = require('path');
const dbmod = require('./db');
const { q, one, run, transaction, DATA_DIR } = dbmod;
const { atomicWriteFileSync, assertInside, safeFileName } = require('./fs-safe');
const { readJson } = require('./json-safe');

const BOOKS_DIR = path.join(DATA_DIR, 'books');
const VERSIONS_DIR = path.join(DATA_DIR, 'versions');
const MAX_VERSION_SNAPSHOTS = 50;

// 分组定义（与前端 Jv 树一致，顺序和 key 都不能动：前端按 key 取目录）
const GROUPS = [
  { key: 'settings', label: '设定资料', groupDir: '设定', icon: 'green' },
  { key: 'outline', label: '章节细纲', groupDir: '细纲', icon: 'amber' },
  { key: 'chapters', label: '小说正文', groupDir: '正文', icon: 'gray' },
  { key: 'reference', label: '参考拆解', groupDir: '参考', icon: 'muted' },
];

// ---------- 索引钩子（依赖注入，避免反向依赖 vector-store） ----------
let indexHooks = {
  indexFile: null,
  appendIndex: null,
};

// 由上层（registry 启动时）注册：{ indexFile, appendIndex }
function registerIndexHooks(hooks) {
  if (hooks && typeof hooks === 'object') {
    if (typeof hooks.indexFile === 'function') indexHooks.indexFile = hooks.indexFile;
    if (typeof hooks.appendIndex === 'function') indexHooks.appendIndex = hooks.appendIndex;
  }
}

function safeName(n) { return safeFileName(n, 'untitled'); }
function now() { return Date.now(); }
function localDateKey(date = new Date()) {
  const pad = (v) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function ensureBookDir(bookId) {
  const base = path.join(BOOKS_DIR, safeName(bookId));
  for (const g of GROUPS) fs.mkdirSync(path.join(base, g.groupDir), { recursive: true });
  fs.mkdirSync(path.join(DATA_DIR, 'trash'), { recursive: true });
  return base;
}

// group 既可以传 groupDir（'正文'）也可以传 key（'chapters'），两种都要认。
// 原实现就是这么做的，别简化成单一判断，否则老调用方会写错目录。
function bookBase(bookId, group, name) {
  const g = GROUPS.find((x) => x.groupDir === group || x.key === group) || GROUPS.find((x) => x.groupDir === group);
  const gd = g ? g.groupDir : '设定';
  return assertInside(BOOKS_DIR, path.join(BOOKS_DIR, safeName(bookId), gd, safeName(name)), '书稿路径');
}

function rowBook(r) {
  if (!r) return null;
  return {
    id: r.id, title: r.title, genre: r.genre || '', pov: r.pov || '', status: r.status || '',
    coverChar: r.cover_char || '', wordCount: r.word_count || 0, chapterCount: r.chapter_count || 0,
    createdAt: r.created_at || 0, updatedAt: r.updated_at || 0,
  };
}

// ---------- 书籍列表 ----------
function listBooks() {
  return q(`SELECT * FROM books WHERE deleted_at IS NULL ORDER BY updated_at DESC`).map(rowBook);
}

// ---------- 文件树 ----------
function scanTree({ bookId }) {
  ensureBookDir(bookId);
  const base = path.join(BOOKS_DIR, safeName(bookId));
  let flags = {};
  try {
    const row = one(`SELECT value FROM settings WHERE key=?`, `file_flags__${bookId}`);
    flags = row && row.value ? readJson(row.value, {}) : {};
  } catch (error) { flags = {}; }
  return GROUPS.map((g) => {
    const files = [];
    const dir = path.join(base, g.groupDir);
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).filter((x) => !x.startsWith('.'))) {
        const fp = path.join(dir, f);
        if (fs.statSync(fp).isFile()) {
          const st = fs.statSync(fp);
          const fileFlags = flags[`${g.groupDir}/${f}`] || {};
          files.push({
            name: f,
            size: st.size < 1024 ? Math.max(1, Math.round(st.size / 102.4) / 10).toString() + 'k'
              : Math.round(st.size / 1024).toString() + 'k',
            desc: '', draft: false, ts: st.mtimeMs,
            aiOff: !!fileFlags.aiOff, locked: !!fileFlags.locked,
          });
        }
      }
    }
    return { key: g.key, label: g.label, dir: g.groupDir, groupDir: g.groupDir, icon: g.icon, files };
  });
}

// ---------- 读 ----------
function readFileFrom({ bookId, group, name }) {
  if (!bookId || !name) return null;
  const fp = bookBase(bookId, group, name);
  const { isInside } = require('./fs-safe');
  if (!isInside(BOOKS_DIR, fp) || !fs.existsSync(fp)) return null;
  const stat = fs.statSync(fp);
  if (!stat.isFile()) return null;
  return fs.readFileSync(fp, 'utf-8');
}

function fileStatFrom({ bookId, group, name }) {
  if (!bookId || !name) return null;
  const fp = bookBase(bookId, group, name);
  const { isInside } = require('./fs-safe');
  if (!isInside(BOOKS_DIR, fp) || !fs.existsSync(fp)) return null;
  const stat = fs.statSync(fp);
  if (!stat.isFile()) return null;
  return { mtimeMs: stat.mtimeMs, size: stat.size };
}

// ---------- 写 ----------
// 字数累计缓存：避免每次写入都全量扫描正文目录
const bodyWordTotals = new Map();

function writeFileTo({ bookId, group, name, content }) {
  const fp = bookBase(bookId, group, name);
  const previous = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf-8') : null;
  const nextContent = String(content == null ? '' : content);
  const isBody = group === '正文' || group === 'chapters';
  const beforeBodyTotal = isBody
    ? (bodyWordTotals.has(bookId) ? bodyWordTotals.get(bookId) : bookChars(bookId))
    : 0;
  if (previous != null) saveVersion(bookId, group, name, previous);
  atomicWriteFileSync(fp, nextContent, { encoding: 'utf-8' });

  let indexed = true;
  let warning = '';
  if (typeof indexHooks.indexFile === 'function') {
    try {
      indexHooks.indexFile({
        bookId, group, name, content: nextContent, mtime: Math.floor(fs.statSync(fp).mtimeMs),
      });
    } catch (error) {
      indexed = false;
      warning = `正文已保存，但长期记忆索引更新失败：${error.message}`;
    }
  }
  if (isBody) {
    const afterBodyTotal = Math.max(0, beforeBodyTotal - (previous ? previous.length : 0) + nextContent.length);
    bodyWordTotals.set(bookId, afterBodyTotal);
    updateBookStatsAfterWrite(bookId, beforeBodyTotal, afterBodyTotal);
  }
  return { ok: true, indexed, ...(warning ? { warning } : {}) };
}

function appendFileTo({ bookId, group, name, content }) {
  ensureBookDir(bookId);
  const fp = bookBase(bookId, group, name);
  const nextContent = String(content == null ? '' : content);
  fs.appendFileSync(fp, nextContent, { encoding: 'utf-8' });
  let indexed = true;
  let warning = '';
  if (typeof indexHooks.appendIndex === 'function') {
    try {
      const mtime = Math.floor(fs.statSync(fp).mtimeMs);
      const result = indexHooks.appendIndex({ bookId, group, name, content: nextContent, mtime });
      // 追加太多导致需要重建时，走一次全量索引
      if (result && result.needsFullIndex && typeof indexHooks.indexFile === 'function') {
        indexHooks.indexFile({ bookId, group, name, content: fs.readFileSync(fp, 'utf-8'), mtime });
      }
    } catch (error) {
      indexed = false;
      warning = `文件已追加，但长期记忆索引更新失败：${error.message}`;
    }
  }
  return { ok: true, indexed, ...(warning ? { warning } : {}) };
}

function truncateFileTo({ bookId, group, name, size }) {
  const fp = bookBase(bookId, group, name);
  if (!fs.existsSync(fp)) throw new Error('文件不存在');
  const currentSize = fs.statSync(fp).size;
  const nextSize = Number(size);
  if (!Number.isFinite(nextSize) || nextSize < 0 || nextSize > currentSize) {
    throw new Error('无效的截断长度');
  }
  fs.truncateSync(fp, nextSize);
  return { ok: true, size: nextSize };
}

// ---------- 版本快照 ----------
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
    try { fs.rmSync(path.join(dir, stale.file), { force: true }); } catch (error) {
      // 清理失败不影响快照本身可用，下次写入会再试
    }
  }
  return ts;
}

function listVersions({ bookId, group, name }) {
  const dir = path.join(VERSIONS_DIR, safeName(bookId), safeName(group), safeName(name));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map((f) => {
    try {
      const j = readJson(fs.readFileSync(path.join(dir, f), 'utf-8'), {});
      return { ts: j.ts, size: j.content ? j.content.length : 0 };
    } catch (error) {
      return { ts: Number(f.split('.')[0]) || 0, size: 0 };
    }
  }).sort((a, b) => b.ts - a.ts);
}

// ---------- 字数统计 ----------
function bookChars(bookId, { fresh = false } = {}) {
  if (!fresh && bodyWordTotals.has(bookId)) return bodyWordTotals.get(bookId);
  const base = path.join(BOOKS_DIR, safeName(bookId));
  const dir = path.join(base, '正文');
  let total = 0;
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      try {
        if (fs.statSync(fp).isFile()) total += fs.readFileSync(fp, 'utf-8').length;
      } catch (error) {
        // 单个文件读不到就跳过，不因为一个坏文件算出 0 字
      }
    }
  }
  bodyWordTotals.set(bookId, total);
  return total;
}

function chapterCount(bookId) {
  // 章节数 = 正文目录下「第X章」文件数（兼容中文数字/阿拉伯数字/纯 md 文件）。
  // 注意不能简单数文件：正文目录里还有卷标、说明等非章节文件。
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

// 写操作后让缓存失效（外部直接改了磁盘时用）
function invalidateWordCache(bookId) {
  bodyWordTotals.delete(bookId);
}

// 读缓存（不触发计算）：没有缓存时返回 null，让调用方决定要不要算
function cachedWordTotal(bookId) {
  return bodyWordTotals.has(bookId) ? bodyWordTotals.get(bookId) : null;
}

function setCachedWordTotal(bookId, value) {
  bodyWordTotals.set(bookId, value);
}

module.exports = {
  BOOKS_DIR, VERSIONS_DIR, GROUPS,
  registerIndexHooks,
  listBooks, rowBook,
  scanTree,
  readFileFrom, fileStatFrom,
  writeFileTo, appendFileTo, truncateFileTo,
  saveVersion, listVersions,
  bookChars, chapterCount, invalidateWordCache, cachedWordTotal, setCachedWordTotal,
  safeName, ensureBookDir, bookBase,
};

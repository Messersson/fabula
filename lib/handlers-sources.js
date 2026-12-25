// 书源引擎：搜索 / 目录 / 正文抓取（含 charset 处理、页内清洗）。
'use strict';
const fs = require('fs');
const path = require('path');
const { parse, query, textOf, cleanText } = require('./htmlmini');
const { DATA_DIR } = require('./db');
const { crc32, makeZip } = require('./zip');
const { readJson } = require('./json-safe');
const log = require('./log');

const SOURCES_FILE = path.join(DATA_DIR, 'sources.json');
const BUNDLED_SOURCES_FILE = path.join(__dirname, '..', 'resources', 'sources.json');
const FETCH_TIMEOUT_MS = Number.parseInt(process.env.FABULA_SOURCE_TIMEOUT_MS || '', 10) || 30000;
const MAX_SOURCE_BYTES = Number.parseInt(process.env.FABULA_SOURCE_MAX_BYTES || '', 10) || 16 * 1024 * 1024;
const FETCH_CONCURRENCY = Math.max(1, Math.min(8, Number.parseInt(process.env.FABULA_SOURCE_CONCURRENCY || '', 10) || 3));
let sourcesCache = null;
let sourcesCacheAt = 0;
const FETCH_RETRIES = Math.max(1, Math.min(5, Number.parseInt(process.env.FABULA_SOURCE_RETRIES || '', 10) || 3));

// 内置书源换域名时会升 version：本地配置同 id 且 version 更低时用内置的替换，
// 自定义书源与作者手改的其它字段不受影响（本地关掉的书源保持关闭）。
function mergeSources(local, bundled) {
  const merged = (Array.isArray(local) ? local : []).filter((item) => item && item.id).map((item) => ({ ...item }));
  for (const remote of Array.isArray(bundled) ? bundled : []) {
    if (!remote || !remote.id) continue;
    const idx = merged.findIndex((item) => String(item.id) === String(remote.id));
    if (idx < 0) { merged.push({ ...remote }); continue; }
    const mine = merged[idx];
    if (Number(remote.version || 0) > Number(mine.version || 0)) {
      merged[idx] = { ...remote, ...(mine.enabled === false ? { enabled: false } : {}) };
    }
  }
  return merged;
}

const readSourceFile = (fp) => {
  try {
    const parsed = readJson(fs.readFileSync(fp, 'utf-8'), []);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    log.debug('source', `读取书源文件失败：${fp}`, error);
    return [];
  }
};

const sources = () => {
  if (sourcesCache && Date.now() - sourcesCacheAt < 2000) return sourcesCache;
  const local = fs.existsSync(SOURCES_FILE) ? readSourceFile(SOURCES_FILE) : [];
  const bundled = readSourceFile(BUNDLED_SOURCES_FILE);
  sourcesCache = mergeSources(local, bundled);
  sourcesCacheAt = Date.now();
  return sourcesCache;
};

// 网络层的瞬时失败（首包被重置 / 连接被断开 / 建连超时）值得重试一次；
// 旧书源域名 shukuge.com 已迁到 shukuge.info，旧域名的首个连接经常被直接重置（ECONNRESET）。
function isTransientFetchError(error) {
  if (!error) return false;
  const code = error.code || (error.cause && error.cause.code) || '';
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return true;
  return /fetch failed|socket hang up|other side closed|ECONNRESET/i.test(String(error.message || ''));
}

async function fetchHtmlOnce(parsed, url) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, FETCH_TIMEOUT_MS);
  if (timer.unref) timer.unref();
  try {
    const resp = await fetch(parsed, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0 Safari/537.36' },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`抓取失败 ${resp.status}: ${url}`);
    const declared = Number(resp.headers.get('content-length') || 0);
    if (declared > MAX_SOURCE_BYTES) {
      controller.abort();
      throw new Error(`书源页面超过 ${MAX_SOURCE_BYTES} 字节上限: ${url}`);
    }
    if (!resp.body) return '';
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SOURCE_BYTES) {
        // 超限后主动断开连接，失败也无所谓——下面 controller.abort() 才是真正的终止手段
        try { await reader.cancel(); } catch { /* 可忽略：连接即将被 abort 掉 */ }
        controller.abort();
        throw new Error(`书源页面超过 ${MAX_SOURCE_BYTES} 字节上限: ${url}`);
      }
      chunks.push(Buffer.from(value));
    }
    const bytes = Buffer.concat(chunks);
    let html = '';
    try {
      html = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch (err) {
      // TextDecoder 在这里几乎不会失败（fatal:false），真失败说明环境异常
      log.warn('source', `书源页面用 UTF-8 解码失败（${url}）`, err);
    }
    // GBK 判定：UTF-8 含大量替换/非法序列时试 gbk
    if (html.includes('\ufffd') && (html.match(/\ufffd/g) || []).length > 30) {
      try {
        html = new TextDecoder('gbk').decode(bytes);
      } catch (err) {
        // GBK 解码失败就保留上面那份带替换符的 UTF-8 文本，至少还能抽正文
        log.debug('source', `GBK 解码失败，保留 UTF-8 结果（${url}）`, err);
      }
    }
    return html;
  } catch (error) {
    if (timedOut) throw new Error(`书源抓取超时（${FETCH_TIMEOUT_MS}ms）: ${url}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHtml(url) {
  let parsed;
  try { parsed = new URL(url); } catch (error) { throw new Error(`书源 URL 非法: ${url}`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`不支持的书源协议: ${parsed.protocol}`);
  let lastError = null;
  for (let attempt = 1; attempt <= FETCH_RETRIES; attempt++) {
    try {
      return await fetchHtmlOnce(parsed, url);
    } catch (error) {
      lastError = error;
      // 只在网络层瞬时失败时重试；HTTP 状态码错误、超限、超时不重试。
      if (attempt >= FETCH_RETRIES || !isTransientFetchError(error)) throw error;
      log.debug('source', `书源抓取第 ${attempt} 次失败（${String(error.message || error)}），准备重试: ${url}`);
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
  throw lastError;
}

function relUrl(base, link) {
  const l = String(link || '').trim();
  try { return new URL(l, base).toString(); } catch (e) { return l; }
}

function findFirst(root, sel) {
  const m = query(root, sel);
  return m[0] || null;
}

// 搜索结果：按 source.search 选择器解析
async function searchBooks({ sourceId, keyword }) {
  const src = sources().find((s) => s.id === sourceId);
  if (!src) throw new Error('未知书源 ' + sourceId);
  if (!src.search) return [];
  const url = src.search.url.replace(/\{\{key\}\}/g, encodeURIComponent(keyword));
  const html = await fetchHtml(url);
  const root = parse(html);
  const items = query(root, src.search.item || 'div.listitem');
  const out = [];
  for (const it of items.slice(0, 30)) {
    const nameEl = findFirst(it, src.search.name || 'h2');
    const linkEl = findFirst(it, src.search.link || 'a');
    const authorEl = src.search.author ? findFirst(it, src.search.author) : null;
    const title = cleanText(textOf(nameEl)) || cleanText(textOf(linkEl));
    const link = linkEl && (linkEl.attrs.href || '');
    if (!title || !link) continue;
    out.push({ title, name: title, author: authorEl ? cleanText(textOf(authorEl)) : '', url: relUrl(src.baseUrl, link) });
  }
  return out;
}

// 目录页
async function fetchBookCatalog({ sourceId, bookUrl }) {
  const src = sources().find((s) => s.id === sourceId);
  if (!src) throw new Error('未知书源 ' + sourceId);
  if (!src.catalog) throw new Error('书源无目录配置');
  const cleaned = String(bookUrl || '').replace(/\/+$/, '');
  const url = src.catalog.urlTemplate
    ? src.catalog.urlTemplate.replace(/\{\{url\}\}/g, cleaned)
    : bookUrl;
  let html;
  try {
    html = await fetchHtml(url);
  } catch (e) {
    if (url !== cleaned) html = await fetchHtml(cleaned);
    else throw e;
  }
  const root = parse(html);
  const bookNameEl = src.catalog.bookName ? findFirst(root, src.catalog.bookName) : null;
  // shukuge 目录页的 h1 是「书名最新章节」，展示时去掉尾巴，别变成《斗破苍穹最新章节》
  const title = bookNameEl ? cleanText(textOf(bookNameEl)).replace(/最新章节$/, '') : '';
  const items = query(root, src.catalog.item || '#list dd a');
  const chapters = [];
  for (const it of items) {
    const t = cleanText(textOf(it));
    const link = it.attrs.href || '';
    if (!t) continue;
    chapters.push({ name: t, title: t, url: relUrl(src.baseUrl, link) });
  }
  return { title, bookName: title, chapters };
}

// 正文清洗
function cleanBody(raw, src) {
  const junk = (src && src.content && src.content.junkLines) || [];
  let out = String(raw || '')
    .replace(/&\w+;/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(br|p|div|dd|li|h\d)[^>]*>/gi, '\n')
    .replace(/\r/g, '');
  const lines = out.split('\n').map((l) => l.trim()).filter((l) => {
    if (!l) return false;
    return !junk.some((j) => j && l.includes(j));
  });
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function fetchChapterTexts(args, ctx) {
  const { sourceId, chapters, onEvent: ch } = args;
  const channel = typeof ch === 'string' ? ch.replace(/^__CHANNEL__:/, '') : ch && ch.id != null ? String(ch.id) : null;
  const src = sources().find((s) => s.id === sourceId);
  if (!src) throw new Error('未知书源 ' + sourceId);
  const texts = [];
  const total = (chapters || []).length;
  const results = new Array(total);
  let nextIndex = 0;
  let completed = 0;
  const worker = async () => {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= total) return;
      const c = chapters[idx];
      try {
        const html = await fetchHtml(c.url);
        let body = '';
        if (src.content && src.content.body) {
          const root = parse(html);
          const el = findFirst(root, src.content.body);
          if (el) body = textOf(el);
        }
        if (!body) {
          const root = parse(html);
          const el = findFirst(root, '#content');
          body = el ? textOf(el) : '';
        }
        results[idx] = { name: c.name, url: c.url, text: cleanBody(body, src) };
      } catch (error) {
        results[idx] = { name: c.name, url: c.url, text: '', error: error.message };
      }
      completed++;
      ctx.send(JSON.stringify({ ch: channel, e: { type: 'progress', index: completed, total } }) + '\n');
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, Math.max(1, total)) }, worker));
  for (const item of results) {
    if (!item) continue;
    texts.push(item);
  }
  const errors = texts.filter((item) => item.error).map((item) => ({ name: item.name, url: item.url, message: item.error }));
  if (total && errors.length === total) throw new Error(`全部章节抓取失败：${errors[0].message}`);
  const final = { type: 'done', texts, errors };
  ctx.send(JSON.stringify({ ch: channel, e: final }) + '\n');
  // 前端把该命令的返回值直接当作「拼接好的正文文本」
  return texts.map((t) => t.text).join('\n\n');
}

function listBookSources() {
  return sources().map((s) => ({ ...s, enabled: true }));
}

// 同步书源：离线版用本地配置；内置书源版本更新时顺手把合并结果写回本地，避免 data/sources.json 一直停在旧域名。
function syncBookSources() {
  const list = sources().map((s) => ({ ...s }));
  try {
    if (fs.existsSync(SOURCES_FILE)) fs.writeFileSync(SOURCES_FILE, JSON.stringify(list, null, 2), 'utf-8');
  } catch (error) {
    log.debug('source', '书源写回本地失败，继续使用内存中的书源列表', error);
  }
  return { ok: true, sources: list, fromRemote: false };
}

module.exports = { sources, fetchHtml, searchBooks, fetchBookCatalog, fetchChapterTexts, listBookSources, syncBookSources, mergeSources, isTransientFetchError, makeZip, crc32 };

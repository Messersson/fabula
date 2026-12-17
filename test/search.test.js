'use strict';

// 小说端搜索（Ctrl+K 全局搜索 + 资料树内搜索）。
//
// 钉住三条契约，每一条都对应用户真实会遇到的问题：
//   1. search_book 必须扫描稿件文件（设定/细纲/正文/参考），返回 { group, name, line, preview }。
//      前端点击命中会 openFile(group, name) 并跳到 line；返回 messages 的 msgRow 会直接 TypeError。
//   2. search_messages 传 bookId 时必须按书过滤，否则搜一本书会命中别的书。
//   3. 消息结果要带 sessionTitle / preview / messageId——前端拿这三个字段渲染与当 React key。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-search-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
db.open(path.join(__dirname, '..', 'data', 'writerx.seed.db'));

const core = require('../lib/handlers-core');
const manuscript = require('../lib/manuscript-store');

after(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const write = (bookId, group, name, content) => manuscript.writeFileTo({ bookId, group, name, content });

test('search_book 扫描稿件文件，返回前端约定的 group/name/line/preview', () => {
  const book = core.createBook({ title: '文件搜索', genre: '都市' });
  write(book.id, '正文', '第一章.md', '林晚走进旧书店，发现一本没有书名的手稿。\n她翻开第一页，上面写着她的名字。');
  write(book.id, '设定', '人物.md', '林晚：旧书店的常客。');

  const hits = core.searchBook({ bookId: book.id, query: '旧书店' });
  assert.equal(hits.length, 2, '正文与设定都应命中');
  for (const hit of hits) {
    assert.deepEqual(Object.keys(hit).sort(), ['group', 'line', 'name', 'preview']);
    assert.equal(typeof hit.group, 'string');
    assert.equal(typeof hit.name, 'string');
    assert.ok(hit.line >= 1, 'line 是 1 起始的行号');
    assert.ok(hit.preview.includes('旧书店'), 'preview 应包含命中词');
  }
  const bodyHit = hits.find((h) => h.name === '第一章.md');
  assert.equal(bodyHit.group, '正文');
  assert.equal(bodyHit.line, 1, '命中在第一行');
});

test('search_book 行号正确：命中在第 3 行就返回 3', () => {
  const book = core.createBook({ title: '行号', genre: '都市' });
  write(book.id, '正文', '第二章.md', '第一行\n第二行\n旧书店出现在第三行');
  const hits = core.searchBook({ bookId: book.id, query: '旧书店' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 3);
});

test('search_book 大小写不敏感，且不命中空查询', () => {
  const book = core.createBook({ title: '大小写', genre: '都市' });
  write(book.id, '设定', '术语.md', 'Magic System 的规则');
  assert.equal(core.searchBook({ bookId: book.id, query: 'magic' }).length, 1);
  assert.equal(core.searchBook({ bookId: book.id, query: '   ' }).length, 0);
  assert.equal(core.searchBook({ bookId: book.id, query: '' }).length, 0);
});

test('search_book 按书隔离：搜甲书不会命中乙书的正文', () => {
  const a = core.createBook({ title: '甲书', genre: '都市' });
  const b = core.createBook({ title: '乙书', genre: '都市' });
  write(a.id, '正文', '第一章.md', '甲书里的旧书店');
  write(b.id, '正文', '第一章.md', '乙书也写旧书店');

  const hits = core.searchBook({ bookId: a.id, query: '旧书店' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].preview, '甲书里的旧书店');
});

test('search_messages 传 bookId 时只返回这本书的消息（不能跨书）', () => {
  const a = core.createBook({ title: '消息甲', genre: '都市' });
  const b = core.createBook({ title: '消息乙', genre: '都市' });
  const sa = core.createSession({ bookId: a.id, title: '甲的会话' });
  const sb = core.createSession({ bookId: b.id, title: '乙的会话' });
  core.saveMessage({ session_id: sa.id, role: 'user', content: '请写一段旧书店开场' });
  core.saveMessage({ session_id: sb.id, role: 'user', content: '另一本书的旧书店片段' });

  const hits = core.searchMessages({ bookId: a.id, query: '旧书店' });
  assert.equal(hits.length, 1, '只该命中甲书那条');
  assert.equal(hits[0].sessionId, sa.id);
});

test('search_messages 返回前端渲染要的 sessionTitle / preview / messageId', () => {
  const book = core.createBook({ title: '消息字段', genre: '都市' });
  const session = core.createSession({ bookId: book.id, title: '开篇讨论' });
  core.saveMessage({ session_id: session.id, role: 'user', content: '请帮我写旧书店的开场，语气要克制。' });

  const hits = core.searchMessages({ bookId: book.id, query: '旧书店' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sessionTitle, '开篇讨论');
  assert.equal(hits[0].messageId, hits[0].id, 'messageId 以消息 id 充当 React key');
  assert.ok(hits[0].preview.includes('旧书店'));
  assert.ok(hits[0].preview.length <= 60, 'preview 截断到 60 字以内');
});

test('search_messages 不传 bookId 时保持全局搜索，仍带会话标题与摘要', () => {
  const hits = core.searchMessages({ query: '旧书店' });
  assert.ok(hits.length >= 2, '应包含前面几本书的消息');
  for (const hit of hits) {
    assert.equal(typeof hit.sessionTitle, 'string');
    assert.ok(hit.sessionTitle.length > 0, '每条消息都能拿到所属会话名');
    assert.equal(typeof hit.preview, 'string');
    assert.ok(hit.messageId);
  }
});

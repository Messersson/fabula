'use strict';

// 书籍回收站。
//
// 这组测试盯的是一个真实发生过的数据堆积问题：
// 前端「删除书籍」是软删除（只打 deleted_at，行还留在 books 表），
// 但官方前端调 list_trash / clear_trash 时**总是带 bookId**，
// 而服务端约定「带 bookId = 文件回收站，不带 = 书籍回收站」，
// 于是书籍级回收站在界面上根本打不开，clearTrash() 那套清理 20 多张表的
// 逻辑永远调不到——删掉的书只能一直躺在库里。
//
// 这里补的服务端页面负责两件事：让软删除的书能被看见，能被真正清掉。
// 同时钉死一条安全边界：**只能删回收站里的书**，在用的书碰不得。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-trash-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
db.open(path.join(__dirname, '..', 'data', 'writerx.seed.db'));

const core = require('../lib/handlers-core');
const trashPage = require('../lib/trash-page');

after(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

// 造一本带关联数据的书：只建 books 行的话，「清理是否彻底」根本测不出来。
function seedBook(title) {
  const book = core.createBook({ title, genre: '都市', pov: '第三人称' });
  core.deleteBook({ bookId: book.id });
  return book;
}

test('删除是软删除：行留在 books 里，但列表看不见、回收站看得见', () => {
  const book = core.createBook({ title: '软删除验证', genre: '都市', pov: '第三人称' });
  const before = core.listBooks().length;

  core.deleteBook({ bookId: book.id });

  const row = db.one('SELECT id,deleted_at FROM books WHERE id=?', book.id);
  assert.ok(row, '行必须还在——删了就没法恢复');
  assert.ok(row.deleted_at, 'deleted_at 要打上时间戳');
  assert.equal(core.listBooks().length, before - 1, '书架列表不该再出现它');
  assert.ok(core.listTrash().some((item) => item.id === book.id), '回收站要能看见它');
});

test('恢复：回到书架，deleted_at 清空', () => {
  const book = seedBook('恢复验证');
  core.restoreTrash({ id: book.id });
  const row = db.one('SELECT deleted_at FROM books WHERE id=?', book.id);
  assert.equal(row.deleted_at, null);
  assert.ok(core.listBooks().some((item) => item.id === book.id));
});

test('彻底删除：书与关联数据一起清掉，不留孤儿行', () => {
  const book = seedBook('彻底删除验证');
  // 造几行关联数据，确认清理不是只删 books 一行。
  // book_meta 建书时就有了，不用再插，直接确认它会被一起清掉。
  db.run(`INSERT INTO sessions(id,book_id,updated_at) VALUES(?,?,?)`,
    `s_${book.id}`, book.id, Date.now());
  db.run(`INSERT INTO messages(id,session_id,role,content,created_at) VALUES(?,?,?,?,?)`,
    `m_${book.id}`, `s_${book.id}`, 'user', 'hi', Date.now());
  assert.ok(db.one('SELECT book_id FROM book_meta WHERE book_id=?', book.id), '前置条件：book_meta 有行');

  core.purgeBook(book.id);

  assert.equal(db.one('SELECT id FROM books WHERE id=?', book.id), undefined, 'books 行要删掉');
  assert.equal(db.one('SELECT book_id FROM book_meta WHERE book_id=?', book.id), undefined, 'book_meta 要清掉');
  assert.equal(db.one('SELECT id FROM sessions WHERE book_id=?', book.id), undefined, 'sessions 要清掉');
  assert.equal(db.one('SELECT id FROM messages WHERE session_id=?', `s_${book.id}`), undefined, 'messages 要清掉');
});

test('安全边界：在用的书不许彻底删除', () => {
  const book = core.createBook({ title: '在用书保护', genre: '都市', pov: '第三人称' });
  // 这是最要命的一种误用：调用方忘了先判断 deleted_at，直接把在用的书送进来。
  // 判断放在 purgeBook 内部，就是为了让每一处调用都受保护。
  assert.throws(() => core.purgeBook(book.id), /不在回收站/);
  assert.ok(db.one('SELECT id FROM books WHERE id=?', book.id), '书必须还在');
});

test('安全边界：空 id / 不存在的 id 都拒绝', () => {
  assert.throws(() => core.purgeBook(''), /缺少 bookId/);
  assert.throws(() => core.purgeBook('不存在的id'), /不在回收站/);
});

test('页面：只列回收站里的书，在用的不出现', () => {
  const trashed = seedBook('页面-回收站里的');
  const live = core.createBook({ title: '页面-在用的', genre: '都市', pov: '第三人称' });

  const html = trashPage.renderTrash({ csrf: 'tok' });
  assert.ok(html.includes('页面-回收站里的'), '回收站的书要列出来');
  assert.ok(!html.includes('页面-在用的'), '在用的书不该出现在回收站页面');
  assert.ok(html.includes('name="csrf" value="tok"'), '表单要带 CSRF 令牌');
  assert.ok(html.includes('/trash/restore') && html.includes('/trash/confirm'),
    '恢复与彻底删除两个入口都要有');
  assert.ok(trashed.id && live.id);
});

test('页面：空回收站给出明确的空状态，而不是一片空白', () => {
  // 前面几个用例可能留下数据，这里单独清一遍
  for (const item of core.listTrash()) core.purgeBook(item.id);
  const html = trashPage.renderTrash({ csrf: 'tok' });
  assert.ok(html.includes('回收站里没有书') && html.includes('回收站里没有文档'),
    '书籍与文档两段各自给出空状态');
});

test('确认页：列出将被删除的内容，并明确不可恢复', () => {
  const book = seedBook('确认页验证');
  const html = trashPage.renderConfirm({ csrf: 'tok', bookId: book.id });
  assert.ok(html.includes('确认页验证'));
  assert.ok(html.includes('无法恢复'), '必须写清不可逆，这是二次确认的意义');
  assert.ok(html.includes('/trash/purge'), '要有真正执行删除的表单');
});

test('确认页：书不在回收站时给「找不到」，不显示删除按钮', () => {
  const book = core.createBook({ title: '不在回收站', genre: '都市', pov: '第三人称' });
  const html = trashPage.renderConfirm({ csrf: 'tok', bookId: book.id });
  assert.ok(html.includes('找不到这本书'));
  assert.ok(!html.includes('/trash/purge'), '不能给一个点了会失败的删除按钮');
});

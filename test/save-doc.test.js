'use strict';

// 「存入资料库 / 存入正文」落盘回归测试。
//
// 线上现象：对话里点「保存」（第1章.md 存入「小说正文」文件夹），按钮变成「已保存」，
// 但右侧目录里「小说正文」仍是 0。根因有两个：
//   1. 保存卡片走 IPC save_capability_doc，而处理器无视 dir/name，
//      写死到 设定/能力清单.md —— 正文没写进去，能力清单反而被覆盖；
//   2. 注入的「存入小说正文」按钮走 IPC save_doc 并传 {group,name,content}，
//      处理器只认 messageId/draft，结果写出一个空文件。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-savedoc-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
const SEED = path.join(__dirname, '..', 'data', 'writerx.seed.db');
db.open(SEED);

const core = require('../lib/handlers-core');
const registry = require('../lib/registry');
const book = core.createBook({ title: '保存落盘测试' });

after(() => {
  try { db.close(); } catch (error) { /* 测试收尾，忽略 */ }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (error) { /* 临时目录清理失败不影响结果 */ }
});

function bookFile(...parts) {
  return path.join(tempDir, 'books', book.id, ...parts);
}

test('save_capability_doc：按 dir/name 写进小说正文，不再覆盖能力清单', () => {
  const body = '苏婉轻轻叹了口气，冰系灵气渐渐笼罩在巷子四周。';
  const res = registry.TABLE.save_capability_doc({
    bookId: book.id, dir: '正文', name: '第1章.md', content: body,
  });
  assert.equal(res.ok, true);
  assert.equal(res.group, '正文');
  assert.equal(res.name, '第1章.md');
  assert.equal(fs.readFileSync(bookFile('正文', '第1章.md'), 'utf8'), body);
  assert.equal(fs.existsSync(bookFile('设定', '能力清单.md')), false, '不应再写死到 设定/能力清单.md');

  const tree = core.scanTree({ bookId: book.id });
  const chapters = tree.find((g) => g.groupDir === '正文');
  assert.ok(chapters.files.some((f) => f.name === '第1章.md'), '目录树应能看到刚保存的正文');

  // 中文目录名 / 其他分组也要认
  registry.TABLE.save_capability_doc({ bookId: book.id, dir: '小说正文', name: '第2章', content: '第二章内容' });
  assert.equal(fs.readFileSync(bookFile('正文', '第2章.md'), 'utf8'), '第二章内容');
  registry.TABLE.save_capability_doc({ bookId: book.id, dir: '参考拆解', name: '拆解摘录.md', content: '参考内容' });
  assert.equal(fs.readFileSync(bookFile('参考', '拆解摘录.md'), 'utf8'), '参考内容');
});

test('save_doc 直写模式：{group,name,content} 写出真实内容，而不是空文件', () => {
  const body = '林辰点头，目光扫过巷子深处，那里第二枚碎片的低语似乎在更遥远的裂隙中回荡。';
  const res = registry.TABLE.save_doc({
    bookId: book.id, group: '正文', name: '第3章.md', content: body,
  });
  assert.equal(res.ok, true);
  assert.equal(res.group, '正文');
  assert.equal(res.name, '第3章.md');
  assert.equal(fs.readFileSync(bookFile('正文', '第3章.md'), 'utf8'), body);

  // 文件名没带后缀时自动补 .md
  registry.TABLE.save_doc({ bookId: book.id, group: '正文', name: '第4章', content: '第四章内容' });
  assert.equal(fs.readFileSync(bookFile('正文', '第4章.md'), 'utf8'), '第四章内容');

  // 正文写入后书籍字数统计同步更新
  const row = db.one('SELECT word_count, chapter_count FROM books WHERE id=?', book.id);
  assert.ok(Number(row.chapter_count) >= 4, '章节数应随正文写入增加');
  assert.ok(Number(row.word_count) > 0, '字数应随正文写入增加');
});

test('save_capability_doc：缺少书籍或内容时报错，不静默成功', () => {
  assert.throws(() => registry.TABLE.save_capability_doc({ dir: '正文', name: '第1章.md', content: 'x' }), /缺少书籍/);
  assert.throws(() => registry.TABLE.save_capability_doc({ bookId: book.id, dir: '正文', name: '第1章.md', content: null }), /内容为空/);
});

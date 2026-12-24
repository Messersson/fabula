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
  const res = JSON.parse(registry.TABLE.save_doc({
    bookId: book.id, group: '正文', name: '第3章.md', content: body,
  }));
  assert.equal(res.saved, true);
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

test('save_doc 结果卡模式：保存正文、剥离元数据、标记已保存并返回 JSON 字符串', () => {
  const b2 = core.createBook({ title: '结果卡保存' });
  const s = core.createSession({ bookId: b2.id, title: '会话' });
  const content = '# 第1章 初遇\n\n苏婉站在巷口，冰系灵气缓缓散开。\n\n```json\n{"doc":{"name":"第1章.md","title":"初遇"},"nextSteps":[{"label":"写下一章"}]}\n```';
  const result = { doc: { name: '第1章.md', title: '初遇' }, nextSteps: [{ label: '写下一章' }] };
  const mid = core.saveMessage({ session_id: s.id, role: 'assistant', content, result_json: JSON.stringify(result) });
  const out = registry.TABLE.save_doc({ bookId: b2.id, messageId: mid });
  assert.equal(typeof out, 'string', '前端会 JSON.parse 返回值');
  const parsed = JSON.parse(out);
  assert.equal(parsed.saved, true);
  assert.equal(parsed.doc.group, '正文');
  assert.equal(parsed.doc.name, '第1章.md');
  assert.equal(parsed.nextSteps[0].label, '写下一章');
  const saved = fs.readFileSync(path.join(tempDir, 'books', b2.id, '正文', '第1章.md'), 'utf8');
  assert.ok(saved.includes('苏婉站在巷口'));
  assert.ok(!saved.includes('```json'), '元数据块不应写入正文文件');
  const msg = core.listMessages({ sessionId: s.id }).find((m) => m.id === mid);
  assert.equal(msg.result.saved, true);
  assert.equal(msg.content, content, '消息原文不能被改成文件名');
});

test('save_doc 冲突：同章重号拒绝、替换移回收站、并存改名', () => {
  const b2 = db.one(`SELECT id FROM books WHERE title='结果卡保存'`);
  const s = core.createSession({ bookId: b2.id, title: '冲突会话' });
  const mk = (name, content) => core.saveMessage({
    session_id: s.id, role: 'assistant', content,
    result_json: JSON.stringify({ doc: { name, title: '重号章' } }),
  });
  // 已有 第1章.md；再存一个同章不同名的 → 默认拒绝
  const conflictId = mk('第1章_初稿.md', '另一版第一章内容');
  assert.throws(() => registry.TABLE.save_doc({ bookId: b2.id, messageId: conflictId }), /CHAPTER_EXISTS:第1章\.md/);
  // 两版都保留（replace:false）→ 旧文件不动，新文件照写
  const kept = JSON.parse(registry.TABLE.save_doc({ bookId: b2.id, messageId: conflictId, replace: false }));
  assert.equal(kept.doc.name, '第1章_初稿.md');
  assert.ok(fs.existsSync(path.join(tempDir, 'books', b2.id, '正文', '第1章.md')));
  // 同名再存 + replace:false → 自动改名，不覆盖旧文件
  const sameNameId = mk('第1章.md', '同名新版内容');
  const renamed = JSON.parse(registry.TABLE.save_doc({ bookId: b2.id, messageId: sameNameId, replace: false }));
  assert.equal(renamed.doc.name, '第1章（2）.md');
  // replace:true → 旧的重号章移入回收站，新内容覆盖写入
  const replaceId = mk('第1章.md', '替换后的第一章');
  const replaced = JSON.parse(registry.TABLE.save_doc({ bookId: b2.id, messageId: replaceId, replace: true }));
  assert.equal(replaced.doc.name, '第1章.md');
  assert.equal(fs.readFileSync(path.join(tempDir, 'books', b2.id, '正文', '第1章.md'), 'utf8'), '替换后的第一章');
  const trash = core.listFileTrash({ bookId: b2.id });
  assert.ok(trash.some((item) => item.name === '第1章_初稿.md'), '替换时旧重号章应进回收站');
});

test('rename_file：兼容前端 from/to 参数', () => {
  const b4 = core.createBook({ title: '重命名测试' });
  registry.TABLE.write_file({ bookId: b4.id, group: '正文', name: '第5章.md', content: '第五章内容' });
  const r = registry.TABLE.rename_file({ bookId: b4.id, group: '正文', from: '第5章.md', to: '第6章.md' });
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(path.join(tempDir, 'books', b4.id, '正文', '第5章.md')), false);
  assert.equal(fs.readFileSync(path.join(tempDir, 'books', b4.id, '正文', '第6章.md'), 'utf8'), '第五章内容');
});

test('逐场景写作：创建/刷新/保存进度/拼章全链路可用', () => {
  const b3 = core.createBook({ title: '逐场景测试' });
  const s3 = core.createSession({ bookId: b3.id, title: '逐场景' });
  const plan = {
    title: '第1章 初遇', goal: '', highlight: '', hook: '',
    scenes: [
      { title: '场景一', event: '初遇', text: '', status: 'pending' },
      { title: '场景二', event: '冲突', text: '', status: 'pending' },
    ],
    active: false, assembled: false, assembledName: '',
  };
  const id = registry.TABLE.create_scene_message({ sessionId: s3.id, docName: '细纲_第1章.md', scenePlanJson: JSON.stringify(plan) });
  assert.equal(typeof id, 'string', '应返回消息 id 字符串');
  const msg = core.listMessages({ sessionId: s3.id }).find((m) => m.id === id);
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.result.scenePlan.active, true);
  assert.equal(msg.result.doc.name, '细纲_第1章.md');

  const plan2 = {
    ...plan, title: '第1章 初遇（改）', active: true,
    scenes: [
      { title: '新场景一', event: 'x', text: '', status: 'pending' },
      { title: '新场景二', event: 'y', text: '', status: 'pending' },
    ],
  };
  const refreshed = JSON.parse(registry.TABLE.refresh_empty_scene_messages({
    targetMessageId: id, messageIds: [id], sessionId: s3.id, docName: '细纲_第1章.md', scenePlanJson: JSON.stringify(plan2),
  }));
  assert.equal(refreshed.scenePlan.title, '第1章 初遇（改）');
  assert.equal(refreshed.doc.title, '第1章 初遇（改）');

  const progressed = {
    ...plan2,
    scenes: [
      { ...plan2.scenes[0], text: '场景一正文内容', status: 'confirmed' },
      { ...plan2.scenes[1], text: '场景二正文内容', status: 'confirmed' },
    ],
  };
  const upd = JSON.parse(registry.TABLE.update_scene_plan({ messageId: id, scenePlanJson: JSON.stringify(progressed) }));
  assert.equal(upd.scenePlan.scenes[0].status, 'confirmed');
  assert.throws(() => registry.TABLE.refresh_empty_scene_messages({
    targetMessageId: id, messageIds: [id], sessionId: s3.id, docName: '细纲_第1章.md', scenePlanJson: JSON.stringify(plan2),
  }), /SCENE_PROGRESS_EXISTS/);

  const assembled = JSON.parse(registry.TABLE.assemble_scene_doc({ bookId: b3.id, messageId: id }));
  assert.equal(assembled.scenePlan.assembled, true);
  assert.equal(assembled.scenePlan.assembledName, '第1章 初遇（改）.md');
  const body = fs.readFileSync(path.join(tempDir, 'books', b3.id, '正文', '第1章 初遇（改）.md'), 'utf8');
  assert.equal(body, '场景一正文内容\n\n场景二正文内容');
});

test('update_arc_plan：保留原 result 其余字段并返回 JSON 字符串', () => {
  const b3 = db.one(`SELECT id FROM books WHERE title='逐场景测试'`);
  const s = core.createSession({ bookId: b3.id, title: '规划' });
  const mid = core.saveMessage({
    session_id: s.id, role: 'assistant', content: '规划',
    result_json: JSON.stringify({ arcPlan: { chapters: [] }, nextSteps: [{ label: '下一步' }] }),
  });
  const out = registry.TABLE.update_arc_plan({ messageId: mid, chaptersJson: JSON.stringify([{ n: 1, title: '第一章' }]) });
  assert.equal(typeof out, 'string');
  const parsed = JSON.parse(out);
  assert.equal(parsed.arcPlan.chapters.length, 1);
  assert.equal(parsed.nextSteps[0].label, '下一步');
});

test('set_book_cover：按 sourcePath 返回图片 data URL', () => {
  const b3 = db.one(`SELECT id FROM books WHERE title='逐场景测试'`);
  const img = path.join(tempDir, 'cover.png');
  fs.writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));
  const out = registry.TABLE.set_book_cover({ bookId: b3.id, sourcePath: img });
  assert.ok(String(out).startsWith('data:image/png;base64,'));
});

test('save_capability_doc：缺少书籍或内容时报错，不静默成功', () => {
  assert.throws(() => registry.TABLE.save_capability_doc({ dir: '正文', name: '第1章.md', content: 'x' }), /缺少书籍/);
  assert.throws(() => registry.TABLE.save_capability_doc({ bookId: book.id, dir: '正文', name: '第1章.md', content: null }), /内容为空/);
});

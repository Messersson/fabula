'use strict';

// 备份恢复：exportAllData 产出的 zip 原来只能导出、没有任何入口能用回来。
//
// 钉住的行为：
//   1. 校验：不是 zip / 缺 fabula.db / 库损坏 都给出可读错误，不落盘；
//   2. 暂存 → 二次确认（须勾选 confirm）→ 排队；取消会清掉暂存；
//   3. 重启时（开库前）才真正覆盖：换库、换书稿目录，并留下快照与旧目录留底；
//   4. 备份里 channel_key__% 已脱敏成 '***'，恢复后不会带回旧 Key（需重填）；
//   5. 页面 /backup 有入口与 CSRF，/docs 与注入脚本里都有「备份与恢复」链接。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-backup-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
const SEED = path.join(__dirname, '..', 'data', 'writerx.seed.db');
db.open(SEED);

const core = require('../lib/handlers-core');
const mis = require('../lib/handlers-misc');
const backup = require('../lib/backup');
const { makeZip } = require('../lib/zip');

const TOKEN = 'test-csrf-token';
let server = null;
let baseUrl = '';

before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    backup.handleBackup(req, res, u.pathname, TOKEN).then((handled) => {
      if (handled || res.writableEnded) return;
      res.writeHead(404); res.end('nf');
    }).catch((error) => { if (!res.writableEnded) { res.writeHead(500); res.end(String(error.message)); } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  try { db.close(); } catch (error) { /* 已经关过 */ }
  await new Promise((resolve) => server.close(resolve));
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); return; }
    catch (error) { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
});

const readZip = (file) => fs.readFileSync(file);

test('校验：导出 zip 能通过校验，读出其中的书籍/文档/渠道与脱敏 Key 数', () => {
  core.setSetting('channel_key__ch1', 'sk-very-secret');
  const book = core.createBook({ title: '备份里的书' });
  // exportAllData 只收「有文件」的目录：建书只建空目录，写一章后 books/ 才会进 zip
  core.writeFileTo({ bookId: book.id, group: '正文', name: '第1章.md', content: '备份里的第一段正文。' });
  const exported = mis.exportAllData({ destPath: path.join(tempDir, 'exports', 'probe.zip') });
  const meta = backup.inspectBackup(readZip(exported.path));

  assert.ok(meta.stats.books >= 1, '应数出备份里的书');
  assert.ok(meta.stats.redactedKeys >= 1, '渠道 Key 在备份里应已被脱敏成 ***');
  assert.equal(meta.userVersion, 1);
  assert.ok(meta.folders.includes('books'), '书稿目录应被收进备份');
  fs.rmSync(exported.path, { force: true });
});

test('校验：不是 zip / 缺 fabula.db / 库损坏都拒绝且不落盘', () => {
  assert.throws(() => backup.inspectBackup(Buffer.from('not a zip at all')), /损坏或不是 zip/);
  const noDb = makeZip([{ name: 'books/a.txt', data: 'x' }]);
  assert.throws(() => backup.inspectBackup(noDb), /没有 fabula\.db/);
  const notSqlite = makeZip([{ name: 'fabula.db', data: '这不是数据库' }]);
  assert.throws(() => backup.inspectBackup(notSqlite), /打不开|不是 Fabula/);

  assert.equal(backup.readRestoreState().staged, false, '校验失败不应留下暂存内容');
  assert.ok(!fs.existsSync(path.join(tempDir, '.restore')), '校验失败不应创建暂存目录');
});

test('校验：缺 books 表的 sqlite 库也会被拒绝', () => {
  const { DatabaseSync } = require('node:sqlite');
  const fp = path.join(tempDir, 'other.db');
  const other = new DatabaseSync(fp);
  other.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
  other.close();
  const zip = makeZip([{ name: 'fabula.db', data: fs.readFileSync(fp) }]);
  assert.throws(() => backup.inspectBackup(zip), /缺少 books 表/);
  fs.rmSync(fp, { force: true });
});

test('暂存 → 排队 → 取消：状态文件按预期流转', () => {
  const exported = mis.exportAllData({ destPath: path.join(tempDir, 'exports', 'probe2.zip') });
  const staged = backup.stageRestore(readZip(exported.path), { fileName: '我的备份.zip' });
  assert.equal(staged.fileName, '我的备份.zip');
  assert.equal(staged.stagedFiles >= 1, true);
  let state = backup.readRestoreState();
  assert.equal(state.staged, true);
  assert.equal(state.armed, null, '暂存后还没排队');

  const armed = backup.armRestore();
  assert.ok(armed.armedAt > 0);
  state = backup.readRestoreState();
  assert.equal(!!state.armed, true);

  backup.cancelPendingRestore();
  state = backup.readRestoreState();
  assert.equal(state.staged, false);
  assert.equal(state.armed, null);
  assert.ok(!fs.existsSync(path.join(tempDir, '.restore')));

  // 没有暂存时排队要报错，而不是写一个空标记
  assert.throws(() => backup.armRestore(), /还没有通过校验的备份/);
  fs.rmSync(exported.path, { force: true });
});

test('路由：GET /backup 有入口与 CSRF；坏 CSRF 403；未勾选确认 400；确认后排队；取消 303', async () => {
  const page = await fetch(`${baseUrl}/backup`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /备份与恢复/);
  assert.ok(html.includes(`name="csrf" value="${TOKEN}"`));
  assert.match(html, /\/backup\/export/);

  // 导出：返回 zip 字节
  const exp = await fetch(`${baseUrl}/backup/export`);
  assert.equal(exp.status, 200);
  assert.equal(exp.headers.get('content-type'), 'application/zip');
  const zipBytes = Buffer.from(await exp.arrayBuffer());
  assert.equal(zipBytes.subarray(0, 2).toString('utf8'), 'PK');

  // 坏 CSRF
  const bad = await fetch(`${baseUrl}/backup/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: 'wrong', zipFile: zipBytes.toString('base64') }).toString(),
  });
  assert.equal(bad.status, 403);

  // 校验通过 → 确认页
  const inspect = await fetch(`${baseUrl}/backup/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: TOKEN, zipFile: zipBytes.toString('base64'), fileName: 'route.zip' }).toString(),
  });
  assert.equal(inspect.status, 200);
  const confirmHtml = await inspect.text();
  assert.match(confirmHtml, /确认恢复/);
  assert.match(confirmHtml, /我确认用这份备份覆盖当前全部数据/);

  // 没勾确认 → 400
  const noConfirm = await fetch(`${baseUrl}/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: TOKEN }).toString(),
  });
  assert.equal(noConfirm.status, 400);
  assert.match(await noConfirm.text(), /请勾选确认/);
  assert.equal(backup.readRestoreState().armed, null);

  // 勾了确认 → 排队
  const armed = await fetch(`${baseUrl}/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: TOKEN, confirm: '1' }).toString(),
  });
  assert.equal(armed.status, 200);
  assert.match(await armed.text(), /恢复已排队/);
  assert.ok(backup.readRestoreState().armed);

  // 取消 → 303
  const cancel = await fetch(`${baseUrl}/backup/cancel`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: TOKEN }).toString(),
  });
  assert.equal(cancel.status, 303);
  assert.equal(cancel.headers.get('location'), '/backup?ok=cancelled');
  assert.equal(backup.readRestoreState().staged, false);
});

test('入口：/docs 左栏与注入脚本都有「备份与恢复」', () => {
  const docsPage = require('../lib/docs-page');
  const html = docsPage.renderDocsList({ csrf: 'x', projects: [], activeId: '' });
  assert.ok(html.includes('href="/backup"'), '文档工作台左栏应有备份与恢复入口');
  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('__wx_backuplink'), '小说侧注入脚本应有备份与恢复胶囊');
  assert.ok(injected.includes('href: "/backup"'));
});

test('重启恢复：覆盖数据库与书稿目录，留快照与旧目录留底，且旧 Key 不回灌', () => {
  // 1) 造基线数据并导出备份
  const keep = core.createBook({ title: '备份里的作品' });
  core.writeFileTo({ bookId: keep.id, group: '正文', name: '第1章.md', content: '备份里的正文内容' });
  core.setSetting('channel_key__ch1', 'sk-old-secret');
  const exported = mis.exportAllData({ destPath: path.join(tempDir, 'exports', 'baseline.zip') });
  const zipBuffer = readZip(exported.path);

  // 2) 备份之后又改数据：新增一本书、再换一次 Key
  core.createBook({ title: '备份之后才写的书' });
  core.setSetting('channel_key__ch1', 'sk-new-after-backup');

  // 3) 暂存并排队，然后模拟重启：先关库，再 applyArmedRestore，再开库
  backup.stageRestore(zipBuffer, { fileName: 'baseline.zip' });
  backup.armRestore();
  db.close();
  const result = backup.applyArmedRestore();
  assert.equal(result.applied, true);
  assert.ok(fs.existsSync(result.snapshot), '覆盖前应留下数据库快照');
  assert.match(path.basename(result.snapshot), /^writerx\.backup-before-restore-\d{8}-\d{6}/);
  assert.ok(fs.existsSync(result.oldRoot), '旧书稿目录应改名留底');
  assert.ok(fs.existsSync(path.join(result.oldRoot, 'books')), '旧书稿目录应留底在 restore-old-* 里');
  assert.ok(!fs.existsSync(path.join(tempDir, '.restore')), '恢复完成后应清掉暂存区');
  db.open(SEED);

  // 4) 重启后的数据 = 备份时刻的数据
  const titles = core.listBooks().map((b) => b.title);
  assert.ok(titles.includes('备份里的作品'), '备份里的书应回来');
  assert.ok(!titles.includes('备份之后才写的书'), '备份之后新增的书应被覆盖掉');
  assert.equal(
    core.readFileFrom({ bookId: keep.id, group: '正文', name: '第1章.md' }),
    '备份里的正文内容',
    '书稿正文应一并恢复',
  );
  // 备份里 Key 已被脱敏：恢复后是 ***，不是导出时的旧 Key，也不是备份后的新 Key
  assert.equal(db.one(`SELECT value FROM settings WHERE key='channel_key__ch1'`).value, '***');
  assert.equal(backup.readRestoreState().armed, null, '排队标记应被消费掉');

  // 5) 再次调用不应重复应用
  assert.equal(backup.applyArmedRestore().applied, false);
  fs.rmSync(exported.path, { force: true });
});

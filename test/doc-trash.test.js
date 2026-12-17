'use strict';

// 文档项目回收站。
//
// 背景：书籍有回收站（软删除可恢复），文档项目却是硬删除——deleteProject
// 一次性 DELETE 8 张表，误点一下整份稿子、素材、版本历史、评审记录全没。
// 现在与书一致：deleteProject = 软删除（打 deleted_at），
// 列表与 getProject 都过滤掉；恢复去 /trash，彻底删除走 purgeProject。
//
// 钉死的安全边界：**只有回收站里的项目才允许彻底删除**。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-doctrash-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
db.open(path.join(__dirname, '..', 'data', 'writerx.seed.db'));

const docEngine = require('../lib/doc-engine');
const trashPage = require('../lib/trash-page');

after(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const count = (where, ...args) => Number((db.one(`SELECT COUNT(*) AS n FROM doc_sections WHERE ${where}`, ...args) || {}).n || 0);

test('删除是软删除：行还在、列表看不见、回收站看得见', () => {
  const project = docEngine.createProject({ title: '文档软删除', docType: 'report', mode: 'co' });
  const before = docEngine.listProjects().length;

  docEngine.deleteProject(project.id);

  const row = db.one('SELECT id, deleted_at FROM doc_projects WHERE id=?', project.id);
  assert.ok(row, '行必须还在——删了就没法恢复');
  assert.ok(row.deleted_at, 'deleted_at 要打上时间戳');
  assert.equal(docEngine.listProjects().length, before - 1, '工作台列表不该再出现它');
  assert.equal(docEngine.getProject(project.id), null, 'getProject 也不该返回已删除的项目');
  assert.ok(docEngine.listTrashProjects().some((item) => item.id === project.id), '回收站要能看见它');
});

test('恢复：项目回到列表，getProject 重新拿得到', () => {
  const project = docEngine.createProject({ title: '文档恢复', docType: 'report', mode: 'co' });
  docEngine.deleteProject(project.id);
  docEngine.restoreProject(project.id);

  assert.equal(db.one('SELECT deleted_at FROM doc_projects WHERE id=?', project.id).deleted_at, null);
  assert.ok(docEngine.listProjects().some((item) => item.id === project.id));
  assert.ok(docEngine.getProject(project.id), '恢复后完整可读');
});

test('软删除保留全部关联数据，恢复后小节与素材都还在', () => {
  const project = docEngine.createProject({ title: '保留关联', docType: 'report', mode: 'co' });
  const sectionCount = project.sections.length;
  docEngine.saveSectionContent(project.id, 1, '第一节的正文内容。', 'manual');
  docEngine.addMaterial({ projectId: project.id, title: '素材', kind: 'data', content: '内容'.repeat(50) });

  docEngine.deleteProject(project.id);

  assert.equal(count('project_id=?', project.id), sectionCount, '小节还在');
  const materials = Number(db.one('SELECT COUNT(*) AS n FROM doc_materials WHERE project_id=?', project.id).n || 0);
  assert.equal(materials, 1, '素材还在');

  docEngine.restoreProject(project.id);
  assert.equal(docEngine.getProject(project.id).sections[0].content, '第一节的正文内容。', '正文原样恢复');
});

test('彻底删除：只删回收站里的项目，且不留孤儿行', () => {
  const project = docEngine.createProject({ title: '文档彻底删除', docType: 'report', mode: 'co' });
  docEngine.saveSectionContent(project.id, 1, '要被彻底删掉的正文。', 'manual');
  docEngine.addMaterial({ projectId: project.id, title: '素材', kind: 'data', content: '内容'.repeat(50) });
  docEngine.deleteProject(project.id);

  docEngine.purgeProject(project.id);

  assert.equal(db.one('SELECT id FROM doc_projects WHERE id=?', project.id), undefined, '项目行要删掉');
  assert.equal(count('project_id=?', project.id), 0, '小节要清掉');
  const versions = Number(db.one('SELECT COUNT(*) AS n FROM doc_section_versions WHERE project_id=?', project.id).n || 0);
  assert.equal(versions, 0, '版本历史要清掉');
  const materials = Number(db.one('SELECT COUNT(*) AS n FROM doc_materials WHERE project_id=?', project.id).n || 0);
  assert.equal(materials, 0, '素材要清掉');
});

test('安全边界：在用的项目不许彻底删除', () => {
  const project = docEngine.createProject({ title: '在用文档保护', docType: 'report', mode: 'co' });
  assert.throws(() => docEngine.purgeProject(project.id), /不在回收站/);
  assert.ok(db.one('SELECT id FROM doc_projects WHERE id=?', project.id), '项目必须还在');
});

test('安全边界：空 id / 不存在的 id 都拒绝', () => {
  assert.throws(() => docEngine.purgeProject(''), /缺少 projectId/);
  assert.throws(() => docEngine.purgeProject('不存在的id'), /不在回收站/);
  assert.throws(() => docEngine.restoreProject('不存在的id'), /不在回收站/);
});

test('回收站页面同时列出书籍与文档，文档有独立的恢复与彻底删除入口', () => {
  docEngine.deleteProject(docEngine.createProject({ title: '页面-回收站里的文档', docType: 'report', mode: 'co' }).id);
  const live = docEngine.createProject({ title: '页面-在用的文档', docType: 'report', mode: 'co' });

  const html = trashPage.renderTrash({ csrf: 'tok' });
  assert.ok(html.includes('页面-回收站里的文档'), '文档要列出来');
  assert.ok(!html.includes('页面-在用的文档'), '在用的文档不出现');
  assert.ok(html.includes('/trash/doc/restore') && html.includes('/trash/doc/confirm'),
    '文档的恢复与彻底删除入口都要有');
  assert.ok(live.id);
});

test('文档确认页：列出将删除的内容并明确不可恢复', () => {
  const project = docEngine.createProject({ title: '文档确认页', docType: 'report', mode: 'co' });
  docEngine.deleteProject(project.id);
  const html = trashPage.renderDocConfirm({ csrf: 'tok', projectId: project.id });
  assert.ok(html.includes('文档确认页'));
  assert.ok(html.includes('无法恢复'), '必须写清不可逆');
  assert.ok(html.includes('/trash/doc/purge'), '要有真正执行删除的表单');
});

test('文档确认页：不在回收站时给「找不到」，不给删除按钮', () => {
  const project = docEngine.createProject({ title: '不在回收站的文档', docType: 'report', mode: 'co' });
  const html = trashPage.renderDocConfirm({ csrf: 'tok', projectId: project.id });
  assert.ok(html.includes('找不到这份文档'));
  assert.ok(!html.includes('/trash/doc/purge'));
});

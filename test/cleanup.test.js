'use strict';

// 删除路径的数据清理：审计里发现「删了项目/书，关联数据全留着」，
// 而且 review_opinions.raw 存的是模型完整原文——删得越多库越大。
// 这里逐表钉住，避免以后新增表又漏。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-cleanup-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
db.open(path.join(__dirname, '..', 'data', 'writerx.seed.db'));

const docEngine = require('../lib/doc-engine');
const core = require('../lib/handlers-core');
const review = require('../lib/review-engine');

after(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const count = (table, where = '', ...args) => Number(
  (db.q(`SELECT COUNT(*) AS c FROM ${table}${where ? ' WHERE ' + where : ''}`, ...args)[0] || {}).c || 0,
);

function seedRound(workbench, workId) {
  const stamp = Date.now();
  db.run(`INSERT INTO review_rounds(id,workbench,work_id,section_idx,status,created_at) VALUES(?,?,?,1,'done',?)`,
    `r-${workId}`, workbench, workId, stamp);
  db.run(`INSERT INTO review_opinions(id,round_id,reviewer_id,reviewer_name) VALUES(?,?,'x','甲')`,
    `o-${workId}`, `r-${workId}`);
  db.run(`INSERT INTO review_decisions(id,round_id,kind,text) VALUES(?,?,'single','x')`,
    `d-${workId}`, `r-${workId}`);
}

test('删文档项目：素材 / 数据表 / 评审轮次与意见一并清理', () => {
  const project = docEngine.createProject({ title: '清理验证', docType: 'report', mode: 'co' });
  docEngine.addMaterial({ projectId: project.id, title: '素材', kind: 'data', content: '内容'.repeat(50) });
  const stamp = Date.now();
  db.run(`INSERT INTO doc_datasets(id,project_id,name,content,created_at,updated_at) VALUES('ds1',?,'表','a,b',?,?)`,
    project.id, stamp, stamp);
  seedRound('doc', project.id);

  assert.equal(count('doc_materials', 'project_id=?', project.id), 1);
  assert.equal(count('doc_datasets', 'project_id=?', project.id), 1);
  assert.equal(count('review_rounds', 'work_id=?', project.id), 1);
  assert.equal(count('review_opinions', 'round_id=?', `r-${project.id}`), 1);

  // 删除先软删进回收站：素材/数据表/评审记录都保留，可恢复；
  // 彻底删除（purgeProject）才真正清干净。
  docEngine.deleteProject(project.id);
  assert.equal(count('doc_materials', 'project_id=?', project.id), 1, '软删除不碰关联数据');
  docEngine.purgeProject(project.id);

  assert.equal(count('doc_materials', 'project_id=?', project.id), 0, '素材要删');
  assert.equal(count('doc_datasets', 'project_id=?', project.id), 0, '数据表要删');
  assert.equal(count('review_rounds', 'work_id=?', project.id), 0, '评审轮次要删');
  assert.equal(count('review_opinions', 'round_id=?', `r-${project.id}`), 0, '评审意见要删');
  assert.equal(count('review_decisions', 'round_id=?', `r-${project.id}`), 0, '采纳记录要删');
});

test('彻底删小说：章节计划/摘要/规则/运行记录/评审数据一并清理', () => {
  const book = core.createBook({ title: '清理验证书' });
  const stamp = Date.now();
  db.run(`INSERT INTO chapter_plans(book_id,chapter_num,content,updated_at) VALUES(?,1,'{}',?)`, book.id, stamp);
  db.run(`INSERT INTO chapter_summaries(book_id,chapter_num,title,content,updated_at) VALUES(?,1,'t','x',?)`, book.id, stamp);
  db.run(`INSERT INTO world_rules(book_id,rule_key,content,updated_at) VALUES(?,'k','r',?)`, book.id, stamp);
  db.run(`INSERT INTO generation_runs(id,book_id,status,from_chapter,to_chapter,created_at,updated_at)
          VALUES(?,?,'done',1,1,?,?)`, `g-${book.id}`, book.id, stamp, stamp);
  db.run(`INSERT INTO chapter_runs(run_id,book_id,chapter_num,status,created_at,updated_at)
          VALUES(?,?,1,'done',?,?)`, `g-${book.id}`, book.id, stamp, stamp);
  seedRound('novel', book.id);

  assert.equal(count('chapter_plans', 'book_id=?', book.id), 1);
  assert.equal(count('generation_runs', 'book_id=?', book.id), 1);
  assert.equal(count('review_rounds', 'work_id=?', book.id), 1);

  core.deleteBook({ bookId: book.id });
  core.clearTrash();

  for (const table of ['chapter_plans', 'chapter_summaries', 'world_rules', 'generation_runs', 'chapter_runs']) {
    assert.equal(count(table, 'book_id=?', book.id), 0, `${table} 要删干净`);
  }
  assert.equal(count('review_rounds', 'work_id=?', book.id), 0, '评审轮次要删');
  assert.equal(count('review_opinions', 'round_id=?', `r-${book.id}`), 0, '评审意见要删');
  assert.equal(count('books', 'id=?', book.id), 0, '书本身要删');
});

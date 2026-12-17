'use strict';

// 导入已有稿件：把 .md/.txt/.docx 草稿变成可继续编辑/评审/导出的文档项目。
//
// 钉住的行为：
//   1. 按标题（# / 中文序号）切分小节，正文进各节 content 并标为 done；
//   2. 识别不出标题时整份作为一节「正文」，不丢内容；
//   3. 单标题中文序号不误切（编号列表不会被拆碎）；
//   4. .docx 走 docx-probe 还原标题层级；
//   5. 导入后可直接继续生成、导出 Markdown/Word；
//   6. 页面 /docs 有「导入已有稿件」入口，/docs/import 带 CSRF 校验。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-import-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
db.open(path.join(__dirname, '..', 'data', 'writerx.seed.db'));

const docEngine = require('../lib/doc-engine');
const docsPage = require('../lib/docs-page');
const docImport = require('../lib/doc-import');

const TOKEN = 'test-csrf-token';
let server = null;
let baseUrl = '';

before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    docImport.handleImport(req, res, u.pathname, TOKEN).then(async (handled) => {
      if (handled || res.writableEnded) return;
      const done = await docsPage.handleDocs(req, res, u.pathname, TOKEN);
      if (!done && !res.writableEnded) { res.writeHead(404); res.end('nf'); }
    }).catch((error) => { if (!res.writableEnded) { res.writeHead(500); res.end(String(error.message)); } });
  });
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
  await new Promise((resolve) => server.close(resolve));
});

test('切分：Markdown 标题按层级切成小节，正文进入各节', () => {
  const md = '# 一、项目背景\n背景第一段。\n\n# 二、建设内容\n建设第一段。\n## 2.1 子项\n子项正文。';
  const sections = docImport.splitManuscript(md);
  assert.deepEqual(sections.map((s) => [s.level, s.title]), [
    [1, '一、项目背景'], [1, '二、建设内容'], [2, '2.1 子项'],
  ]);
  assert.equal(sections[0].content, '背景第一段。');
  assert.equal(sections[2].content, '子项正文。');
});

test('切分：识别不出标题时整份作为一节「正文」，不丢内容', () => {
  const text = '这是一段没有任何标题的纯文本稿件，用来验证识别不出标题时整份作为一节正文保留下来，一字都不能丢。';
  const sections = docImport.splitManuscript(text);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].title, '正文');
  assert.equal(sections[0].content, text);
});

test('切分：中文序号标题可切分，但只有一段编号时不误切', () => {
  const multi = '一、项目背景\n背景内容。\n\n二、建设内容\n建设内容。';
  const sections = docImport.splitManuscript(multi);
  assert.deepEqual(sections.map((s) => s.title), ['项目背景', '建设内容']);

  // 全文只有一个「一、」开头的句子 + 编号列表：不该当成结构切碎
  const listOnly = '一、先做需求调研\n1. 访谈\n2. 问卷\n3. 竞品分析\n4. 原型';
  const one = docImport.splitManuscript(listOnly);
  assert.equal(one.length, 1, '只有一个中文序号标题时不能误切');
  assert.ok(one[0].content.includes('竞品分析'));
});

test('导入：生成项目，各节正文入库并标为 done，可导出 Markdown', () => {
  const md = '# 一、执行摘要\n这是执行摘要的正文内容。\n\n# 二、市场分析\n这是市场分析的正文内容。';
  const result = docImport.importManuscript({ title: '导入的报告', docType: 'report', mode: 'co', text: md });
  assert.equal(result.sections, 2);
  assert.ok(result.chars > 20);

  const project = docEngine.getProject(result.id);
  assert.equal(project.title, '导入的报告');
  assert.equal(project.sections.length, 2);
  assert.equal(project.sections[0].status, 'done');
  assert.equal(project.sections[0].content, '这是执行摘要的正文内容。');
  assert.equal(project.sections[1].title, '二、市场分析');

  const assembled = docEngine.assembleMarkdown(result.id);
  assert.ok(assembled.markdown.includes('这是市场分析的正文内容。'));
});

test('导入：docx 文件经 docx-probe 还原标题层级', () => {
  const { buildDocx } = require('../lib/docx-export');
  const buffer = buildDocx({
    title: '从 Word 导入的草稿',
    sections: [
      { level: 1, title: '引言', content: '这是引言的正文段落，用来验证导入后能还原标题层级。' },
      { level: 1, title: '研究方法', content: '这是研究方法的正文段落，同样需要足够长度以被识别为正文。' },
    ],
  });
  const result = docImport.importManuscript({
    title: 'Word 导入测试', docType: 'report', mode: 'co',
    docxBase64: buffer.toString('base64'),
  });
  assert.equal(result.fromDocx, true);
  assert.ok(result.sections >= 2, '应至少切出两个小节');
  const project = docEngine.getProject(result.id);
  const titles = project.sections.map((s) => s.title);
  assert.ok(titles.some((t) => t.includes('引言')), `标题应含「引言」，实际：${titles.join(' / ')}`);
  assert.ok(titles.some((t) => t.includes('研究方法')));
  assert.ok(project.sections.some((s) => s.content.includes('研究方法的正文段落')));
});

test('导入：空内容与非法 docx 都给可读错误', () => {
  assert.throws(() => docImport.importManuscript({ title: '空', text: '   ' }), /没有可导入的内容/);
  assert.throws(() => docImport.importManuscript({ title: '坏', docxBase64: Buffer.from('不是zip').toString('base64') }), /docx|ZIP/);
});

test('页面：/docs 有导入入口；/docs/import 表单带 CSRF，POST 成功 303 到工作台', async () => {
  const list = await fetch(`${baseUrl}/docs`);
  assert.equal(list.status, 200);
  const listHtml = await list.text();
  assert.ok(listHtml.includes('/docs/import'), '左栏要有「导入已有稿件」入口');

  const page = await fetch(`${baseUrl}/docs/import`);
  assert.equal(page.status, 200);
  const pageHtml = await page.text();
  assert.ok(pageHtml.includes('导入已有稿件'));
  assert.ok(pageHtml.includes(`name="csrf" value="${TOKEN}"`));

  // 坏 CSRF 被拒
  const bad = await fetch(`${baseUrl}/docs/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: 'wrong', text: '# 标题\n正文' }).toString(),
  });
  assert.equal(bad.status, 403);

  // 正常导入 → 303 到工作台
  const ok = await fetch(`${baseUrl}/docs/import`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf: TOKEN, title: '路由导入测试', docType: 'report', mode: 'co',
      text: '# 一、背景\n背景正文。\n\n# 二、方案\n方案正文。',
    }).toString(),
  });
  assert.equal(ok.status, 303);
  const id = new URL(ok.headers.get('location'), baseUrl).searchParams.get('id');
  assert.ok(id, '跳转地址要带项目 id');
  const workspace = await fetch(`${baseUrl}/docs?id=${id}`);
  assert.equal(workspace.status, 200);
  const wsHtml = await workspace.text();
  assert.match(wsHtml, /路由导入测试/);
  assert.match(wsHtml, /背景正文/);
});

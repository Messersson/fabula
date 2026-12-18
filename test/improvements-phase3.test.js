'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-imp3-'));
process.env.FABULA_DATA_DIR = tmpDir;

const db = require('../lib/db');
db.open();

const llm = require('../lib/llm');
const gateway = require('../lib/model-gateway');
const gatewayPage = require('../lib/gateway-page');
const webSearch = require('../lib/web-search');
const docXlsx = require('../lib/doc-xlsx');
const docEngine = require('../lib/doc-engine');
const docsPage = require('../lib/docs-page');
const hybridRelay = require('../lib/hybrid-relay');
const novelGen = require('../lib/novel-generate');
const core = require('../lib/handlers-core');
const orch = require('../lib/longform-orchestrator');
const reviewEngine = require('../lib/review-engine');
const reviewPage = require('../lib/review-page');
const reviewExtras = require('../lib/review-extras');
const backup = require('../lib/backup');
const trashPage = require('../lib/trash-page');
const { makeZip } = require('../lib/zip');

const TOKEN = 'test-csrf-token-phase3';

db.run(`INSERT INTO settings(key,value) VALUES('channels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  JSON.stringify([
    { id: 'ch_plan', label: '规划渠道', baseUrl: 'http://127.0.0.1:9/v1', model: 'plan-model', models: ['plan-model'] },
    { id: 'ch_draft', label: '写作渠道', baseUrl: 'http://127.0.0.1:10/v1', model: 'draft-model', models: ['draft-model'] },
    { id: 'ch_backup', label: '备用渠道', baseUrl: 'http://127.0.0.1:11/v1', model: 'backup-model', models: ['backup-model'] },
  ]));
db.run(`INSERT INTO settings(key,value) VALUES('active_channel','ch_draft') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
db.run(`INSERT INTO settings(key,value) VALUES('channel_key__ch_plan','sk-p') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
db.run(`INSERT INTO settings(key,value) VALUES('channel_key__ch_draft','sk-d') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
db.run(`INSERT INTO settings(key,value) VALUES('channel_key__ch_backup','sk-b') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);

async function runHandler(handler, { method = 'GET', url = '/', body = '' } = {}) {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const handled = await handler(req, res, u.pathname, TOKEN);
    if (!handled && !res.writableEnded) { res.writeHead(404); res.end('not found'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const resp = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      redirect: 'manual',
      headers: method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
      body: method === 'POST' ? body : undefined,
    });
    return {
      status: resp.status,
      location: resp.headers.get('location') || '',
      contentType: resp.headers.get('content-type') || '',
      text: await resp.text(),
    };
  } finally {
    try { server.closeAllConnections(); } catch { /* ignore */ }
    server.close();
  }
}

test.after(() => {
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// 1. ModelGateway：按角色路由 + 主备自动故障切换 + 费用账本 + /gateway 页面
test('ModelGateway 支持按角色路由、429/5xx 主备切换、费用账本与 /gateway 页面', async () => {
  gateway.saveGatewayConfig({
    roles: { plan: 'ch_plan', draft: 'ch_draft' },
    failover: ['ch_backup'],
    prices: { ch_draft: { inputPerM: 2, outputPerM: 8 }, ch_backup: { inputPerM: 1, outputPerM: 4 } },
    enableFailover: true,
  });

  assert.equal(llm.activeChannel('plan').id, 'ch_plan');
  assert.equal(llm.activeChannel('draft').id, 'ch_draft');
  const candidates = gateway.resolveCandidates('plan').map((c) => c.id);
  assert.deepEqual(candidates, ['ch_plan', 'ch_draft', 'ch_backup']);

  // 真实 HTTP 桩：ch_plan 返回 429，自动切换到 ch_draft（或 ch_backup）成功返回
  const failSrv = http.createServer((req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'rate limit' } }));
  });
  const okSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: '备选渠道返回成功' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 500, completion_tokens: 250 },
    }));
  });
  await new Promise((r) => failSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => okSrv.listen(0, '127.0.0.1', r));
  try {
    const pFail = failSrv.address().port;
    const pOk = okSrv.address().port;
    db.run(`INSERT INTO settings(key,value) VALUES('channels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      JSON.stringify([
        { id: 'ch_plan', label: '规划渠道', baseUrl: `http://127.0.0.1:${pFail}/v1`, model: 'plan-model', models: ['plan-model'] },
        { id: 'ch_draft', label: '写作渠道', baseUrl: `http://127.0.0.1:${pOk}/v1`, model: 'draft-model', models: ['draft-model'] },
        { id: 'ch_backup', label: '备用渠道', baseUrl: `http://127.0.0.1:${pOk}/v1`, model: 'backup-model', models: ['backup-model'] },
      ]));

    const text = await llm.chatOnce({
      capability: 'plan',
      failover: true,
      messages: [{ role: 'user', content: '测试故障切换' }],
      maxTokens: 100,
    });
    assert.equal(text, '备选渠道返回成功');

    const summary = gateway.usageSummary({ days: 7 });
    assert.ok(summary.totalCalls >= 2);
    assert.ok(summary.totalTokens >= 750);
    assert.ok(summary.totalCostYuan > 0);

    const page = await runHandler(gatewayPage.handleGateway, { method: 'GET', url: '/gateway' });
    assert.equal(page.status, 200);
    assert.match(page.text, /模型网关、联网搜索与费用账本/);
    assert.match(page.text, /备选渠道|规划渠道/);
  } finally {
    failSrv.close();
    okSrv.close();
  }
});

// 2. 可选联网搜索（默认离线，配置 SearXNG 后可检索并格式化）
test('联网搜索默认关闭，配置 SearXNG 后返回结构化结果', async () => {
  assert.equal(webSearch.isConfigured(), false);
  const offRes = await webSearch.searchWeb('人工智能');
  assert.equal(offRes.enabled, false);

  const searx = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      results: [
        { title: '行业白皮书', url: 'https://example.com/report', content: '2026年市场规模突破千亿' },
      ],
    }));
  });
  await new Promise((r) => searx.listen(0, '127.0.0.1', r));
  try {
    webSearch.saveSearchConfig({ provider: 'searxng', endpoint: `http://127.0.0.1:${searx.address().port}`, maxResults: 3 });
    assert.equal(webSearch.isConfigured(), true);
    const hit = await webSearch.searchWeb('市场规模');
    assert.equal(hit.enabled, true);
    assert.equal(hit.results.length, 1);
    const formatted = webSearch.formatSearchContext(hit.results);
    assert.match(formatted, /\[W1\] 行业白皮书/);
    assert.match(formatted, /https:\/\/example\.com\/report/);
  } finally {
    webSearch.saveSearchConfig({ provider: 'off' });
    searx.close();
  }
});

// 3. .xlsx 解析 + 图表手工编辑 + 自包含打印版 HTML 导出
test('文档支持 .xlsx 导入数据表、手工修改图表数据、导出自包含打印 HTML', async () => {
  const xlsxBuf = makeZip([
    {
      name: 'xl/sharedStrings.xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><sst><si><t>年份</t></si><si><t>营收</t></si><si><t>2025</t></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>'
        + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
        + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>128.5</v></c></row>'
        + '</sheetData></worksheet>',
    },
  ]);
  const csv = docXlsx.parseXlsxToCsv(xlsxBuf);
  assert.equal(csv, '年份,营收\n2025,128.5');

  const proj = docEngine.createProject({
    title: '图表与打印导出验证',
    docType: 'custom',
    mode: 'co',
    brief: '测试图表与打印',
    sections: [{ title: '数据分析', brief: '展示营收趋势', minChars: 60 }],
  });
  docEngine.saveSectionContent(proj.id, 1, '如下图所示，近年营收保持稳健增长。\n\n【图1：年度营收】\n\n整体表现良好，具备持续扩张基础。', 'manual');
  db.run(`UPDATE doc_sections SET figures_json=? WHERE project_id=? AND idx=1`,
    JSON.stringify([{ no: 1, type: 'bar', title: '年度营收', unit: '亿元', categories: ['2024', '2025'], series: [{ name: '营收', values: [100, 128] }] }]),
    proj.id);

  // 通过 /docs/figure/edit 修改为折线图与新数据
  const figRes = await runHandler(docsPage.handleDocs, {
    method: 'POST',
    url: '/docs/figure/edit',
    body: new URLSearchParams({
      csrf: TOKEN, projectId: proj.id, s: '1', no: '1', type: 'line', title: '三年营收趋势', unit: '亿元',
      categories: '2024, 2025, 2026', series: '营收: 100, 128, 165',
    }).toString(),
  });
  assert.equal(figRes.status, 303);
  const updatedFig = docEngine.getProject(proj.id).sections[0].figures[0];
  assert.equal(updatedFig.type, 'line');
  assert.equal(updatedFig.title, '三年营收趋势');
  assert.deepEqual(updatedFig.series[0].values, [100, 128, 165]);

  // 打印友好 HTML 导出包含内嵌 SVG 与 @media print
  const printRes = await runHandler(docsPage.handleDocs, {
    method: 'GET',
    url: `/docs/project/${encodeURIComponent(proj.id)}/print`,
  });
  assert.equal(printRes.status, 200);
  assert.match(printRes.text, /@media print/);
  assert.match(printRes.text, /<svg/);
  assert.match(printRes.text, /三年营收趋势/);
});

// 4. 共创 ↔ 全托管混合接力（定调样稿注入 + 人工交棒章暂停）
test('混合接力：定调样稿自动注入提示词，到达人工交棒章前自动暂停', async () => {
  const book = core.createBook({ title: '接力验证书', genre: '悬疑' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '世界观.md', content: '民国江南雨巷悬疑背景。' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '人物库.md', content: '## 顾清\n- 身份：法医' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '剧情大纲.md', content: '第1-3章围绕雨巷密案展开。' });
  core.writeFileTo({ bookId: book.id, group: '正文', name: '第1章.md', content: '# 第1章 雨夜来客\n\n青瓦屋檐滴水如线，顾清擦亮铜灯，在解剖台前停住脚步。' });
  for (let n = 2; n <= 3; n += 1) {
    core.writeFileTo({
      bookId: book.id, group: '细纲', name: `细纲_第${n}章.md`,
      content: JSON.stringify({
        title: `第${n}章 迷局${n}`, goal: '推进调查', conflict: '线索中断', hook: '新嫌疑人现身',
        scenes: [{ title: '调查', summary: '排查物证' }, { title: '对质', summary: '询问证人' }],
      }),
    });
  }

  hybridRelay.saveRelayConfig(book.id, {
    styleAnchorChapters: [1],
    handoffChapters: [3],
  });

  const seenSys = [];
  const origStream = llm.chatCompletion;
  const origChatOnce = llm.chatOnce;
  llm.chatOnce = async () => JSON.stringify({
    arcPlan: { chapters: [1, 2, 3].map((n) => ({ n, title: `第${n}章 迷局${n}`, summary: '推进案件调查。' })) },
  });
  llm.chatCompletion = async function* ({ messages }) {
    seenSys.push(messages[0].content);
    yield {
      type: 'delta',
      text: '# 第2章 迷局2\n\n' + '晨雾还未散尽，顾清带着物证箱穿过狭窄石巷，敲开了老药铺厚重的木门。掌柜隔着柜台打量来客，手指在算盘珠上轻轻一顿，随后低声交代了昨夜药铺后门听到的脚步声与车辙方向。'.repeat(4) + '话音未落，巷口忽然响起一阵急促哨声。',
    };
    yield { type: 'meta', usage: { prompt_tokens: 80, completion_tokens: 160 }, finishReason: 'stop' };
  };
  try {
    const res = await novelGen.batchGenerateBodies({
      bookId: book.id, fromChapter: 1, toChapter: 3, totalChapters: 3, chapterWords: 220,
      reviewMode: 'local', retryBaseDelayMs: 10,
    }, { send: () => {} });

    assert.equal(res.created.length, 1, '第1章已有跳过，第2章写完，第3章到达交棒点暂停');
    assert.equal(res.created[0].n, 2);
    assert.equal(res.runStatus, 'paused_checkpoint');
    assert.match(res.stopReason, /第 3 章人工交棒点/);
    assert.ok(seenSys[0].includes('本书共创定调样稿') && seenSys[0].includes('顾清擦亮铜灯'), '第2章应自动注入第1章定调样稿');
  } finally {
    llm.chatCompletion = origStream;
    llm.chatOnce = origChatOnce;
  }
});

// 5. 评审 Skill 版本回滚 + 多轮收敛趋势图
test('评审 Skill 编辑保存自动留存版本并支持一键回滚，多轮评审生成 SVG 收敛趋势图', async () => {
  const sk = reviewEngine.saveSkill({
    name: '初版逻辑审稿',
    kind: 'focus',
    appliesTo: 'doc:paper',
    body: '第一版规则：重点核查实验对照组设计与样本量说明是否充分。',
  });
  reviewEngine.saveSkill({
    id: sk.id,
    name: '二版逻辑审稿',
    kind: 'focus',
    appliesTo: 'doc:paper',
    body: '第二版规则：不仅看对照组，还要核查稳健性检验与安慰剂检验是否完备。',
  });
  const versions = reviewEngine.listSkillVersions(sk.id);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].name, '初版逻辑审稿');

  const rbRes = await runHandler(reviewPage.handleReview, {
    method: 'POST',
    url: '/review/skill/rollback',
    body: new URLSearchParams({ csrf: TOKEN, workbench: 'doc', skillId: sk.id, versionId: String(versions[0].id) }).toString(),
  });
  assert.equal(rbRes.status, 303);
  assert.equal(reviewEngine.getSkill(sk.id).name, '初版逻辑审稿');

  const svg = reviewExtras.renderTrendChartSvg([
    { roundNo: 1, status: 'done', score: 68, report: { issueCount: 5 } },
    { roundNo: 2, status: 'done', score: 84, report: { issueCount: 1 } },
  ], (v) => String(v));
  assert.match(svg, /<svg/);
  assert.match(svg, /<polyline/);
  assert.match(svg, /68 \(5问\)/);
  assert.match(svg, /84 \(1问\)/);
});

// 6. 定时自动快照（带滚动清理）+ 一键清空回收站
test('定时自动快照可生成并按 keep 滚动清理旧快照，回收站支持一键清空', async () => {
  const snap1 = backup.runAutoBackup({ keep: 2 });
  assert.ok(fs.existsSync(snap1.path));
  backup.saveAutoBackupConfig({ enabled: true, intervalHours: 12, keep: 2 });
  assert.equal(backup.getAutoBackupConfig().enabled, true);

  const bk = core.createBook({ title: '待清空小说', genre: '科幻' });
  core.deleteBook({ bookId: bk.id });
  const doc = docEngine.createProject({ title: '待清空文档', docType: 'custom', mode: 'co', brief: 'x', sections: [{ title: '一', brief: '' }] });
  docEngine.deleteProject(doc.id);

  const htmlBefore = trashPage.renderTrash({ csrf: TOKEN });
  assert.match(htmlBefore, /一键清空回收站/);

  const emptyRes = await runHandler(trashPage.handleTrash, {
    method: 'POST',
    url: '/trash/empty',
    body: new URLSearchParams({ csrf: TOKEN }).toString(),
  });
  assert.equal(emptyRes.status, 303);
  assert.match(emptyRes.location, /ok=emptied&b=1&d=1/);
});

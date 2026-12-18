'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-imp2-'));
process.env.FABULA_DATA_DIR = tmpDir;

const db = require('../lib/db');
db.open();

const llm = require('../lib/llm');
const core = require('../lib/handlers-core');
const mis = require('../lib/handlers-misc');
const novelGen = require('../lib/novel-generate');
const auditFeedback = require('../lib/novel-audit-feedback');
const selfHeal = require('../lib/novel-self-heal');
const quality = require('../lib/quality-gate');
const orch = require('../lib/longform-orchestrator');
const statusPage = require('../lib/status-page');
const docEngine = require('../lib/doc-engine');
const docsPage = require('../lib/docs-page');
const outlineOps = require('../lib/doc-outline-ops');
const novelExport = require('../lib/novel-export');
const biblePage = require('../lib/bible-page');
const { parseZip } = require('../lib/zip');

const TOKEN = 'test-csrf-token-phase2';

db.run(`INSERT INTO settings(key,value) VALUES('channels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  JSON.stringify([{ id: 'ch_main', label: '主渠道', baseUrl: 'http://127.0.0.1:9/v1', model: 'model-main', models: ['model-main'] }]));
db.run(`INSERT INTO settings(key,value) VALUES('active_channel','ch_main') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
db.run(`INSERT INTO settings(key,value) VALUES('channel_key__ch_main','sk-main') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);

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
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      status: resp.status,
      location: resp.headers.get('location') || '',
      contentType: resp.headers.get('content-type') || '',
      text: buf.toString('utf-8'),
      buffer: buf,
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

// 1. 小说一致性审计回流闭环
test('一致性审计告警与超期未回收伏笔自动回流为提示词，已回收伏笔不再提醒', () => {
  const book = core.createBook({ title: '回流验证书', genre: '玄幻' });
  db.run(`INSERT INTO consistency_audits(book_id, scope, from_chapter, to_chapter, verdict, issues_json, metrics_json, created_at)
          VALUES(?,?,?,?,?,?,?,?)`,
    book.id, 'window', 1, 10, 'warn',
    JSON.stringify([{ code: 'missing_core', severity: 'warn', message: '核心人物「林墨」已连续 8 章未出场' }]),
    '{}', Date.now());
  db.run(`INSERT INTO story_states(book_id, kind, state_key, value, chapter_num, updated_at)
          VALUES(?,'thread',?,?,?,?)`,
    book.id, '黑匣子血书', JSON.stringify({ text: '黑匣子里的半张血书去向不明', status: 'open' }), 2, Date.now());
  db.run(`INSERT INTO story_states(book_id, kind, state_key, value, chapter_num, updated_at)
          VALUES(?,'thread',?,?,?,?)`,
    book.id, '旧玉佩', JSON.stringify({ text: '旧玉佩来历已揭晓', status: 'resolved' }), 1, Date.now());

  const planHint = auditFeedback.auditFeedbackPrompt(book.id, { upToChapter: 20, forPlan: true });
  assert.match(planHint, /核心人物「林墨」已连续 8 章未出场/);
  assert.match(planHint, /黑匣子里的半张血书/);
  assert.doesNotMatch(planHint, /旧玉佩/, '已回收伏笔不应再进入回流提醒');
});

// 2. 小说全托管轻度门禁缺陷局部自愈
test('小说轻度门禁缺陷（围栏/自述/AI套话）通过局部自愈修复，严重结构缺陷不绕过重写', async () => {
  const cleanProse = '夜色沉入江面，沈砚提着旧灯笼走过石桥。远处茶棚里飘出炭火味，老板娘掀开布帘打量他一眼，低声道：“这么晚还赶路，前面渡口早就封了。”沈砚没有答话，只从袖中摸出半块铜牌按在桌上，木桌发出一声闷响。老板娘脸色微变，转身吹灭了油灯。'.repeat(5);

  // 场景 A：确定性清理（围栏 + 模型自述 + 多余标题）零模型调用自愈
  const dirty = '以下是为你生成的正文：\n```markdown\n# 第一章 渡口\n' + cleanProse + '\n## 小标题\n末尾补充一句收束。\n```\n本章完';
  const g0 = quality.runLocalGate({ body: dirty, targetWords: 400 });
  assert.equal(g0.passed, false);
  assert.equal(selfHeal.isSelfHealable(g0), true);
  const resDet = await selfHeal.trySelfHeal({ body: dirty, gate: g0, targetWords: 400 });
  assert.equal(resDet.healed, true);
  assert.equal(resDet.method, 'deterministic');

  // 场景 B：AI 套话超标（>=4 处）→ 一次轻量定向修补自愈
  const clicheBody = cleanProse + '他嘴角勾起冷笑，眼中闪过一丝寒意，空气仿佛凝固，他心中一凛，缓缓开口道：“走吧。”';
  const gCliche = quality.runLocalGate({ body: clicheBody, targetWords: 400 });
  assert.equal(gCliche.passed, false);
  assert.equal(selfHeal.isSelfHealable(gCliche), true);
  const origChatOnce = llm.chatOnce;
  let called = 0;
  llm.chatOnce = async () => { called += 1; return cleanProse + '他收起笑意，抬手合上窗棂，转身步入雨幕。'; };
  try {
    const resTarget = await selfHeal.trySelfHeal({
      body: clicheBody, gate: gCliche, chn: { baseUrl: 'http://127.0.0.1:9/v1', key: 'k', model: 'm' },
      model: 'm', targetWords: 400,
    });
    assert.equal(resTarget.healed, true);
    assert.equal(resTarget.method, 'targeted');
    assert.equal(called, 1);
  } finally {
    llm.chatOnce = origChatOnce;
  }

  // 场景 C：篇幅严重不足属于不可局部自愈的硬缺陷，应交由外层重试
  const gShort = quality.runLocalGate({ body: '太短了。', targetWords: 2000 });
  assert.equal(selfHeal.isSelfHealable(gShort), false);
});

// 3. 小说检查点全托管（试跑前 2 章暂停，状态页可续跑收尾）
test('小说检查点托管：写满 checkpointAfter 章自动暂停，状态页展示并支持一键续跑完余下章节', async () => {
  const book = core.createBook({ title: '检查点长跑书', genre: '都市' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '世界观.md', content: '现代都市商战背景。' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '人物库.md', content: '## 陆沉\n- 身份：投行分析师' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '剧情大纲.md', content: '第1-4章围绕并购案展开博弈。' });
  for (let n = 1; n <= 4; n += 1) {
    core.writeFileTo({
      bookId: book.id,
      group: '细纲',
      name: `细纲_第${n}章.md`,
      content: JSON.stringify({
        title: `第${n}章 博弈${n}`,
        goal: `推进第${n}阶段谈判`,
        conflict: `对手在第${n}场会议发难`,
        hook: `留下第${n}章悬念`,
        scenes: [
          { title: '开场', summary: `陆沉抵达第${n}场会议现场。` },
          { title: '交锋', summary: `双方就第${n}份估值报告激烈交锋。` },
        ],
      }),
    });
  }

  const origStream = llm.chatCompletion;
  const origChatOnce = llm.chatOnce;
  const tail1 = '\n\n走廊外雨声渐急，会议记录员把新补充的财务核对清单复印成五份依次摆在桌前。窗外霓虹映着湿漉漉的柏油路面，大楼电梯指示灯一层层往下跳动，楼下安保人员正在逐一核对来访登记簿，整栋写字楼的灯光仍有一半亮着，角落里的咖啡机又发出低沉的加热声，没有人愿意在胜负未分前率先离开岗位。';
  const tail2 = '\n\n茶水间里几名助理低声交换着最新报价，周明趁机整理完补充协议附件，把违约金计算口径逐项标红。窗外暮色沉落，对面写字楼的会议室依旧灯火通明，传真机吐出刚刚加盖公章的备忘录，陆沉扫过落款日期轻轻点头，一场更硬的拉锯才刚刚开始，双方都在等待对方先露出破绽。走廊尽头的玻璃门被推开，审计团队又抱进来两箱补充凭证。';
  const tail3 = '\n\n挂断电话后陆沉在白板上画完最终交割路径，顺手给陈舟发去一条简短的致谢消息。凌晨两点的写字楼只剩空调低鸣，桌面上的备选意向书已经盖好预审章，文件夹旁放着凉透的清茶与三页密密麻麻的批注，只等天亮后在谈判桌上派上用场，把最后一丝不确定性锁死。楼下环卫车缓缓驶过长街，东方天际已泛起一线微白，值班保安在监控室里翻过新一天的交接日志并随手合上了卷宗。';
  const tail4 = '\n\n大堂里的掌声逐渐散去，周明收好公证后的正本协议递到陆沉手中。陆沉走出旋转门迎上清爽的早风，点开那条匿名预警仔细读完，发现发信人提到的离岸账户与昨晚翻出的专利授权方同属一个实控人，他收起手机拦下路边出租车直奔城东档案局，准备查清幕后真正推手。后视镜里金融中心高塔渐远，街道两旁的梧桐枝叶在晨光中轻轻摇晃，出租车转过十字路口驶入旧城区，新的风波正悄然酝酿。';
  const bodies = {
    1: '# 第1章 博弈1\n\n第一场并购会议在顶层玻璃幕墙后的长桌旁拉开帷幕，陆沉翻开估值报告逐页核对折现模型，指出对手在首轮对赌条款里藏着隐蔽折价。财务负责人抬眼望向对面的代表，记录笔在纸页上停住，谁也没有先退半步。\n\n午休前双方仍未谈拢，陆沉收拾好文件走出大楼，在电梯口撞见早已离职的前同事陈舟。对方压低声音提醒他留意竞品上周提交的专利异议，随后转身融入街角人群。夜风吹过街面，陆沉回到办公室重新核对底稿，果然在附录末尾发现了异常的授权时间线。' + tail1,
    2: '# 第2章 博弈2\n\n次日清晨陆沉带着专利时间线赶到律所，法务合伙人周明看完比对表立刻要求启动二次尽调。两人分头联系上游供应商核实交货凭证，却发现关键一家代工厂的工商变更恰好发生在两周前。\n\n傍晚谈判桌上对手试图用排他期限施压，陆沉不紧不慢翻出新调取的变更记录与物流回单，直接要求重算估值底价。对方代表脸色微变，临时提出休会半小时请示总部，会议室里的主动权第一次倒向了陆沉一方。' + tail2,
    3: '# 第3章 博弈3\n\n休会结束后的第三轮磋商气氛骤然紧绷，对手换上了风控总监亲自上阵，抛出分期付款加业绩回拨的新方案。陆沉逐条拆解回拨公式，算清现金流缺口后当场拒绝了不对称担保。\n\n散会后已是深夜，投资委员会主席亲自打来电话询问谈判底线。陆沉把备选收购标的的尽调摘要一并发送过去，提出双轨并行施压的策略，电话那头沉默数秒后终于给出授权签字。' + tail3,
    4: '# 第4章 博弈4\n\n最终签约日在金融中心大堂举行，记者与各方代表陆续入场。就在签字笔即将落纸前，对手突然提出临时修改交割先决条件，试图把历史税务风险转嫁到新主体。\n\n陆沉早有准备，当场出示备选标的意向函并宣布若五分钟内不按原协议落笔便即刻终止交易。对手反复权衡利弊后终于在倒计时结束前签下名字，历时月余的并购战尘埃落定，而陆沉手机屏幕却亮起一条陌生号码发来的新预警。' + tail4,
  };
  llm.chatOnce = async () => JSON.stringify({
    arcPlan: {
      chapters: [1, 2, 3, 4].map((n) => ({ n, title: `第${n}章 博弈${n}`, summary: `推进第${n}阶段谈判并留下悬念。` })),
    },
  });
  llm.chatCompletion = async function* ({ messages }) {
    const sysText = String(messages[0] && messages[0].content || '');
    const m = sysText.match(/本轮只生成第(\d+)章正文/);
    const n = m ? Number(m[1]) : 1;
    yield { type: 'delta', text: bodies[n] || bodies[1] };
    yield { type: 'meta', usage: { prompt_tokens: 100, completion_tokens: 200 }, finishReason: 'stop' };
  };
  try {
    const first = await novelGen.batchGenerateBodies({
      bookId: book.id, fromChapter: 1, toChapter: 4, totalChapters: 4, chapterWords: 220,
      reviewMode: 'local', retryBaseDelayMs: 10, checkpointAfter: 2,
    }, { send: () => {} });

    assert.equal(first.created.length, 2, `检查点应正好写完前 2 章后暂停，失败原因：${JSON.stringify(first.failed)}`);
    assert.equal(first.runStatus, 'paused_checkpoint');
    assert.equal(orch.getRun(first.runId).status, 'paused_checkpoint');

    const statusHtml = statusPage.renderStatus({ csrf: TOKEN });
    assert.match(statusHtml, /检查点暂停/);
    assert.match(statusHtml, /从断点续跑/);

    // 续跑完成余下第 3-4 章
    const resumed = await mis.resumeGenerationRun({ runId: first.runId, retryBaseDelayMs: 10 }, { send: () => {} });
    assert.equal(resumed.created.length, 2, `续跑失败详情：${JSON.stringify({ created: resumed.created, failed: resumed.failed, skipped: resumed.skipped })}`);
    assert.equal(orch.getRun(first.runId).status, 'completed');
  } finally {
    llm.chatCompletion = origStream;
    llm.chatOnce = origChatOnce;
  }
});

// 4. 文档小节 CRUD + 素材在线编辑 + 版本可视化 Diff + 两阶段全篇骨架规划
test('文档工作台支持小节增删改排、素材保留编号在线编辑、版本高亮 Diff 与全篇骨架规划', async () => {
  const proj = docEngine.createProject({
    title: '阶段二管理测试文档',
    docType: 'custom',
    mode: 'auto',
    brief: '验证小节管理与两阶段骨架规划',
    sections: [
      { title: '项目背景', brief: '背景说明', minChars: 300 },
      { title: '实施方案', brief: '核心方案', minChars: 400 },
    ],
  });

  // 新增小节（插在第 1 节后）
  const rAdd = await runHandler(docsPage.handleDocs, {
    method: 'POST', url: '/docs/outline/add',
    body: new URLSearchParams({ csrf: TOKEN, projectId: proj.id, afterIdx: '1', title: '需求分析', brief: '梳理痛点', level: '2', minChars: '350' }).toString(),
  });
  assert.equal(rAdd.status, 303);
  let fresh = docEngine.getProject(proj.id);
  assert.deepEqual(fresh.sections.map((s) => s.title), ['项目背景', '需求分析', '实施方案']);
  assert.equal(fresh.sections[1].level, 2);

  // 编辑小节元数据
  await runHandler(docsPage.handleDocs, {
    method: 'POST', url: '/docs/outline/update',
    body: new URLSearchParams({ csrf: TOKEN, projectId: proj.id, idx: '2', title: '核心需求与痛点', brief: '细化痛点', level: '2', minChars: '500' }).toString(),
  });
  assert.equal(docEngine.getProject(proj.id).sections[1].title, '核心需求与痛点');

  // 上移小节（第 2 节上移为第 1 节）
  await runHandler(docsPage.handleDocs, {
    method: 'POST', url: '/docs/outline/move',
    body: new URLSearchParams({ csrf: TOKEN, projectId: proj.id, idx: '2', direction: 'up' }).toString(),
  });
  assert.deepEqual(docEngine.getProject(proj.id).sections.map((s) => s.title), ['核心需求与痛点', '项目背景', '实施方案']);

  // 删除第 1 节
  await runHandler(docsPage.handleDocs, {
    method: 'POST', url: '/docs/outline/delete',
    body: new URLSearchParams({ csrf: TOKEN, projectId: proj.id, idx: '1' }).toString(),
  });
  assert.deepEqual(docEngine.getProject(proj.id).sections.map((s) => s.title), ['项目背景', '实施方案']);

  // 素材在线编辑保留稳定 seq
  const mat = docEngine.addMaterial({ projectId: proj.id, title: '旧年报', kind: 'data', content: '2025年公司实现营业收入10亿元，研发投入占比达到12.5%，覆盖全国主要城市网点。', authors: '研究部', year: '2025' });
  const seqBefore = docEngine.listMaterials(proj.id)[0].seq;
  assert.ok(seqBefore >= 1);
  await runHandler(docsPage.handleDocs, {
    method: 'POST', url: '/docs/material/edit',
    body: new URLSearchParams({
      csrf: TOKEN, projectId: proj.id, s: '1', materialId: mat.id,
      title: '修订后年报', content: '2025年营收12亿元，同比增长20%，研发投入持续加大并保持盈利。', authors: '财务部', year: '2026', source: '公开披露',
    }).toString(),
  });
  const mats = docEngine.listMaterials(proj.id);
  assert.equal(mats[0].seq, seqBefore, '编辑素材不得改变既有 [M编号]');
  assert.equal(mats[0].title, '修订后年报');

  // 版本历史高亮 Diff 页面
  docEngine.saveSectionContent(proj.id, 1, '第一版原始背景内容，用来生成历史版本。', 'manual');
  docEngine.saveSectionContent(proj.id, 1, '第二版修订后的背景内容，新增了关键数据支撑。', 'ai-chat');
  const versions = docEngine.listSectionVersions(proj.id, 1);
  assert.ok(versions.length >= 1);
  const diffPage = await runHandler(docsPage.handleDocs, {
    method: 'GET',
    url: `/docs/version/diff?projectId=${encodeURIComponent(proj.id)}&idx=1&versionId=${versions[0].id}`,
  });
  assert.equal(diffPage.status, 200);
  assert.match(diffPage.text, /<ins class="diff-add">/);
  assert.match(diffPage.text, /<del class="diff-del">/);

  // 两阶段全托管：先出全篇骨架方案（跳过已 done 的第 1 节，规划第 2 节）
  const origStream = llm.chatCompletion;
  llm.chatCompletion = async function* () {
    yield {
      type: 'delta',
      text: JSON.stringify({
        targetChars: 500,
        paragraphs: [
          { goal: '阐明分期落地路线', claim: '分期推进可将初期资本支出控制在预算内', evidence: '[M1]', chars: 250, materials: ['M1'] },
          { goal: '拆解三个月试点里程碑', claim: '试点期满前即可验证核心指标达标率', evidence: '[M1]', chars: 250, materials: ['M1'] },
        ],
        mustAnswer: ['试点阶段如何衡量回本周期？'],
        figures: [],
      }),
    };
  };
  try {
    const planRes = await outlineOps.planAllSections({ projectId: proj.id });
    assert.deepEqual(planRes.skipped, [1]);
    assert.deepEqual(planRes.planned, [2]);
    assert.ok(docEngine.getProject(proj.id).sections[1].plan.paragraphs.length >= 2);
  } finally {
    llm.chatCompletion = origStream;
  }
});

// 5. 小说档案看板（/bible）+ Word (.docx) / 电子书 (.epub) 导出
test('小说档案看板可查看/编辑记忆与规则，并导出有效 DOCX 与 EPUB', async () => {
  const book = core.createBook({ title: '沧海记', genre: '武侠' });
  core.writeFileTo({ bookId: book.id, group: '正文', name: '第1章.md', content: '# 第一章 初入江湖\n\n秋风掠过渡口，少年背着断剑踏上青石板路。\n\n远处传来马蹄声。' });
  core.writeFileTo({ bookId: book.id, group: '正文', name: '第2章.md', content: '# 第二章 客栈夜雨\n\n雨打芭蕉，灯影摇曳，黑衣人推开了客栈木门。' });

  // Word 导出校验
  const docx = novelExport.exportNovelDocx(book.id);
  assert.equal(docx.chapters, 2);
  assert.match(docx.filename, /沧海记\.docx$/);
  const docxFiles = parseZip(docx.buffer);
  const docXml = docxFiles.find((f) => f.name === 'word/document.xml');
  assert.ok(docXml);
  assert.match(docXml.data.toString('utf-8'), /第一章 初入江湖/);
  assert.match(docXml.data.toString('utf-8'), /黑衣人推开了客栈木门/);

  // EPUB 导出校验（mimetype 必须是首条目且为 application/epub+zip）
  const epub = novelExport.exportNovelEpub(book.id);
  assert.equal(epub.chapters, 2);
  assert.match(epub.filename, /沧海记\.epub$/);
  const epubFiles = parseZip(epub.buffer);
  assert.equal(epubFiles[0].name, 'mimetype');
  assert.equal(epubFiles[0].data.toString('ascii'), 'application/epub+zip');
  assert.ok(epubFiles.some((f) => f.name === 'OEBPS/content.opf'));
  assert.ok(epubFiles.some((f) => f.name === 'OEBPS/nav.xhtml'));
  const ch1 = epubFiles.find((f) => f.name === 'OEBPS/ch_0001.xhtml');
  assert.ok(ch1 && ch1.data.toString('utf-8').includes('少年背着断剑踏上青石板路'));

  // /bible 表单交互：登记人物状态、伏笔、切换伏笔回收、新增世界规则与正典事件
  await runHandler(biblePage.handleBible, {
    method: 'POST', url: '/bible/character/save',
    body: new URLSearchParams({ csrf: TOKEN, bookId: book.id, name: '林风', status: '身负重伤', location: '青石渡口' }).toString(),
  });
  await runHandler(biblePage.handleBible, {
    method: 'POST', url: '/bible/thread/save',
    body: new URLSearchParams({ csrf: TOKEN, bookId: book.id, text: '断剑铭文的秘密', chapter: '1' }).toString(),
  });
  await runHandler(biblePage.handleBible, {
    method: 'POST', url: '/bible/rule/save',
    body: new URLSearchParams({ csrf: TOKEN, bookId: book.id, ruleKey: '无现代热兵器', content: '全书为传统武侠世界，禁止现代枪械', banTerms: '手枪,步枪', priority: '9' }).toString(),
  });
  await runHandler(biblePage.handleBible, {
    method: 'POST', url: '/bible/canon/save',
    body: new URLSearchParams({ csrf: TOKEN, bookId: book.id, chapterNum: '1', title: '渡口断剑', detail: '主角的铁剑在渡口一战折断', keywords: '断剑重铸' }).toString(),
  });

  const page = await runHandler(biblePage.handleBible, {
    method: 'GET', url: `/bible?bookId=${encodeURIComponent(book.id)}`,
  });
  assert.equal(page.status, 200);
  assert.match(page.text, /小说档案/);
  assert.match(page.text, /林风/);
  assert.match(page.text, /身负重伤/);
  assert.match(page.text, /断剑铭文的秘密/);
  assert.match(page.text, /无现代热兵器/);
  assert.match(page.text, /渡口断剑/);
  assert.match(page.text, /导出 Word/);
  assert.match(page.text, /导出电子书/);

  // 切换伏笔为已回收
  await runHandler(biblePage.handleBible, {
    method: 'POST', url: '/bible/thread/toggle',
    body: new URLSearchParams({ csrf: TOKEN, bookId: book.id, threadKey: '断剑铭文的秘密', nextStatus: 'resolved' }).toString(),
  });
  const afterData = biblePage.collectBibleData(book.id);
  assert.equal(afterData.threads.find((t) => t.key === '断剑铭文的秘密').status, 'resolved');

  // HTTP 导出端点直接返回二进制包
  const epubHttp = await runHandler(biblePage.handleBible, {
    method: 'GET', url: `/bible/export/epub?bookId=${encodeURIComponent(book.id)}`,
  });
  assert.equal(epubHttp.status, 200);
  assert.match(epubHttp.contentType, /application\/epub\+zip/);
  assert.ok(epubHttp.buffer.length > 500);
});

// 6. 小说与文档两套技能库后端与界面全链路严格隔离
test('两套工作台独立技能库：小说后端拒绝 doc 技能，文档后端拒绝 novel 技能，技能广场分库展示', async () => {
  const docOnly = mis.createSkill({
    name: '纯文档财务分析技能',
    description: '只在文档工作台可用',
    promptTemplate: 'DOC_ONLY_SENTINEL_PROMPT',
    kind: 'method',
    domain: 'doc',
  });
  const novelOnly = mis.createSkill({
    name: '纯小说悬念钩子技能',
    description: '只在小说工作台可用',
    promptTemplate: 'NOVEL_ONLY_SENTINEL_PROMPT',
    kind: 'craft',
    domain: 'novel',
  });

  // 文档侧 resolveSkills 过滤掉 novel 域技能
  const proj = docEngine.createProject({
    title: '技能隔离验证文档',
    docType: 'custom',
    mode: 'co',
    brief: '验证不混入小说技能',
    skillIds: [docOnly.id, novelOnly.id],
    sections: [{ title: '正文', brief: '' }],
  });
  assert.deepEqual(proj.skills.map((s) => s.id), [docOnly.id], '文档项目不得绑定小说技能');

  // 小说侧 chatStream 与 bookSkillText 过滤掉 doc 域技能
  const book = core.createBook({ title: '技能隔离验证小说', genre: '科幻' });
  const session = core.createSession({ bookId: book.id, title: '隔离会话' });
  const ai = require('../lib/handlers-ai');
  const seenSys = [];
  const origStream = llm.chatCompletion;
  llm.chatCompletion = async function* ({ messages }) {
    seenSys.push(messages[0].content);
    yield { type: 'delta', text: '收到，我们可以先确定主线方向。\n下一步：敲定开篇\n- 先写第一章大纲\n- 先补人物小传' };
  };
  try {
    await ai.chatStream({
      onEvent: '__CHANNEL__:9',
      requestId: 'req-iso-1',
      sessionId: session.id,
      bookId: book.id,
      message: '帮我梳理一下主角动机',
      skills: [docOnly.name, novelOnly.name],
    }, { send: () => {} });
    assert.ok(seenSys[0].includes('NOVEL_ONLY_SENTINEL_PROMPT'), '小说侧应正常注入 novel 技能');
    assert.ok(!seenSys[0].includes('DOC_ONLY_SENTINEL_PROMPT'), '小说侧绝不能注入 doc 技能');
  } finally {
    llm.chatCompletion = origStream;
  }

  // 技能广场两库独立展示
  const skillsPage = require('../lib/skills-page');
  const docLib = skillsPage.renderSkillsPage({ csrf: TOKEN, domain: 'doc' });
  const novelLib = skillsPage.renderSkillsPage({ csrf: TOKEN, domain: 'novel' });
  assert.match(docLib, /纯文档财务分析技能/);
  assert.doesNotMatch(docLib, /纯小说悬念钩子技能/);
  assert.match(novelLib, /纯小说悬念钩子技能/);
  assert.doesNotMatch(novelLib, /纯文档财务分析技能/);
});

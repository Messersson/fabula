'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-imp1-'));
process.env.FABULA_DATA_DIR = tmpDir;

const db = require('../lib/db');
db.open();

const llm = require('../lib/llm');
const core = require('../lib/handlers-core');
const ai = require('../lib/handlers-ai');
const mis = require('../lib/handlers-misc');
const skillsPage = require('../lib/skills-page');
const docEngine = require('../lib/doc-engine');
const docsPage = require('../lib/docs-page');
const reviewEngine = require('../lib/review-engine');
const reviewPage = require('../lib/review-page');
const statusPage = require('../lib/status-page');
const orch = require('../lib/longform-orchestrator');
const textDiff = require('../lib/text-diff');

const TOKEN = 'test-csrf-token-phase1';

// 预置两个可用渠道
db.run(`INSERT INTO settings(key,value) VALUES('channels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  JSON.stringify([
    { id: 'ch_a', label: '渠道A', baseUrl: 'http://127.0.0.1:9/v1', model: 'model-a', models: ['model-a'] },
    { id: 'ch_b', label: '渠道B', baseUrl: 'http://127.0.0.1:10/v1', model: 'model-b', models: ['model-b'] },
  ]));
db.run(`INSERT INTO settings(key,value) VALUES('active_channel','ch_a') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
db.run(`INSERT INTO settings(key,value) VALUES('channel_key__ch_a','sk-a') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
db.run(`INSERT INTO settings(key,value) VALUES('channel_key__ch_b','sk-b') ON CONFLICT(key) DO UPDATE SET value=excluded.value`);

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

// 1. 评审页编辑 Skill 不再重复新建 + 保留 tab
test('评审页编辑 Skill 原地更新不重复新建，且提交后留在当前页签', async () => {
  const created = reviewEngine.saveSkill({
    name: '初版引用检查',
    kind: 'focus',
    appliesTo: 'doc:paper',
    body: '逐条核对文中引用编号是否与参考文献列表一致，禁止出现悬空编号。',
  });
  const countBefore = reviewEngine.listSkills({ includeDisabled: true }).length;

  const form = new URLSearchParams({
    csrf: TOKEN,
    workbench: 'doc',
    id: created.id,
    name: '修订版引用检查',
    kind: 'focus',
    appliesTo: 'doc:paper',
    body: '逐条核对文中引用编号与参考文献表，并核查年份与作者姓名是否准确无误。',
    weights: '引用规范=2',
  });
  const res = await runHandler(reviewPage.handleReview, {
    method: 'POST', url: '/review/skill/save', body: form.toString(),
  });
  assert.equal(res.status, 303);
  assert.match(res.location, /tab=skills/, '保存 Skill 后应停留在评审库页签');

  const all = reviewEngine.listSkills({ includeDisabled: true });
  assert.equal(all.length, countBefore, '编辑保存不应新增重复 Skill');
  const updated = reviewEngine.getSkill(created.id);
  assert.equal(updated.name, '修订版引用检查');
  assert.equal(updated.weights['引用规范'], 2);

  // 设置页签提交保留 tab=settings
  const resSet = await runHandler(reviewPage.handleReview, {
    method: 'POST', url: '/review/budget',
    body: new URLSearchParams({ csrf: TOKEN, workbench: 'doc', autoBudget: '50000' }).toString(),
  });
  assert.equal(resSet.status, 303);
  assert.match(resSet.location, /tab=settings/);
});

// 2. 技能广场：搜索、编辑、启停来回切换、Markdown/JSON 导入
test('技能广场支持在线编辑、启停来回切换、搜索与 Markdown 导入', async () => {
  const s = mis.createSkill({
    name: '测试自建技法',
    description: '用于验证编辑功能',
    promptTemplate: '你是测试助手，请按步骤输出。',
    kind: 'method',
    domain: 'novel',
  });

  // 停用 → 再启用（修复旧版传 enabled 导致永远无法重新启用的缺陷）
  await runHandler(skillsPage.handleSkills, {
    method: 'POST', url: '/skills/toggle',
    body: new URLSearchParams({ csrf: TOKEN, id: s.id }).toString(),
  });
  assert.equal(mis.listSkills().find((x) => x.id === s.id).enabled, false);
  await runHandler(skillsPage.handleSkills, {
    method: 'POST', url: '/skills/toggle',
    body: new URLSearchParams({ csrf: TOKEN, id: s.id }).toString(),
  });
  assert.equal(mis.listSkills().find((x) => x.id === s.id).enabled, true);

  // 在线编辑名称与模板（严格保持原 domain，不跨工作台串台）
  const upd = await runHandler(skillsPage.handleSkills, {
    method: 'POST', url: '/skills/update',
    body: new URLSearchParams({
      csrf: TOKEN, id: s.id, name: '编辑后技法名', domain: 'doc', kind: 'craft',
      usageMode: 'support', description: '已更新描述', promptTemplate: '更新后的提示词模板内容',
    }).toString(),
  });
  assert.equal(upd.status, 303);
  assert.match(upd.location, /domain=novel/);
  const after = mis.listSkills().find((x) => x.id === s.id);
  assert.equal(after.name, '编辑后技法名');
  assert.equal(after.domain, 'novel', '编辑技能不得跨库改变归属工作台');
  assert.equal(after.promptTemplate, '更新后的提示词模板内容');

  // Markdown 导入到文档技能库
  const md = '# 导入的竞品框架\n\n> 按五力模型分析竞争格局\n\n## 使用方式\n\nsupport\n\n## 提示词模板\n\n```text\n请按波特五力拆解行业。\n```\n';
  const imp = await runHandler(skillsPage.handleSkills, {
    method: 'POST', url: '/skills/import',
    body: new URLSearchParams({ csrf: TOKEN, domain: 'doc', content: md }).toString(),
  });
  assert.equal(imp.status, 303);
  assert.match(imp.location, /domain=doc/);
  assert.ok(mis.listSkills().some((x) => x.name === '导入的竞品框架' && x.domain === 'doc'));

  // 独立技能库隔离与关键词搜索
  const searchedDoc = await runHandler(skillsPage.handleSkills, {
    method: 'GET', url: '/skills?domain=doc&q=' + encodeURIComponent('竞品框架'),
  });
  assert.equal(searchedDoc.status, 200);
  assert.match(searchedDoc.text, /导入的竞品框架/);
  assert.doesNotMatch(searchedDoc.text, /编辑后技法名/);

  const novelPage = await runHandler(skillsPage.handleSkills, {
    method: 'GET', url: '/skills?domain=novel',
  });
  assert.match(novelPage.text, /编辑后技法名/);
  assert.doesNotMatch(novelPage.text, /导入的竞品框架/, '文档技能不得出现在小说技能库');
});

// 3. 小说共创意图区分：局部微调 vs 推倒重来，不误拦局部润色
test('小说共创区分「局部微调方案」与「推倒换方向」，且不误拦局部对白润色', async () => {
  assert.equal(ai.looksLikeWriteRequest('帮我润色第3章的对白', []), false);
  assert.equal(ai.looksLikeWriteRequest('分析一下第3章的节奏和开头', []), false);
  assert.equal(ai.looksLikeWriteRequest('写第3章正文', []), true);

  assert.equal(ai.classifyPlanFeedback('这个方案我不满意，换个思路：', true), 'replace');
  assert.equal(ai.classifyPlanFeedback('换个方向', true), 'replace');
  assert.equal(ai.classifyPlanFeedback('把第二拍的主角反应改成冷笑离开', true), 'refine');
  assert.equal(ai.classifyPlanFeedback('方案里删掉第三拍的酒馆戏，其他保留', true), 'refine');

  // 验证 chatStream 实际走 refine 分支时，提示词要求「保留整体骨架局部调整」而不是「必须换掉」
  const book = core.createBook({ title: '微调测试书', genre: '悬疑' });
  const session = core.createSession({ bookId: book.id, title: '共创会话' });
  core.saveMessage({
    session_id: session.id,
    role: 'assistant',
    content: '本章方案：雨夜初遇\n节拍：\n1. 码头等待\n2. 酒馆冲突\n3. 发现密信',
    result_json: JSON.stringify({ plan: true, nextSteps: [] }),
  });

  const capturedPrompts = [];
  const origChatOnce = llm.chatOnce;
  llm.chatOnce = async ({ messages }) => {
    capturedPrompts.push(messages.map((m) => m.content).join('\n'));
    return '本章方案：雨夜初遇（微调）\n节拍：\n1. 码头等待\n2. 巷口对峙（已改）\n3. 发现密信\n已调整：把第二拍的酒馆冲突改为巷口对峙';
  };
  try {
    const events = [];
    const res = await ai.chatStream({
      onEvent: '__CHANNEL__:1',
      requestId: 'req-refine-1',
      sessionId: session.id,
      bookId: book.id,
      message: '把第二拍的酒馆戏改成巷口对峙，其余保留',
      skills: [],
    }, { send: (line) => events.push(JSON.parse(line)) });

    assert.equal(res.planOnly, true);
    assert.equal(res.planMode, 'refine');
    assert.match(capturedPrompts[0], /保留整体骨架的前提下局部调整/);
    assert.doesNotMatch(capturedPrompts[0], /必须换掉/);
  } finally {
    llm.chatOnce = origChatOnce;
  }
});

// 4. 文档共创：防多条追问凑字数误覆写正文 + 防 >3000 字截断覆写 + SSE 流式接口
test('文档共创：多条追问不误覆写正文、超3000字完整入提示词且防骤短覆写、SSE流式正常', async () => {
  const project = docEngine.createProject({
    title: '护栏验证报告',
    docType: 'custom',
    mode: 'co',
    brief: '测试共创护栏',
    sections: [{ title: '核心分析', brief: '展开核心分析', minChars: 120 }],
  });
  const longOriginal = '这是一段经过精心打磨的原始正文内容，用于验证超过三千字后不会被静默截断。'.repeat(120); // > 4000 chars
  docEngine.saveSectionContent(project.id, 1, longOriginal, 'manual');

  const origStream = llm.chatCompletion;
  const seenPrompts = [];
  try {
    // 场景 A：模型回了一大段 3 个「问：+ 候选答案」（字数 > minChars），绝不能覆写原稿
    llm.chatCompletion = async function* ({ messages }) {
      seenPrompts.push(messages[0].content);
      const reply = [
        '在动笔改写这一节之前，有三个关键口径需要先和你确认清楚，避免改偏方向：',
        '问：本节面向的核心读者是谁？',
        '- 投资机构与财务背景评委',
        '- 政府主管部门与政策评审专家',
        '- 企业内部技术团队',
        '问：你希望这一节重点强化哪类证据支撑？',
        '- 补充行业对标数据与头部案例',
        '- 补充成本收益测算与敏感性分析',
        '- 保留现有论点，只优化段落衔接与表达',
        '问：这一节的最终篇幅预期控制在什么范围？',
        '- 保持现有四千字左右的深度展开',
        '- 适度压缩至两千字以内突出重点',
        '下一步：确认上面三个问题后我立刻按你的口径改写',
        '- 面向评委并补充成本收益分析',
        '- 先只看修改方案再决定是否改稿',
      ].join('\n');
      yield { type: 'delta', text: reply };
    };
    const rAsk = await docEngine.sectionChat({ projectId: project.id, idx: 1, message: '帮我优化这一节的结构' });
    assert.equal(rAsk.type, 'question', '多条追问不能因字数达标而被误判成稿');
    assert.equal(docEngine.getProject(project.id).sections[0].content, longOriginal, '原稿必须完整保留');
    // 验证 >3000 字没有在 3000 字处被截断
    assert.ok(seenPrompts[0].includes(`共 ${longOriginal.length} 字`), '应将超过 3000 字的完整正文喂给模型');

    // 场景 B：模型只回了一小段 500 字（过得了 minChars=120，但远短于 4000+ 字原稿且用户没要求精简）→ 触发防截断护栏拒绝覆写
    llm.chatCompletion = async function* () {
      yield { type: 'delta', text: '这是改写后的第一段内容，补充了背景交代与总体结论。'.repeat(25) };
    };
    const rShort = await docEngine.sectionChat({ projectId: project.id, idx: 1, message: '把开头那句改得更有力一点' });
    assert.equal(rShort.type, 'rejected', '骤短返回稿必须被防截断护栏拦截');
    assert.match(rShort.message, /远短于当前稿/);
    assert.equal(docEngine.getProject(project.id).sections[0].content, longOriginal, '拦截后原稿不得被覆盖');

    // 场景 C：SSE 流式接口 /docs/section/chat-stream 逐块下发 delta 与 done
    llm.chatCompletion = async function* () {
      yield { type: 'delta', text: '问：需要补充哪一年数据？\n' };
      yield { type: 'delta', text: '- 2025年全年数据\n- 2026年一季度数据\n' };
    };
    const sseRes = await runHandler(docsPage.handleDocs, {
      method: 'POST',
      url: '/docs/section/chat-stream',
      body: new URLSearchParams({
        csrf: TOKEN,
        projectId: project.id,
        idx: '1',
        skillIdsJson: '[]',
        message: '数据部分还需要补什么？',
        streamId: 'ds_test_1',
      }).toString(),
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.contentType, /text\/event-stream/);
    assert.match(sseRes.text, /"type":"delta"/);
    assert.match(sseRes.text, /"type":"done"/);
  } finally {
    llm.chatCompletion = origStream;
  }
});

// 5. Text Diff 与 评审两段式「勾选意见再落改」
test('可视化 Diff 高亮准确，且评审支持两段式勾选意见再落改', async () => {
  const diff = textDiff.renderDiffHtml('人工智能正在改变写作方式。旧句会被删掉。', '人工智能正在重塑创作方式。新增一句补充。');
  assert.match(diff.html, /<del class="diff-del">/);
  assert.match(diff.html, /<ins class="diff-add">/);
  assert.ok(diff.stats.addedChars > 0 && diff.stats.removedChars > 0);

  // 建文档 + 建评审团 + 跑一轮不自动落改的评审 → 勾选单条意见落改
  const proj = docEngine.createProject({
    title: '勾选落改文档',
    docType: 'paper',
    mode: 'co',
    brief: '验证两段式勾选落改',
    sections: [{ title: '引言', brief: '介绍研究背景', minChars: 100 }],
  });
  const originText = '当前研究背景交代较为简略，主要讨论了技术演进趋势与行业应用现状。后续章节将展开具体方法与实验分析，这里先给出初步概览，篇幅足够支撑本轮评审与改写对比。在数字化转型持续深入的背景下，传统人工校验流程难以兼顾效率与可追溯性，亟需建立系统化的质量控制与证据核验框架。';
  docEngine.saveSectionContent(proj.id, 1, originText, 'manual');

  const panel = reviewEngine.savePanel({
    name: '测试勾选团',
    workbench: 'doc',
    docType: 'paper',
    reviewers: [{ name: '审稿人甲', channelId: 'ch_a', persona: '学术审稿人' }],
  });

  const origStream = llm.chatCompletion;
  const appliedInstructions = [];
  try {
    let callIdx = 0;
    llm.chatCompletion = async function* ({ messages }) {
      callIdx += 1;
      const joined = messages.map((m) => m.content).join('\n');
      if (joined.includes('按以下评审意见逐条修改')) {
        appliedInstructions.push(joined);
        yield { type: 'delta', text: originText + '本文的核心创新点在于提出了结构化证据链校验机制，并明确界定了实验边界。' };
        return;
      }
      if (joined.includes('rulings') || joined.includes('applicable')) {
        yield { type: 'delta', text: JSON.stringify({ rulings: [{ index: 1, applicable: true, reason: '符合论文要求' }, { index: 2, applicable: true, reason: '符合论文要求' }] }) };
        return;
      }
      yield {
        type: 'delta',
        text: JSON.stringify({
          score: 76,
          grade: 'B',
          summary: '结构清楚但缺创新点与数据交代',
          highlights: [{ text: '脉络清晰', why: '过渡自然' }],
          issues: [
            { severity: 'major', dimension: '创新点', where: '第一段', text: '未明确写出本文核心创新点' },
            { severity: 'minor', dimension: '表述', where: '第二句', text: '可以把“初步概览”换个更学术的词' },
          ],
          suggestions: [{ change: '补充本文核心创新点', how: '在段末明确列出创新机制', why: '评审首要看点' }],
          priority: ['补充创新点'],
          focus: ['创新点'],
        }),
      };
    };

    // 第一阶段：仅评审不落改（apply: false）
    const runRes = await reviewEngine.runRound({
      workbench: 'doc', workId: proj.id, sectionIdx: 1, panelId: panel.id, apply: false,
    });
    assert.equal(runRes.ok, true);
    const round = reviewEngine.getRound(runRes.roundId);
    assert.equal(round.status, 'done');
    assert.equal(round.afterText, '', '第一阶段不应自动改稿');
    assert.ok(round.decisions.length >= 2);
    assert.ok(round.decisions[0].id, '每条决策应返回主键 id');

    // 页面渲染出复选框与「按已勾选意见落改」按钮
    const pageHtml = reviewPage.renderRound(round.id, TOKEN);
    assert.match(pageHtml, /action="\/review\/apply"/);
    assert.match(pageHtml, /按已勾选意见落改/);

    // 第二阶段：只勾选第一条意见提交落改
    const chosen = round.decisions[0];
    const notChosen = round.decisions[1];
    const applyRes = await runHandler(reviewPage.handleReview, {
      method: 'POST',
      url: '/review/apply',
      body: new URLSearchParams({ csrf: TOKEN, roundId: round.id, workbench: 'doc', decisionId: chosen.id }).toString(),
    });
    assert.equal(applyRes.status, 303);
    assert.equal(appliedInstructions.length, 1);
    assert.ok(appliedInstructions[0].includes(chosen.dimension), '应包含作者勾选的意见');
    assert.ok(!appliedInstructions[0].includes(notChosen.text), '未勾选的意见不应混入落改指令');

    const refreshed = reviewEngine.getRound(round.id);
    assert.ok(refreshed.afterText.includes('核心创新点'));
    const afterHtml = reviewPage.renderRound(round.id, TOKEN);
    assert.match(afterHtml, /<ins class="diff-add">/, '落改后轮次页应展示高亮 Diff');
  } finally {
    llm.chatCompletion = origStream;
  }
});

// 6. 任务状态页展示导航、停止按钮与逐节明细
test('任务状态页提供顶部导航、运行中停止按钮与逐节明细', () => {
  const proj = docEngine.createProject({
    title: '状态页测试文档',
    docType: 'custom',
    mode: 'auto',
    brief: '测试状态页增强',
    sections: [{ title: '第一节', brief: '' }, { title: '第二节', brief: '' }],
  });
  const created = orch.createRun({ bookId: proj.id, mode: 'doc', fromChapter: 1, toChapter: 2 });
  orch.ensureChapterRun({ runId: created.id, bookId: proj.id, chapterNum: 1 });
  orch.markChapterCommitted({ runId: created.id, bookId: proj.id, chapterNum: 1, title: '第一节', bodyChars: 1200, attemptCount: 1 });

  const html = statusPage.renderStatus({ csrf: TOKEN });
  assert.match(html, /action="\/status\/cancel"/, '运行中任务应显示停止按钮');
  assert.match(html, /查看逐节明细/, '应展示逐节明细折叠块');
  assert.match(html, /href="\/docs"/, '应提供返回文档工作台的导航');
});

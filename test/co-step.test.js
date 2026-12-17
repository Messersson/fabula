'use strict';

// 共创「下一步」契约：两个工作台同一套。
// 交互模型是「AI 一步一步带着写」——每轮结尾给下一步 + 2~4 个做法，
// 作者有想法就写建议，没有就点第一个（推荐项）直接执行。
// 这里钉三件事：解析得出来、只认尾部那一段、推荐项排第一。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-costep-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
db.open(path.join(__dirname, '..', 'data', 'writerx.seed.db'));

const coStep = require('../lib/co-step');
const docEngine = require('../lib/doc-engine');
const docsPage = require('../lib/docs-page');
const llm = require('../lib/llm');

const realChannel = llm.activeChannel;
const realCompletion = llm.chatCompletion;

after(() => {
  llm.activeChannel = realChannel;
  llm.chatCompletion = realCompletion;
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('解析：下一步抬头 + 做法清单', () => {
  const text = [
    '这一节先把现状讲清楚，再落到问题。',
    '',
    '下一步：按现有信息写出本节正文',
    '- 直接写一版，缺的数据标【待补】',
    '- 先补三条可核对的依据再动笔',
    '- 先只写开头一段，确认角度后再展开',
  ].join('\n');
  const plan = coStep.extractStepPlan(text);
  assert.equal(plan.step, '按现有信息写出本节正文');
  assert.equal(plan.options.length, 3);
  assert.equal(plan.options[0], '直接写一版，缺的数据标【待补】');
});

test('解析：只认尾部那一段，正文中间的「下一步：」不变成按钮', () => {
  const text = [
    '下一步：这一步其实在讲主角的选择，不是指令。',
    '',
    '后面还有两大段正文，说明他为什么这么选。',
    '这里没有任何清单。',
  ].join('\n');
  const plan = coStep.extractStepPlan(text);
  assert.ok(plan, '抬头本身还是能解析出来的');
  assert.equal(plan.options.length, 0, '但后面没有清单，就不该产出按钮');
});

test('推荐项排第一：靠顺序表达，不加图标前缀', () => {
  const steps = coStep.toNextSteps({ step: 'x', options: ['先写一版', '先补数据'] });
  assert.equal(steps.length, 2);
  assert.equal(steps[0].label, '先写一版', '第一条就是推荐项，不再加 ▶');
  assert.equal(steps[0].prompt, '先写一版', 'prompt 不带标记，点下去发的是干净指令');
  assert.equal(steps[1].label, '先补数据');
});

test('成稿剥离：清单不跟着正文落库', () => {
  const text = '这是正文。\n\n下一步：继续写\n- 做法一\n- 做法二';
  assert.equal(coStep.stripStepPlan(text), '这是正文。');
});

// ---------- 文档工作台：解析成可点按钮 ----------

function stubReply(reply) {
  llm.activeChannel = () => ({ baseUrl: 'http://stub.local', key: 'stub', model: 'stub-model' });
  llm.chatCompletion = async function* () {
    yield { type: 'delta', text: reply };
    yield { type: 'meta', usage: null, finishReason: 'stop' };
  };
}

test('文档侧：模型给了下一步，就变成可点按钮，且第一个是推荐项', async () => {
  const project = docEngine.createProject({ title: '下一步契约', docType: 'report', mode: 'co' });
  stubReply([
    '这一节还缺两组数据，先确认口径。',
    '',
    '下一步：补两组数据后开写',
    '- 先用行业协会口径写一版',
    '- 先按企业访谈口径写一版',
  ].join('\n'));
  const result = await docEngine.sectionChat({ projectId: project.id, idx: 1, message: '开始吧' });
  assert.equal(result.type, 'question');
  assert.equal(result.options.length, 2);
  assert.equal(result.options[0], '先用行业协会口径写一版');

  // 页面上第一个按钮是主按钮，作者一眼看到「点它就执行」
  const html = docsPage.renderProjectPage(project.id, { csrf: 't' });
  assert.match(html, /下一步（点一下直接执行/);
  assert.match(html, /dirbtn dirbtn--primary/);
  assert.match(html, /先用行业协会口径写一版/);
});

test('文档侧：模型没给下一步时兜两个能直接执行的做法', async () => {
  const project = docEngine.createProject({ title: '兜底下一步', docType: 'report', mode: 'co' });
  stubReply('嗯。');
  const result = await docEngine.sectionChat({ projectId: project.id, idx: 1, message: '你看呢' });
  assert.equal(result.type, 'rejected');
  assert.ok(Array.isArray(result.options) && result.options.length >= 2, '半截话也要给出下一步');
  assert.match(result.options[0], /写一版|补/);
});

test('文档侧：旧对话里的「方向：」清单仍然解析（升级后历史按钮不消失）', async () => {
  const project = docEngine.createProject({ title: '旧清单兼容', docType: 'report', mode: 'co' });
  stubReply([
    '先确认三件事。',
    '',
    '方向：',
    '- 用总量、结构、趋势三类数据铺开',
    '- 先讲典型社区案例再推结论',
  ].join('\n'));
  const result = await docEngine.sectionChat({ projectId: project.id, idx: 1, message: '继续' });
  assert.equal(result.options.length, 2);
  assert.equal(result.options[0], '用总量、结构、趋势三类数据铺开');
});

// ---------- 追问：AI 反过来问作者时必须能点选 ----------
//
// 这组测试盯的是一个曾经真实存在的缺口：后端早就把问题抽出来存进 questions，
// 前端却只渲染 text / options，questions 从没被读过。
// 结果是共创里最需要给框的环节（信息不足、AI 反问）全靠作者手打。

test('小说侧：问 + 候选答案解析成 ask 卡片', () => {
  const plan = coStep.extractAskPlan([
    '设定我先记下了。',
    '',
    '问：主角开局是主动型还是被动型？',
    '- 主动型，开局就有明确目标',
    '- 被动型，被事件推着走',
  ].join('\n'));
  assert.equal(plan.question, '主角开局是主动型还是被动型？');
  assert.deepEqual(plan.options, ['主动型，开局就有明确目标', '被动型，被事件推着走']);
});

test('小说侧：没有候选答案的提问不转卡片（空卡片比不出现更困惑）', () => {
  assert.equal(coStep.extractAskPlan('问：你觉得这一章该怎么改？'), null);
  // 随口一问的「你觉得呢？」也不认：那属于交谈，不是要作者做选择
  assert.equal(coStep.extractAskPlan('这样写应该还行，你觉得呢？'), null);
});

test('小说侧：追问与下一步同时在，两者互不吞并', () => {
  const text = [
    '问：主角开局什么性格？',
    '- 主动型',
    '- 被动型',
    '',
    '下一步：按默认设定写第一章',
    '- 直接开写',
  ].join('\n');
  const ask = coStep.extractAskPlan(text);
  const step = coStep.extractStepPlan(text);
  assert.equal(ask.options.length, 2);
  assert.equal(step.options.length, 1);
  // 两个解析器各扫各的：问句下的候选答案不能被当成「下一步」的做法，
  // 否则点一下答案会变成执行下一步。
  assert.deepEqual(ask.options, ['主动型', '被动型']);
  assert.deepEqual(step.options, ['直接开写']);
});

test('文档侧：追问解析成 { q, options }，挡住叙述里的问号', () => {
  const { extractQuestions } = docEngine.__co;
  const got = extractQuestions([
    '他说「为什么？」然后走了。',
    '',
    '问：这一节的主要读者是谁？',
    '- 投资人与评审专家',
    '- 内部同事',
  ].join('\n'));
  assert.equal(got.length, 1);
  assert.equal(got[0].q, '这一节的主要读者是谁？');
  assert.equal(got[0].options.length, 2);
});

test('文档侧：问句后面跟解释，只取问号那半句', () => {
  const { extractQuestions } = docEngine.__co;
  const got = extractQuestions('这一节你希望写多少字？我会按这个控制篇幅。');
  assert.equal(got.length, 1);
  assert.equal(got[0].q, '这一节你希望写多少字？');
  assert.deepEqual(got[0].options, []);
});

test('文档侧：追问落进对话历史，且不跟着成稿写进正文', async () => {
  const project = docEngine.createProject({ title: '追问落库', docType: 'report', mode: 'co' });
  stubReply([
    '先确认一件事。',
    '',
    '问：这一节写给谁看？',
    '- 投资人',
    '- 内部同事',
  ].join('\n'));
  const result = await docEngine.sectionChat({ projectId: project.id, idx: 1, message: '开始' });
  assert.equal(result.type, 'question');
  assert.equal(result.questions.length, 1, "questions 保持纯字符串数组，老调用方不受影响");
  assert.equal(result.questions[0], '这一节写给谁看？');
  assert.equal(result.asks.length, 1, "asks 才带候选答案");
  assert.equal(result.asks[0].q, '这一节写给谁看？');
  assert.equal(result.asks[0].options.length, 2);
  // 追问这一轮不该落稿：正文为空才说明没有把问句当正文塞进编辑器
  const fresh = docEngine.getProject(project.id);
  assert.equal(String(fresh.sections[0].content || '').trim(), '');
});

test('文档侧：追问的答案永远走对话，不会被关键词误路由', async () => {
  // 真实踩过的坑：「投资人与评审专家」里含「评审」两个字，
  // 复用「下一步」的动作推断就把这个答案送去了 /docs/review——
  // 作者点一个答案，系统却开始跑评审。
  // 答案只有「发回给 AI」一个正确去向，不参与任何关键词推断。
  const project = docEngine.createProject({ title: '答案路由', docType: 'report', mode: 'co' });
  const { renderSectionThread } = require('../lib/docs-page');
  const html = renderSectionThread({
    idx: 1, title: '市场分析',
    chat: [{
      role: 'assistant', text: '先确认。', at: 1, kind: 'question',
      asks: [{ q: '这一节的主要读者是谁？', options: ['投资人与评审专家', '内部同事'] }],
      options: ['先评一遍这一节', '按现有信息写一版'],
    }],
  }, { id: project.id, skillIds: [] }, 'tok');

  const askBlock = html.slice(html.indexOf('chatmsg__ask'), html.indexOf('chatmsg__next'));
  const nextBlock = html.slice(html.indexOf('chatmsg__next'));
  const hits = (s, re) => (s.match(re) || []).length;

  assert.equal(hits(askBlock, /action="\/docs\/review"/g), 0, '答案绝不能走评审');
  assert.equal(hits(askBlock, /action="\/docs\/section\/chat"/g), 2, '两个答案都走对话');
  // 反过来的约束也要在：下一步里的「先评一遍」仍然必须真的去评审，
  // 不能因为修这个 bug 把动作推断整个关掉。
  assert.equal(hits(nextBlock, /action="\/docs\/review"/g), 1, '「先评一遍」仍要真的跑评审');
  // 按钮上只显示答案本身，不显示「我的回答：」前缀——问题就在按钮上方。
  // 但提交内容里必须带上前缀：模型要知道这条消息是在回答哪个问题。
  const buttonTexts = [...askBlock.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(buttonTexts, ['投资人与评审专家', '内部同事'], '按钮只显示答案');
  assert.ok(askBlock.includes('我的回答：投资人与评审专家'), '提交内容要带「问题 + 我的回答」上下文');
});

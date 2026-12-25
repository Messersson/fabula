'use strict';

// AI 共创的「由 AI 主导推进」：每轮交付后必须把下一步方向交回作者手上（小说侧）。
// 官方前端只在 result.ask / result.nextSteps 存在时才渲染方向按钮，两者都缺就整块不画，
// 作者看到的就是「AI 写完大致资料，然后对话断了」。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-cocreate-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
db.open(path.join(__dirname, '..', 'data', 'writerx.seed.db'));

const ai = require('../lib/handlers-ai');
const core = require('../lib/handlers-core');
const llm = require('../lib/llm');

const realChannel = llm.activeChannel;
const realCompletion = llm.chatCompletion;

before(() => {
  llm.activeChannel = () => ({ baseUrl: 'http://stub.local', key: 'stub', model: 'stub-model', noThinking: true });
});
after(() => {
  llm.activeChannel = realChannel;
  llm.chatCompletion = realCompletion;
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

// 跑一轮自由对话：返回送给模型的提示词、事件里的 result 卡。
async function runTurn({ bookId, sessionId = '', message, skills, reply, finishReason = 'stop' }) {
  const prompts = [];
  llm.chatCompletion = async function* (options) {
    prompts.push(options.messages.map((m) => String(m.content || '')).join('\n'));
    yield { type: 'delta', text: typeof reply === 'function' ? reply() : reply };
    yield { type: 'meta', usage: { prompt_tokens: 5, completion_tokens: 6 }, finishReason };
  };
  const events = [];
  await ai.chatStream(
    { onEvent: 'chan-1', sessionId, bookId, message, skills },
    { send: (line) => events.push(JSON.parse(line)) },
  );
  return {
    prompts,
    result: events.find((e) => e.e.type === 'result')?.e.result,
    hasResult: events.some((e) => e.e.type === 'result'),
  };
}

const SETUP_ARTIFACT = JSON.stringify({
  titles: ['守夜人手记'],
  genre: '都市悬疑',
  worldview: '# 世界观\n## 规则与代价\n- 灵视每次使用折寿一小时',
  characters: [{ name: '沈砚', identity: '巡夜人', personality: '克制', goal: '查清灭门案', arc: '从独善其身到赴死' }],
  synopsis: '# 剧情大纲\n## 结局锚点\n- 收在真相与代价之间',
});

test('新书共创交付设定后补上下一步方向，而不是让对话停在原地', async () => {
  const book = core.createBook({ title: '共创-方向', genre: '都市悬疑', pov: '第三人称' });
  const { result } = await runTurn({
    bookId: book.id, message: '信息都给你了，出设定吧', skills: ['新书共创'], reply: SETUP_ARTIFACT,
  });
  assert.ok(result, '交付轮要有 result 卡');
  assert.ok(result.bookSetup, '设定卡照常生成');
  assert.ok(Array.isArray(result.nextSteps) && result.nextSteps.length >= 2, '交付后必须给出下一步方向');
  assert.deepEqual(result.nextSteps.map((item) => item.skill).sort(),
    ['剧情推演', '小说细纲生成', '设定共建'].sort(), '方向要能切到对应技能，而不是把话再发给共创');
  for (const item of result.nextSteps) {
    assert.ok(item.label && item.prompt, '方向按钮既要有短标签，也要有点击后实际发送的话');
  }
});

test('模型已经给了 nextSteps 或正在追问时，后端不覆盖它的方向', async () => {
  const book = core.createBook({ title: '共创-不覆盖', genre: '都市悬疑', pov: '第三人称' });

  const mine = JSON.stringify({ ...JSON.parse(SETUP_ARTIFACT),
    nextSteps: [{ label: '我自己定的方向', prompt: '按我自己定的方向走', skill: '剧情推演' }] });
  const kept = await runTurn({ bookId: book.id, message: '出设定', skills: ['新书共创'], reply: mine });
  assert.deepEqual(kept.result.nextSteps, [{ label: '我自己定的方向', prompt: '按我自己定的方向走', skill: '剧情推演' }]);

  const asking = JSON.stringify({ ask: '主角的底线是什么？', options: ['绝不伤及无辜', '为真相可以牺牲同伴', '由你定'] });
  const ask = await runTurn({ bookId: book.id, message: '接着问', skills: ['新书共创'], reply: asking });
  assert.deepEqual(ask.result.ask.options.length, 3);
  assert.equal(ask.result.nextSteps, undefined, '追问轮不需要兜底方向');
});

test('共创要求纯 JSON 却写成散文时，仍然给作者一条可点的路', async () => {
  const book = core.createBook({ title: '共创-散文兜底', genre: '都市悬疑', pov: '第三人称' });
  const { result, hasResult } = await runTurn({
    bookId: book.id, message: '出设定', skills: ['新书共创'],
    reply: '好的，我把设定整理了一下：主角是巡夜人，代价是折寿……',
  });
  assert.equal(hasResult, true, '解析不出 JSON 也必须发 result 事件，否则前端没有任何可点的按钮');
  assert.ok(result.ask && result.ask.options.length >= 2, '兜底要给出可点的下一步');
  assert.match(result.ask.question, /下一步/);
});

test('提示词：纯 JSON 工作流要带 nextSteps，非 JSON 轮次接上「下一步」契约', async () => {
  const book = core.createBook({ title: '共创-提示词', genre: '都市悬疑', pov: '第三人称' });

  const forced = await runTurn({
    bookId: book.id, message: '出设定', skills: ['新书共创'], reply: SETUP_ARTIFACT,
  });
  assert.match(forced.prompts[0], /"nextSteps"/, '共创的产出分支必须被要求给出下一步方向');

  const chatting = await runTurn({
    bookId: book.id, message: '这一章节奏有点平', skills: [],
    reply: JSON.stringify({ ask: '想往哪边调？', options: ['提前爆点', '加一条支线', '压缩过渡'] }),
  });
  assert.match(chatting.prompts[0], /结尾必须给出下一步/,
    '非 JSON 轮次要按共创契约交代下一步，否则前端没有按钮可画');
  assert.match(chatting.prompts[0], /第一条是推荐项/, '推荐项约定必须进提示词，作者才能一键执行');
});

test('设定整理跑完整工作流：有纯 JSON 契约，散文原稿也不再断流', async () => {
  const book = core.createBook({ title: '共创-设定整理', genre: '科幻', pov: '第三人称' });

  // 此前它只用技能表里那 82 字摘要跑：没有输出契约，模型就把作者原稿顺成一篇散文，
  // 散文里没有 ask/nextSteps，共创断在「整理完了」之后。
  const structured = await runTurn({
    bookId: book.id, message: '这是我写好的设定，整理成资料库', skills: ['设定整理'], reply: SETUP_ARTIFACT,
  });
  assert.match(structured.prompts[0], /以作者为准/, '要带上 setup_ingest 的完整工作流（忠于作者原文）');
  assert.match(structured.prompts[0], /按题材合理补全/, '作者没写到的设定要按题材补全，不能只留（待补）');
  assert.match(structured.prompts[0], /"nextSteps"/, '整理完必须给下一步方向');
  assert.ok(structured.result.bookSetup, '结构化产出照常成设定卡');
  assert.ok(structured.result.nextSteps.length >= 2);

  const prose = await runTurn({
    bookId: book.id, message: '再整理一遍', skills: ['设定整理'], reply: '# 静区设定资料库\n规则一：电磁静默区内不能使用无线电。',
  });
  assert.ok(prose.result && prose.result.ask.options.length >= 2, '模型偏要写散文时，也要兜住可点的下一步');
});


// ---------- 纯文本交付：不给方向就是「写完就断」 ----------

test('纯文本正文交付后补上「接下来想做哪一步」，不再停在正文末尾', async () => {
  // 这条钉住用户报的现象：共创里 AI 写完一段正文，结尾什么都没有，
  // 前端因为没有 result.nextSteps 而整块不渲染方向按钮。
  const book = core.createBook({ title: '共创-正文方向', genre: '都市悬疑', pov: '第三人称' });
  const prose = [
    '旧宇宙的静态区开始收缩，静区暗斑以肉眼可见的速度缩小，像被无形的手从中心向外撕裂。',
    '林舟从量子舱中走出，站在全球协调中心大厅中央。代表们陆续醒来，目光落在屏幕上。',
    '屏幕上，旧宇宙的模型开始崩解：光速抖动消失，静区信号彻底静止，预算耗尽的痕迹在虚空里显现。',
    '林舟的声音在大厅里回荡，没有人接话。',
  ].join('\n\n');
  const { result, hasResult } = await runTurn({ bookId: book.id, message: '继续写下去', reply: prose });

  assert.equal(hasResult, true, '纯文本交付也要发 result，否则前端没有地方画按钮');
  assert.ok(Array.isArray(result.nextSteps) && result.nextSteps.length >= 2, '必须给出可点的下一步方向');
  assert.ok(result.nextSteps.every((item) => item.label && item.prompt), '每个方向都要能直接提交');
});

test('短说明性回答不硬塞写作按钮（避免每句话下面挂一排按钮）', async () => {
  const book = core.createBook({ title: '共创-短回答', genre: '都市悬疑', pov: '第三人称' });
  const { hasResult } = await runTurn({
    bookId: book.id, message: '这段为什么不够紧张？',
    reply: '主要是缺少时间压力：读者不知道还有多久会出事，悬念就落不下来。',
  });
  assert.equal(hasResult, false, '解释性回答不该出现方向按钮');
});

test('撞到单轮长度上限时明确告知被截断，并给出可继续的方向', async () => {
  const book = core.createBook({ title: '共创-截断', genre: '都市悬疑', pov: '第三人称' });
  const cut = '林舟从量子舱中走出，站在全球协调中心大厅中央。屏幕上，旧宇宙的模型开始崩解，林舟的声音在大厅里';
  const { result } = await runTurn({ bookId: book.id, message: '继续写', reply: cut, finishReason: 'length' });

  assert.ok(Array.isArray(result.sections) && result.sections.some((sec) => /截断/.test(String(sec.h || ''))),
    '截断必须写清楚，否则作者只看到半句话');
  assert.ok(Array.isArray(result.nextSteps) && result.nextSteps.length >= 1, '截断后也要能继续');
});

// ---------- 下一步契约：AI 一步一步带着写 ----------

test('小说侧：正文结尾写「下一步 + 做法」，转成可点按钮且第一项是推荐', async () => {
  const book = core.createBook({ title: '共创-下一步契约', genre: '都市悬疑', pov: '第三人称' });
  const reply = [
    '雨下了一夜。他推开门，街上的灯全灭了。远处有人在喊他的名字，他没有回头。',
    '',
    '下一步：顺着喊声往下写',
    '- 直接续写，让喊声追上来',
    '- 先交代他为什么不回头',
    '- 跳到第二天早上，用结果倒推',
  ].join('\n');
  const { result, hasResult } = await runTurn({ bookId: book.id, message: '继续写', reply });

  assert.equal(hasResult, true);
  assert.equal(result.nextSteps.length, 3, '三个做法都要变成按钮');
  assert.equal(result.nextSteps[0].label, '直接续写，让喊声追上来', '推荐项就是第一条，不加图标前缀');
  assert.equal(result.nextSteps[0].prompt, '直接续写，让喊声追上来', '点下去发的是干净指令');
  assert.equal(result.step, '顺着喊声往下写');
});

test('小说侧：正文中间的「下一步：」不会变成按钮（只认尾部清单）', async () => {
  const book = core.createBook({ title: '共创-非尾部', genre: '都市悬疑', pov: '第三人称' });
  const reply = '下一步：这一步他在权衡要不要报警。\n\n雨还在下，他站在门口想了很久，最后把手机放回口袋。';
  const { result } = await runTurn({ bookId: book.id, message: '写', reply });
  const steps = (result && result.nextSteps) || [];
  assert.equal(steps.length, 0, '没有清单就不该产出按钮');
});

// ---------- 先报方案，再动笔（小说侧） ----------

test('小说侧：说「写第1章」先给方案，正文一个字都不写', async () => {
  const book = core.createBook({ title: '方案先行书', genre: '都市悬疑', pov: '第三人称' });
  const planText = [
    '本章方案：主角顺着令牌线夜探仓库。',
    '节拍：',
    '1. 他摸进仓库，发现货架被人动过',
    '2. 撞见内应，用一句对白把悬念顶起来',
    '视角与字数：第三人称，约 2400 字',
    '关键对白：「谁在那儿？」',
  ].join('\n');
  const { result, prompts } = await runTurn({ bookId: book.id, message: '写第1章', reply: planText });

  assert.equal(prompts.length, 1, '这一轮只该有一次调用（出方案），不该再调一次写正文');
  assert.ok(Array.isArray(result.nextSteps) && result.nextSteps.length >= 2, '要给出下一步');
  assert.match(result.nextSteps[0].label, /按这个方案写/);
  assert.match(result.nextSteps[0].prompt, /本章方案/, '点按钮时要把方案带回去');
  assert.equal(result.plan, true, '标记这是方案轮');
});

test('小说侧：带着「按这个方案写」再来一轮，才真的写正文', async () => {
  const book = core.createBook({ title: '方案确认书', genre: '都市悬疑', pov: '第三人称' });
  const prose = [
    '仓库的铁门被推开一条缝，霉味混着机油味涌出来。',
    '',
    '他贴着货架往里走，指尖在积灰上划出一道痕——货架被人动过。',
  ].join('\n');
  const { result, prompts } = await runTurn({
    bookId: book.id, message: '按这个方案写：\n本章方案：夜探仓库', reply: prose,
  });
  assert.equal(prompts.length, 1, '确认方案后只调一次（直接写）');
  assert.ok(!result || !result.plan, '这一轮不是方案轮');
});

test('出方案失败退回直接写：用户消息只落一次库（不能出现两条一样的「写第1章」）', async () => {
  const book = core.createBook({ title: '方案失败退回书', genre: '都市悬疑', pov: '第三人称' });
  const session = core.createSession({ bookId: book.id, title: 't' });
  let call = 0;
  llm.chatCompletion = async function* () {
    call += 1;
    if (call === 1) throw new Error('模拟方案调用失败'); // 方案那一次失败
    yield { type: 'delta', text: '仓库的铁门被推开一条缝。' };
    yield { type: 'meta', usage: { prompt_tokens: 1, completion_tokens: 1 }, finishReason: 'stop' };
  };
  await ai.chatStream(
    { onEvent: 'chan-1', sessionId: session.id, bookId: book.id, message: '写第1章' },
    { send: () => {} },
  );

  const rows = db.q(`SELECT role FROM messages WHERE session_id=? ORDER BY created_at, rowid`, session.id);
  assert.equal(rows.filter((r) => r.role === 'user').length, 1, '用户消息只能有一条');
  assert.equal(rows.filter((r) => r.role === 'assistant').length, 1, '正文照常落库');
});

// ---------- 一本书的链路：每一步都要交回方向，走到终点还要给收尾 ----------

test('正文阶段：计划章数没写完 → 推下一章；写完了 → 给收尾方向，不再机械推下一章', async () => {
  const book = core.createBook({ title: '收尾方向书', genre: '都市悬疑', pov: '第三人称' });
  core.setBookPlanSettings({ bookId: book.id, totalChapters: 3, chapterWords: 2000 });
  const prose = '仓库的铁门被推开一条缝。\n\n他贴着货架往里走，指尖在积灰上划出一道痕。';

  // 还没写完（chapter_count = 0 / total = 3）
  const mid = await runTurn({ bookId: book.id, message: '按这个方案写：\n本章方案：夜探仓库', reply: prose });
  assert.ok(mid.result.nextSteps.some((s) => /下一章细纲/.test(s.label)), '没写完要继续推下一章');

  // 写完（chapter_count 达到计划章数）
  db.run(`UPDATE books SET chapter_count=? WHERE id=?`, 3, book.id);
  const end = await runTurn({ bookId: book.id, message: '按这个方案写：\n本章方案：收线', reply: prose });
  const labels = end.result.nextSteps.map((s) => s.label);
  assert.ok(labels.includes('全书体检一遍'), '到终点要给收尾方向');
  assert.ok(!labels.includes('生成下一章细纲'), '写完了不该还只推下一章');
});

test('整条链路：从设定到正文，模型不按契约输出也每轮都有方向', async () => {
  const book = core.createBook({ title: '链路不断书', genre: '都市悬疑', pov: '第三人称' });
  // 模型故意只吐散文、不给「下一步」清单——最容易被写成「写完就断」的形态
  const plain = '他推开门，屋里没有人，桌上的茶还是温的。\n\n窗外的雨声压过了脚步声。';

  const stages = [
    { message: '帮我完善这本书的设定', skills: ['设定整理'] },
    { message: '写第1章', skills: [] },                       // 方案分支
    { message: '按这个方案写：\n本章方案：夜探仓库', skills: [] }, // 正文分支
    { message: '润色这一段对白', skills: ['对白润色'] },
  ];
  for (const stage of stages) {
    const { result } = await runTurn({ bookId: book.id, message: stage.message, skills: stage.skills, reply: plain });
    const has = !!(result && (result.ask || (Array.isArray(result.nextSteps) && result.nextSteps.length)));
    assert.ok(has, `「${stage.message}」这一轮没有交出下一步：${JSON.stringify(result)}`);
  }
});

// 「换个方向」是方案卡上的第二个按钮。它以前既不过 looksLikeWriteRequest（不出方案），
// 也不进 writeTurn（不强制给方向），一路落到普通对话里——
// 模型回一段 200 多字的纯文本新方案，正好被 looksLikeNarrative 当成正文交付，
// 塞了一组写作按钮；作者点下去写的是旧方案。
test('小说侧：点「换个方向」要重出一份方案，而不是掉进普通对话', async () => {
  const book = core.createBook({ title: '换方向书', genre: '都市悬疑', pov: '第三人称' });
  // 「上一版方案」是按 session 取的，所以这条用例必须带 sessionId——
  // 真实调用（IPC chat_stream）一定带，测试里省掉就测不到这条能力。
  const session = core.createSession({ bookId: book.id, title: 't' });
  const first = '本章方案：主角夜探仓库。\n节拍：\n1. 摸进仓库\n2. 撞见内应\n视角与字数：第三人称，2400 字';
  const second = '本章方案：改成白天在典当行正面交锋。\n节拍：\n1. 对方上门\n2. 当众翻规则\n视角与字数：第一人称，2600 字';

  await runTurn({ bookId: book.id, sessionId: session.id, message: '写第1章', reply: first });
  const { result, prompts } = await runTurn({
    bookId: book.id, sessionId: session.id, message: '这个方案我不满意，换个思路：', reply: second,
  });

  assert.equal(prompts.length, 1, '重出方案只该有一次调用');
  assert.equal(result.plan, true, '这一轮要标记为方案轮');
  assert.ok(Array.isArray(result.nextSteps) && result.nextSteps.length >= 2, '新方案也要给下一步');
  // 关键是模型看到了上一版，才躲得开
  assert.match(prompts[0], /上一版方案/, '重出方案时要把上一版喂给模型，否则换个措辞又讲一遍');
});

test('小说侧：「按这个方案写」不能被误认成要重出方案', async () => {
  const book = core.createBook({ title: '确认方案书', genre: '都市悬疑', pov: '第三人称' });
  const prose = '铁门被推开一条缝，霉味混着机油味涌出来。\n\n他贴着货架往里走。';
  const { result } = await runTurn({
    bookId: book.id, message: '按这个方案写：\n本章方案：夜探仓库', reply: prose,
  });
  assert.ok(!(result && result.plan), '确认方案这一轮不该再出方案卡');
});

test('小说侧：模型用「问：+ 候选答案」提问时，转成可点的 ask 卡片', async () => {
  // 以前只有「下一步」能点，AI 反过来问作者时只能手打。
  // 提示词补了【追问】契约，这里盯住服务端那层翻译：纯文本 → result.ask。
  const book = core.createBook({ title: '共创-追问', genre: '都市悬疑', pov: '第三人称' });
  const { result } = await runTurn({
    bookId: book.id, message: '我想先把主角定下来，再考虑开篇', skills: [],
    reply: [
      '先定两件事再动笔。',
      '',
      '问：主角开局是主动型还是被动型？',
      '- 主动型，开局就有明确目标',
      '- 被动型，被事件推着走',
      '',
      '下一步：按默认设定写第一章',
      '- 直接开写，先给 800 字',
    ].join('\n'),
  });
  assert.ok(result && result.ask, '要产出 ask 卡片');
  assert.equal(result.ask.question, '主角开局是主动型还是被动型？');
  assert.deepEqual(result.ask.options, ['主动型，开局就有明确目标', '被动型，被事件推着走']);
});

test('小说侧：随口一问不转 ask 卡片（那属于交谈，不是让作者做选择）', async () => {
  const book = core.createBook({ title: '共创-随口问', genre: '都市悬疑', pov: '第三人称' });
  const { result } = await runTurn({
    bookId: book.id, message: '这一章节奏有点平', skills: [],
    reply: '这一章的冲突确实弱了点，你觉得呢？要不我们先把对手的动机补实。',
  });
  assert.ok(!result || !result.ask || !result.ask.options, '没有候选答案就不该出卡片');
});

// ---------- 带稿共建：整理出的资料库全是「（待补）」时自动补全 ----------

test('completeBookSetup：按书名/题材把「（待补）」补全并写回三份设定文件', async () => {
  const book = core.createBook({ title: '文明', genre: '科幻', pov: '第三人称' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '世界观.md', content: '# 世界观\n## 力量体系\n（待补）\n## 主要势力\n（待补）' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '剧情大纲.md', content: '# 剧情大纲\n## 结局锚点\n（待补）' });
  const prompts = [];
  llm.chatCompletion = async function* (options) {
    prompts.push(options.messages.map((m) => String(m.content || '')).join('\n'));
    yield { type: 'delta', text: SETUP_ARTIFACT };
    yield { type: 'meta', usage: { prompt_tokens: 5, completion_tokens: 6 }, finishReason: 'stop' };
  };
  const res = await ai.completeBookSetup({ bookId: book.id });
  assert.equal(res.ok, true);
  assert.deepEqual(res.written.map((w) => w.name).sort(), ['世界观.md', '人物库.md', '剧情大纲.md'].sort());
  assert.match(prompts[0], /按题材合理补全/, '补全调用要带上设定整理工作流');
  assert.match(prompts[0], /书名：《文明》/, '要把书名/题材交给模型');
  const worldview = core.readFileFrom({ bookId: book.id, group: '设定', name: '世界观.md' });
  assert.match(worldview, /灵视每次使用折寿一小时/);
  assert.doesNotMatch(worldview, /（待补）/);
  const characters = core.readFileFrom({ bookId: book.id, group: '设定', name: '人物库.md' });
  assert.match(characters, /沈砚/);
});

test('completeBookSetup：模型没返回可用 JSON 时明确报错，不静默成功', async () => {
  const book = core.createBook({ title: '文明-失败', genre: '科幻', pov: '第三人称' });
  llm.chatCompletion = async function* () {
    yield { type: 'delta', text: '好的，我补全了一下设定。' };
    yield { type: 'meta', usage: { prompt_tokens: 5, completion_tokens: 6 }, finishReason: 'stop' };
  };
  await assert.rejects(() => ai.completeBookSetup({ bookId: book.id }), /设定补全失败/);
});

test('completeBookSetup：补全后同步更新对话里的设定卡片，刷新不再显示「（待补）」', async () => {
  const book = core.createBook({ title: '文明-卡片', genre: '科幻', pov: '第三人称' });
  const session = core.createSession({ bookId: book.id, title: '带稿共建' });
  const draft = JSON.stringify({
    titles: ['文明'], genre: '科幻',
    worldview: '# 世界观\n## 力量体系\n（待补）',
    characters: [{ name: '（待补）' }],
    synopsis: '# 剧情大纲\n## 结局锚点\n（待补）',
  });
  await runTurn({ bookId: book.id, sessionId: session.id, message: '整理设定', skills: ['设定整理'], reply: draft });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '世界观.md', content: '# 世界观\n## 力量体系\n（待补）' });
  core.writeFileTo({ bookId: book.id, group: '设定', name: '剧情大纲.md', content: '# 剧情大纲\n## 结局锚点\n（待补）' });
  llm.chatCompletion = async function* () {
    yield { type: 'delta', text: SETUP_ARTIFACT };
    yield { type: 'meta', usage: { prompt_tokens: 5, completion_tokens: 6 }, finishReason: 'stop' };
  };
  await ai.completeBookSetup({ bookId: book.id });
  const card = core.listMessages({ sessionId: session.id })
    .filter((m) => m.role === 'assistant')
    .map((m) => m.result)
    .find((r) => r && r.bookSetup);
  assert.ok(card, '应有设定卡片消息');
  assert.equal(card.bookSetup.saved, true);
  assert.ok(card.bookSetup.files.length >= 3);
  assert.ok(card.bookSetup.files.every((f) => !/（待补）/.test(f.content)), '卡片里的设定内容也要更新成补全后的版本');
});

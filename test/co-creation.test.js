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
async function runTurn({ bookId, message, skills, reply }) {
  const prompts = [];
  llm.chatCompletion = async function* (options) {
    prompts.push(options.messages.map((m) => String(m.content || '')).join('\n'));
    yield { type: 'delta', text: typeof reply === 'function' ? reply() : reply };
    yield { type: 'meta', usage: { prompt_tokens: 5, completion_tokens: 6 }, finishReason: 'stop' };
  };
  const events = [];
  await ai.chatStream(
    { onEvent: 'chan-1', sessionId: '', bookId, message, skills },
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

test('提示词：纯 JSON 工作流要带 nextSteps，非 JSON 轮次接上可点方向的 chat_ask', async () => {
  const book = core.createBook({ title: '共创-提示词', genre: '都市悬疑', pov: '第三人称' });

  const forced = await runTurn({
    bookId: book.id, message: '出设定', skills: ['新书共创'], reply: SETUP_ARTIFACT,
  });
  assert.match(forced.prompts[0], /"nextSteps"/, '共创的产出分支必须被要求给出下一步方向');

  const chatting = await runTurn({
    bookId: book.id, message: '这一章节奏有点平', skills: [],
    reply: JSON.stringify({ ask: '想往哪边调？', options: ['提前爆点', '加一条支线', '压缩过渡'] }),
  });
  assert.match(chatting.prompts[0], /【给方向时用可点选项】/,
    'chat_ask 这条方向选项提示词此前从未接进链路，非 JSON 轮次现在要带上');
});

test('设定整理跑完整工作流：有纯 JSON 契约，散文原稿也不再断流', async () => {
  const book = core.createBook({ title: '共创-设定整理', genre: '科幻', pov: '第三人称' });

  // 此前它只用技能表里那 82 字摘要跑：没有输出契约，模型就把作者原稿顺成一篇散文，
  // 散文里没有 ask/nextSteps，共创断在「整理完了」之后。
  const structured = await runTurn({
    bookId: book.id, message: '这是我写好的设定，整理成资料库', skills: ['设定整理'], reply: SETUP_ARTIFACT,
  });
  assert.match(structured.prompts[0], /只整理，不发明/, '要带上 setup_ingest 的完整工作流');
  assert.match(structured.prompts[0], /"nextSteps"/, '整理完必须给下一步方向');
  assert.ok(structured.result.bookSetup, '结构化产出照常成设定卡');
  assert.ok(structured.result.nextSteps.length >= 2);

  const prose = await runTurn({
    bookId: book.id, message: '再整理一遍', skills: ['设定整理'], reply: '# 静区设定资料库\n规则一：电磁静默区内不能使用无线电。',
  });
  assert.ok(prose.result && prose.result.ask.options.length >= 2, '模型偏要写散文时，也要兜住可点的下一步');
});

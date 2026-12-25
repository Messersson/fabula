'use strict';

// 「我有设定 · 带稿共建」一键进入全 AI 托管：
// 作者把稿子粘进来 / 上传 txt、md，点「开始整理」后应当自动完成
//   整理成资料库 → 自动保存入库 → 按章节计划滚动规划 → 逐章生成细纲与正文。
// 前端注入脚本（fabula-planning.js）负责默认开关与待执行任务，后端负责就绪判据与滚动生成。
// 这里盯住三处最容易回退的约定：
//   1. 带稿共建弹窗里的「自动开启全 AI 托管」开关默认打开，章节计划预填默认值；
//   2. apply_book_setup 返回后不要重置正在运行的同一任务（否则两个实例撞 batch 锁）；
//   3. 前端 hasSetupDocs / 后端 hasReadySetupDocs / apply_book_setup 的 allReady 用同一条判据：
//      剧情大纲 ≥80 字，且世界观或人物库至少一份 ≥80 字。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const planning = fs.readFileSync(path.join(__dirname, '..', 'web', 'assets', 'fabula-planning.js'), 'utf-8');
const novelGenerate = fs.readFileSync(path.join(__dirname, '..', 'lib', 'novel-generate.js'), 'utf-8');
const registrySrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'registry.js'), 'utf-8');

test('带稿共建弹窗：自动全托管开关默认打开，并预填章节计划', () => {
  assert.ok(planning.includes('const bringDraft = isBringSettingsModal(modal)'),
    '带稿共建需要单独识别出来，才能只对它默认开启全托管');
  assert.ok(planning.includes('const autoOn = bringDraft'),
    '带稿共建的自动全托管开关应默认打开');
  assert.ok(planning.includes('data-auto="${autoOn ? \'1\' : \'0\'}"'),
    '开关初始状态要写进 data-auto');
  assert.ok(planning.includes('value="${bringDraft ? \'100\' : \'\'}"'),
    '带稿共建应预填默认总章节数，作者点一下就能直接开始');
  assert.ok(planning.includes('value="${bringDraft ? \'3000\' : \'\'}"'),
    '带稿共建应预填默认每章字数');
  assert.ok(planning.includes('整理后自动开启全 AI 托管'),
    '带稿共建的开关文案要说明会自动开启全 AI 托管');
  assert.ok(planning.includes("ipcStream('batch_generate_full'"),
    '自动任务最终要调用全托管接口生成细纲与正文');
});

test('apply_book_setup 返回时：不重置当前页面正在运行的同一自动任务', () => {
  assert.ok(planning.includes('const activeHere = pending.running && pending.runnerToken === pendingSetupRunToken'),
    '缺少运行中任务的判定：保存设定后可能重复调度 applyPendingSetup');
  assert.ok(planning.includes('if (!activeHere) {'),
    '运行中的任务不应被重置 running 并重新调度');
});

test('设定就绪判据三处一致：剧情大纲 ≥80 字 + 世界观或人物库至少一份 ≥80 字', () => {
  assert.ok(planning.includes("return outline.length >= 80 && (worldview.length >= 80 || characters.length >= 80);"),
    '前端 hasSetupDocs 判据被改动');
  assert.ok(novelGenerate.includes("return len('剧情大纲.md') >= 80 && (len('世界观.md') >= 80 || len('人物库.md') >= 80);"),
    '后端 hasReadySetupDocs 判据要与前端一致');
  assert.ok(registrySrc.includes("const allReady = lenOf('剧情大纲.md') >= 80 && (lenOf('世界观.md') >= 80 || lenOf('人物库.md') >= 80);"),
    'apply_book_setup 的 allReady 判据要与前、后端一致');
  assert.ok(!novelGenerate.includes('FULL_AUTO_SETUP_DOCS'),
    '旧的三份文档全齐判据不应再出现');
});

test('设定整理失败/未产出卡片时不再空等到超时，自动保存失败可重试', () => {
  assert.ok(planning.includes('const setupChatRequest = path === \'/ipc/chat_stream\''),
    '需要识别设定整理那一轮对话流');
  assert.ok(planning.includes('setupStreamState = { at: setupChatAt, finished: true, ok, progress, error };'),
    '需要记录这一轮是否产出 bookSetup 卡片 / 是否有追问卡 / 是否报错');
  assert.ok(planning.includes('设定整理未完成'),
    '整理失败时应退出自动模式并提示原因');
  assert.ok(planning.includes('(!el.dataset.wxAutoClicked || Date.now() - Number(el.dataset.wxAutoClicked) > 15000)'),
    '自动保存按钮点过一次后，15 秒仍没入库应允许再点，而不是一次失败就永远卡住');
  assert.ok(planning.includes('资料库已保存，但内容还不足以启动全 AI 托管'),
    '资料库内容不足超时时应说清缺什么');
  assert.ok(planning.includes('!setupStreamState.ok && !setupStreamState.progress'),
    '追问/下一步卡不算失败（新书共创需要多轮问答）');
});

test('资料库只剩「（待补）」或内容不足时，自动补全一轮再继续全托管', () => {
  assert.ok(planning.includes('const setupDocsNeedFill = async (bookId) => {'),
    '需要识别资料库里残留的「（待补）」占位');
  assert.ok(planning.includes("ipc('complete_book_setup', { bookId: book.id })"),
    '资料库不足时要调用补全接口再继续');
  assert.ok(planning.includes('pending.completionTried = true'),
    '补全只自动尝试一轮，避免无限循环');
  assert.ok(planning.includes('正在自动补全缺失的设定资料'),
    '补全期间要告知作者正在做什么');
  assert.ok(planning.includes('if (!await hasSetupDocs(bookId) || await setupDocsNeedFill(bookId).catch(() => false))'),
    '手动点「全 AI 托管」时资料不足也应先自动补全，而不是直接报错');
});

test('两个模式不串台：AI 共创不会继承带稿共建的待执行托管', () => {
  assert.ok(planning.includes('if (expectedTitle && expectedTitle !== actualTitle) return;'),
    '绑定新书时书名必须一致（新书还没有书名也不算），否则待执行托管会挂到别的书上');
  assert.ok(planning.includes('return recent.find((item) => item.title === title) || null;'),
    '没绑定书时找不到同名书就继续等，不能回退到「最近创建的另一本书」');
  assert.ok(!planning.includes('return recent.find((item) => item.title === title) || recent[0] || null;'),
    '旧的 recent[0] 兜底会把带稿共建的托管串到 AI 共创的新书上');
  assert.ok(planning.includes('if (!pending.bookId && elapsed > 10 * 60 * 1000)'),
    '一直没绑定到书的待执行托管要过期作废');
  assert.ok(planning.includes("requestArgs.skills.includes('新书共创')") && planning.includes('clearPendingSetup();'),
    '开始新书共创时要清掉属于别的书、又没在运行的待执行托管');
  assert.ok(planning.includes('resetSetupPanelDefaults(existing, bringDraft)'),
    '同一弹窗从 AI 共创切到带稿共建（或反过来）时，要按当前模式重置开关与预填值');
  assert.ok(planning.includes("panel.dataset.setupMode = bringDraft ? 'bring' : 'ai';"),
    '面板要记住当前是哪个模式的默认值，避免两个模式互相串设置');
});

// 运行时验证 apply_book_setup 的 saved 标记：带稿共建的稿子只写了世界观或只写了人物时也能入库。
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-bring-auto-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
const SEED = path.join(__dirname, '..', 'data', 'writerx.seed.db');
db.open(SEED);

const core = require('../lib/handlers-core');
const registry = require('../lib/registry');

after(() => {
  try { db.close(); } catch (error) { /* 测试收尾，忽略 */ }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (error) { /* 临时目录清理失败不影响结果 */ }
});

const longText = (title) => `# ${title}\n\n${'这是作者带稿共建时已经写好的设定内容，只整理不发明。'.repeat(6)}\n`;

test('apply_book_setup：只有剧情大纲 + 世界观也标记为已就绪', () => {
  const book = core.createBook({ title: '带稿共建就绪测试' });
  const res = JSON.parse(registry.TABLE.apply_book_setup({
    bookId: book.id,
    title: '带稿共建就绪测试',
    genre: '玄幻',
    files: [
      { group: '设定', name: '剧情大纲.md', content: longText('剧情大纲') },
      { group: '设定', name: '世界观.md', content: longText('世界观') },
    ],
  }));
  assert.equal(res.bookSetup.saved, true, '剧情大纲 + 世界观齐了就该算就绪，不该卡在人物库');
});

test('apply_book_setup：只有剧情大纲不算就绪', () => {
  const book = core.createBook({ title: '带稿共建未就绪测试' });
  const res = JSON.parse(registry.TABLE.apply_book_setup({
    bookId: book.id,
    title: '带稿共建未就绪测试',
    files: [{ group: '设定', name: '剧情大纲.md', content: longText('剧情大纲') }],
  }));
  assert.equal(res.bookSetup.saved, false);
});

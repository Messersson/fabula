'use strict';

// 小说生成：细纲批量、正文批量、全托管、续跑、一致性审计。
//
// 为什么单独成模块：
// 这是本项目最大的一块业务逻辑（约 1300 行），也是唯一会长时间跑、会写盘、
// 会花钱调模型的部分。它和「技能 CRUD」「导入导出」「离线桩」没有任何关系，
// 却一直共用同一个文件——改一个 toast 文案都要在生成循环旁边翻半天。
//
// 依赖方向：只依赖 L1（book-settings / manuscript-store / novel-context /
// skill-service）与 L2 引擎（longform-memory / longform-orchestrator /
// quality-gate / consistency-audit / llm）。不依赖任何 handlers-*。
//
// 并发与取消：batchTaskLocks / batchCancellations 是本模块的进程内状态，
// 因此必须在同一个模块里，不能拆散——拆开就会变成两份锁，等于没有锁。

const fs = require('fs');
const path = require('path');
const { q, one, run, transaction, DATA_DIR } = require('./db');
const settings = require('./book-settings');
const manuscript = require('./manuscript-store');
const longform = require('./longform-memory');
const orch = require('./longform-orchestrator');
const quality = require('./quality-gate');
const audit = require('./consistency-audit');
const knowledge = require('./vector-store');
const llm = require('./llm');
const pk = require('./prompts');
const log = require('./log');
const { chapterNumberFromName } = require('./chapter-names');
const { readJson, readJsonArray } = require('./json-safe');
const novelPrompt = require('./novel-prompt');
const auditFeedback = require('./novel-audit-feedback');
const selfHeal = require('./novel-self-heal');
const hybridRelay = require('./hybrid-relay');
const novelContext = require('./novel-context');

const {
  compactText, tailText, fitTextBudget, composePromptSections,
  composeOutlinePromptContext, composeBodyPromptContext,
  continuationAnchorText, composeContinuationMessages,
  OUTLINE_PROMPT_CONTEXT_CHARS, BODY_PROMPT_CONTEXT_CHARS, CONTINUATION_ANCHOR_CHARS,
} = novelPrompt;

const {
  configuredForm, formFor, bookPlanPrompt,
  chapterFileIndex, chapterFileIndexes, chapterFileContent, readOutlineFile, nextChapterNum,
  parseChapterSummaryMarkdown, replaceChapterSummaryRows, ensureChapterSummariesImported,
  chapterSummarySection, materializeChapterSummaries, recentChapterSummaries,
  bookContextForOutline, bookSkillText, generationContext, sourceFileStamp,
  parseChapterPlanMarkdown, replaceChapterPlanRows, ensureChapterPlansImported,
  chapterPlanRange, chapterPlanEntries, chapterPlanEntryText, upsertChapterPlanEntries,
  materializeChapterPlan, serializeChapterPlan, ensureChapterPlan,
  previousChapterContext, chapterKnowledgeContext, outlineLooksComplete, normalizeOutline,
  eventChannel, sendEvent, yieldBatch,
  PLAN_WINDOW_CHAPTERS, SUMMARY_CONTEXT_CHAPTERS, SUMMARY_SNAPSHOT_CHAPTERS,
  CHAPTER_SUMMARY_CHARS, SUMMARY_APPEND_PENDING_PREFIX, BOOK_FORMS,
} = novelContext;

const uid = () => require('node:crypto').randomUUID();
const now = () => Date.now();

const BATCH_YIELD_EVERY = 25;
const OUTLINE_CONTEXT_CHARS = 27000;
// OUTLINE_PROMPT_CONTEXT_CHARS / BODY_PROMPT_CONTEXT_CHARS / CONTINUATION_ANCHOR_CHARS
// 现在定义在 novel-prompt.js，与那里的组装函数放在一起，避免两处各调一个值。
// 章节摘要 / 计划窗口相关的常量随那段实现一起移到了 novel-context。
const batchTaskLocks = new Map();
const batchCancellations = new Set();
const ASSET_UPDATES_DIR = path.join(DATA_DIR, 'asset_updates');

function throwIfCancelled(bookId) {
  if (batchCancellations.has(String(bookId || ''))) {
    throw Object.assign(new Error('任务已取消，已完成章节会保留'), { code: 'BATCH_CANCELLED' });
  }
}

function hasReadySetupDocs(bookId) {
  // 与前端全托管/带稿共建自动托管的就绪判据一致：剧情大纲 ≥80 字，世界观或人物库至少一份 ≥80 字。
  // 带稿共建的稿子可能只写了世界观或只写了人物，要求三份都齐会把作者卡在「设定尚未就绪」。
  const tree = manuscript.scanTree({ bookId });
  const settings = tree.find((group) => group.groupDir === '设定') || { files: [] };
  const names = new Set(settings.files.map((file) => file.name));
  if (!names.has('剧情大纲.md')) return false;
  const len = (name) => (names.has(name)
    ? String(manuscript.readFileFrom({ bookId, group: '设定', name }) || '').trim().length
    : 0);
  return len('剧情大纲.md') >= 80 && (len('世界观.md') >= 80 || len('人物库.md') >= 80);
}

async function withBatchTaskLock(bookId, label, task) {
  const key = String(bookId || '').trim();
  if (!key) throw new Error('缺少 bookId');
  const running = batchTaskLocks.get(key);
  if (running) {
    throw new Error(`本书正在执行「${running}」，请等待当前任务结束`);
  }
  batchTaskLocks.set(key, label);
  try {
    return await task();
  } finally {
    batchTaskLocks.delete(key);
  }
}

// 单次智能写作：按提示词键跑一次，可落盘、可回填消息。
// 放在这里是因为 genChapterOutline 就是它的一个具体调用方。
async function runSmart({ bookId, messageId, promptKey, userText, saveName, saveGroup = '细纲', maxTokens = 8192, chapterNum = null }) {
  const chn = llm.activeChannel();
  if (!chn || !chn.baseUrl) throw new Error('未配置模型渠道');
  const p = pk.prompts();
  const book = one(`SELECT * FROM books WHERE id=?`, bookId);
  const style = settings.getBookStyle({ bookId });
  const sys = [
    p.system ? String(p.system).trim() : '',
    generationContext(bookId, book, style, 'outline'),
    // 与全托管路径同源的硬约束与连续性：世界规则、正典事件（按锚点过滤）、当前状态。
    longform.bookStoryContext(bookId, { chapterNum }),
    p[promptKey] ? String(p[promptKey]) : '',
  ].filter(Boolean).join('\n\n');
  const msgs = [{ role: 'system', content: sys }];
  if (userText) msgs.push({ role: 'user', content: String(userText) });
  let out = '';
  for await (const ev of llm.chatCompletion({ baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || 'deepseek-chat', messages: msgs, maxTokens })) {
    if (ev.type === 'delta') out += ev.text;
  }
  const parsed = llm.extractJson(out);
  if (saveName && bookId) manuscript.writeFileTo({ bookId, group: saveGroup, name: saveName, content: String(out).trim() });
  if (messageId) run(`UPDATE messages SET result_json=? WHERE id=?`,
    JSON.stringify(parsed ?? { text: out }), messageId);
  return { ok: true, text: out, parsed };
}

async function genChapterOutline({ bookId, chapterNum, direction }) {
  const st = nextChapterNum(bookId);
  const num = chapterNum || st;
  const briefRows = q(`SELECT content FROM messages WHERE content LIKE ? ORDER BY created_at DESC LIMIT 5`,
    `%第${num}%`);
  const brief = briefRows.map((r) => r.content).join('\n') || '';
  const planned = chapterPlanEntryText(bookId, num);
  return runSmart({ bookId, promptKey: 'outline_json', chapterNum: num, userText:
    `为本书生成【第 ${num} 章】细纲。\n方向：${direction || ''}\n${planned ? `章节规划：${planned}\n` : ''}已有题要：${brief.slice(0, 2000)}\n请按大纲 JSON 格式输出。`,
    saveName: `细纲_第${num}章.md` });
}

async function generateOutlineOnce({ chn, model, messages, maxTokens, onUsage = null }) {
  let out = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: chn.baseUrl,
    apiKey: chn.key,
    model,
    messages,
    temperature: 0.65,
    maxTokens,
  })) {
    if (ev.type === 'delta') out += ev.text;
    if (ev.type === 'meta' && ev.usage) onUsage?.(ev.usage);
  }
  return out;
}

async function generateOutlineForChapter({ bookId, n, end, plan, direction, chn, model, book, style, ctx, channel, indexes = null, onUsage = null }) {
  if (indexes?.outlines?.get(n)?.aiOff) {
    return { ok: false, message: `第${n}章细纲已标记禁止 AI 修改` };
  }
  let planned = chapterPlanEntryText(bookId, n);
  if (!planned) {
    await ensureChapterPlan({
      bookId, totalChapters: end, chapterWords: plan.chapterWords, fromChapter: n,
      ctx, channel, chn, book, style, model, indexes, onUsage,
    });
    planned = chapterPlanEntryText(bookId, n);
  }
  const p = pk.prompts();
  const autoRule = [
    '【自动细纲模式】',
    '这是长篇连载中的按章细纲任务。禁止返回 ask / options，禁止追问作者；信息不足时基于当前卷规划、前文事实与伏笔台账做合理补全。',
    `本轮只生成第${n}章，章号必须是第${n}章，不要生成其它章节。`,
    `全书预计 ${end} 章${plan.chapterWords ? `，每章正文目标约 ${plan.chapterWords} 字` : ''}。`,
    '必须严格遵守本章在【章节规划】中的目标、冲突、关系变化和章末钩子；至少拆成 2~4 个有因果推进的场景。',
    '细纲必须包含 "foreshadow"：{"planted":[],"advanced":[],"resolved":[]}，只列本章实际涉及且可在正文中兑现的伏笔。',
    '细纲必须包含 "continuity"：{"time":"","location":"","characters":[{"name":"","status":"","goal":"","relations":"","location":""}],"facts":[],"openThreads":[],"resolvedThreads":[]}。只记录截至本章末仍然成立的状态；人物状态要具体，不要写空泛评价。',
    '只输出一个完整细纲 JSON 对象，不要 markdown，不要代码围栏，不要解释。',
  ].join('\n');
  const sys = [
    p.system ? String(p.system).trim() : '',
    generationContext(bookId, book, style, 'outline'),
    String(p.outline_json || ''),
    autoRule,
  ].filter(Boolean).join('\n\n');
  const context = bookContextForOutline(bookId, n, indexes, 14000);
  const previousContext = previousChapterContext(bookId, n, indexes);
  const recalledContext = await chapterKnowledgeContext(
    bookId,
    [`第${n}章`, previousContext, context].filter(Boolean).join('\n'),
    6000,
    n,
  );
  let user = composeOutlinePromptContext({
    bookTitle: book && book.title, n, direction, planned, context, previousContext, recalledContext,
  });

  let parsed = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await generateOutlineOnce({
      chn,
      model,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      maxTokens: 8192,
      onUsage,
    });
    parsed = llm.extractJson(raw);
    if (outlineLooksComplete(parsed)) break;
    if (attempt === 0) {
      user += '\n\n上一次输出不合格：必须直接产出完整细纲 JSON，至少 2 个场景，并包含 goal 与 hook；禁止追问、禁止只给单场景梗概。';
    }
  }
  if (!outlineLooksComplete(parsed)) {
    return { ok: false, message: '模型没有返回可保存的细纲 JSON' };
  }
  const outline = normalizeOutline(parsed, n);
  const name = `细纲_第${n}章.md`;
  manuscript.writeFileTo({ bookId, group: '细纲', name, content: JSON.stringify(outline, null, 2) });
  return { ok: true, outline, name };
}

async function batchGenerateOutlinesUnlocked(args, ctx) {
  const { bookId, fromChapter, toChapter, totalChapters, chapterWords, direction, onEvent } = args;
  if (!bookId) throw new Error('缺少 bookId');
  const maxRetries = Math.max(1, Number.parseInt(String(args.maxRetries || 3), 10) || 3);
  const retryBaseDelayMs = Math.max(0, Number(args.retryBaseDelayMs ?? 1000) || 0);
  // 与正文批量同一套恢复语义：细纲失败同样会连累后面所有章节，没必要另立规则。
  const recoverMode = ['stop', 'skip', 'auto'].includes(String(args.recoverMode || ''))
    ? String(args.recoverMode)
    : (args.continueOnQuarantine === true ? 'skip' : 'auto');
  const maxConsecutiveFailures = Math.max(1, Number.parseInt(String(args.maxConsecutiveFailures ?? 2), 10) || 2);
  // 细纲没有独立的纠错提示入口，失败原因通过 direction 附加写回提示词。
  const escalateRetry = args.escalateRetry !== false;
  const maxTokensPerRun = Math.max(0, Number(args.maxTokensPerRun ?? 0) || 0);
  const savedPlan = totalChapters || chapterWords
    ? settings.setBookPlanSettings({ bookId, totalChapters, chapterWords })
    : settings.getBookPlanSettings({ bookId });
  const plan = settings.getBookPlanSettings({ bookId });
  const end = Number.parseInt(String(toChapter || savedPlan.totalChapters || plan.totalChapters || ''), 10);
  if (!Number.isFinite(end) || end <= 0) throw new Error('请先填写本书总章节数');
  const start = Math.max(1, Number.parseInt(String(fromChapter || 1), 10) || 1);
  if (start > end) throw new Error('起始章节不能大于结束章节');

  const chn = llm.activeChannel();
  if (!chn || !chn.baseUrl) throw new Error('未配置模型渠道');
  const book = one(`SELECT * FROM books WHERE id=?`, bookId);
  if (!book) throw new Error('作品不存在');
  const style = settings.getBookStyle({ bookId });
  const model = chn.model || settings.getSettings().default_model || 'deepseek-chat';
  const channel = eventChannel(onEvent);
  const indexes = chapterFileIndexes(bookId);
  const created = [];
  const skipped = [];
  const failed = [];
  const quarantined = [];

  // 编排状态与正文共用同一套表；mode='outlines' 决定续跑时分派到哪条循环。
  let runId = '';
  const resumeRunId = String(args.resumeRunId || '');
  if (resumeRunId) {
    const existing = orch.getRun(resumeRunId);
    if (existing && existing.bookId === String(bookId)) runId = existing.id;
  }
  if (!runId) {
    try {
      runId = orch.createRun({
        bookId,
        mode: 'outlines',
        fromChapter: start,
        toChapter: end,
        chapterWords: plan.chapterWords,
        maxRetries,
        options: { recoverMode, maxTokensPerRun, maxConsecutiveFailures, direction: direction || '' },
      })?.id || '';
    } catch (error) {
      runId = '';
    }
  }

  let runStatus = 'failed';
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let stopReason = '';
  let consecutiveFailures = 0;
  const noteFailure = () => {
    consecutiveFailures += 1;
    if (recoverMode === 'stop') return true;
    if (recoverMode === 'skip') return false;
    return consecutiveFailures >= maxConsecutiveFailures;
  };
  const skipChapter = (n, title, reason) => {
    skipped.push(n);
    if (runId) {
      orch.markChapterCommitted({
        runId, bookId, chapterNum: n, title,
        quality: { gate: 'skipped', reason }, attemptCount: 0,
      });
    }
  };
  try {
    for (let n = start; n <= end; n++) {
      throwIfCancelled(bookId);
      if (runId) orch.ensureChapterRun({ runId, bookId, chapterNum: n });
      const protectedOutline = indexes.outlines.get(n);
      if (protectedOutline?.aiOff) {
        skipChapter(n, `第${n}章`, 'ai-off');
        sendEvent(ctx, channel, { type: 'step', index: n, title: `第${n}章细纲已标记禁止 AI 修改，跳过`, kind: 'skip' });
        if ((n - start + 1) % BATCH_YIELD_EVERY === 0) await yieldBatch();
        continue;
      }
      const existingOutline = readOutlineFile(bookId, protectedOutline);
      if (existingOutline && outlineLooksComplete(existingOutline.value)) {
        skipChapter(n, String(existingOutline.value?.title || `第${n}章`), 'existing-outline');
        sendEvent(ctx, channel, { type: 'step', index: n, title: `第${n}章已有细纲，跳过`, kind: 'skip' });
        if ((n - start + 1) % BATCH_YIELD_EVERY === 0) await yieldBatch();
        continue;
      }

      sendEvent(ctx, channel, { type: 'step', index: n, title: `正在生成第${n}章细纲`, kind: 'outline' });
      let lastFailureText = '';
      let attempts = 0;
      try {
        const generated = await orch.executeWithRetry({
          runId, bookId, chapterNum: n, phase: 'outline',
          maxAttempts: maxRetries, baseDelayMs: retryBaseDelayMs,
          shouldRetry: (error, kind) => !['cancelled', 'auth', 'context', 'budget'].includes(kind),
          onRetry: ({ error, attemptNo, delayMs }) => {
            lastFailureText = String(error.message || error).slice(0, 200);
            sendEvent(ctx, channel, {
              type: 'step', index: n, kind: 'retry',
              title: `第${n}章细纲未通过（${String(error.message || error).slice(0, 60)}），${Math.round(delayMs / 1000)} 秒后第 ${attemptNo + 1} 次重试`,
            });
          },
          task: async (attemptNo, recordUsage) => {
            attempts = attemptNo;
            const hint = escalateRetry && attemptNo > 1 && lastFailureText
              ? `【上一次细纲未通过校验】${lastFailureText}\n本次必须修正：直接产出完整细纲 JSON，至少 2~4 个有因果推进的场景，并包含 continuity 与 foreshadow。`
              : '';
            const result = await generateOutlineForChapter({
              bookId, n, end, plan,
              direction: [direction, hint].filter(Boolean).join('\n'),
              chn, model, book, style, ctx, channel, indexes,
              onUsage: recordUsage,
            });
            if (!result.ok) {
              throw Object.assign(new Error(result.message || '细纲生成失败'), { code: 'QUALITY_GATE' });
            }
            return result;
          },
        });
        indexes.outlines.set(n, { name: generated.name, aiOff: false });
        created.push({ n, name: generated.name, title: generated.outline.title });
        consecutiveFailures = 0;
        if (runId) {
          orch.markChapterCommitted({
            runId, bookId, chapterNum: n,
            title: String(generated.outline?.title || `第${n}章`),
            outlinePath: generated.name,
            quality: { gate: 'outline', attempts }, attemptCount: attempts,
          });
        }
        sendEvent(ctx, channel, { type: 'step', index: n, title: `已保存第${n}章细纲`, kind: 'done', name: generated.name });
      } catch (error) {
        if (error && error.code === 'BATCH_CANCELLED') throw error;
        const message = error instanceof Error ? error.message : String(error);
        // 隔离前把堆栈打进日志：细则失败只留一句 message，后续无从定位。
        log.warn('novel', `第${n}章细纲失败：${message}`, error);
        failed.push({ n, message });
        quarantined.push({ n, phase: 'outline', message });
        if (runId) orch.setChapterStatus(runId, n, 'quarantined', { bookId, error: message, attemptCount: attempts });
        sendEvent(ctx, channel, { type: 'step', index: n, title: `第${n}章细纲生成失败，本章已隔离`, kind: 'error' });
        if (noteFailure()) {
          stopReason = `连续 ${consecutiveFailures} 章失败，已停机：${message.slice(0, 80)}`;
          break;
        }
        continue;
      }

      if (maxTokensPerRun > 0) {
        const spent = runId ? orch.runUsage(runId).totalTokens : 0;
        if (spent >= maxTokensPerRun) {
          stopReason = `累计消耗 ${spent} tokens 已达到上限 ${maxTokensPerRun}`;
          runStatus = 'paused_budget';
          if (runId) orch.pauseRun(runId, stopReason);
          sendEvent(ctx, channel, {
            type: 'step', index: n, kind: 'budget',
            title: `已达到本轮 token 上限（${spent}/${maxTokensPerRun}），任务暂停，可从第 ${n + 1} 章续跑`,
          });
          break;
        }
      }
      if ((n - start + 1) % BATCH_YIELD_EVERY === 0) await yieldBatch();
    }
    if (runStatus !== 'paused_budget') runStatus = quarantined.length ? 'quarantined' : 'completed';
  } catch (error) {
    runStatus = error && error.code === 'BATCH_CANCELLED' ? 'cancelled' : 'failed';
    throw error;
  } finally {
    usage = runId ? orch.runUsage(runId) : { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    if (runId) {
      try {
        if (runStatus === 'completed') orch.completeRun(runId);
        else if (runStatus === 'cancelled') orch.cancelRun(runId, '任务已取消');
        else if (runStatus === 'paused_budget' || runStatus === 'paused_checkpoint') { /* 循环里已暂停，保留断点等续跑 */ }
        else if (runStatus === 'quarantined') orch.quarantineRun(runId, failed[failed.length - 1]?.message || '存在被隔离的章节');
        else orch.quarantineRun(runId, failed[failed.length - 1]?.message || '生成中断');
      } catch (error) {
        // 编排状态写不进去不应掩盖真正的生成错误。
      }
    }
    appendRunLog({
      bookId, runId, from: start, to: end, created, skipped, repaired: [],
      quarantined, usage, stopReason, status: runStatus, kind: '细纲',
    });
  }
  sendEvent(ctx, channel, {
    type: 'done', full: '', created, skipped, failed, runId, stopReason, usage,
  });
  return {
    ok: failed.length === 0 && !stopReason,
    created, skipped, failed, quarantined, runId,
    total: end - start + 1, stopReason, runStatus, usage,
  };
}

// 成稿后处理（清洗 / 摘要 / 修记忆 / 台账 / 日志）已抽到 novel-memory。
const {
  dedupeRepeatedParagraphs, appendContinuationText, normalizeChapterBody,
  summaryText, summaryLine, composeChapterSummaryContent, upsertChapterSummary,
  repairChapterMemory, repairAfterBodySave, upsertForeshadowLedger,
  upsertWritingCheckpoint, bodyCharCount, bodyLooksComplete,
  existingBodyLooksUsable, shouldSkipExistingBody, appendRunLog,
} = require('./novel-memory');


// 单章正文的一次模型调用：只负责把流拼成完整文本，重试与门禁在外层。
async function generateBodyOnce({ chn, model, messages, maxTokens, onDelta, onMeta }) {
  let out = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: chn.baseUrl,
    apiKey: chn.key,
    model,
    messages,
    temperature: 0.7,
    maxTokens,
    noThinking: chn.noThinking,
  })) {
    if (ev.type === 'delta') {
      out += ev.text;
      onDelta?.(ev.text);
    }
    if (ev.type === 'meta') onMeta?.(ev);
  }
  return out;
}

async function batchGenerateBodiesUnlocked(args, ctx) {
  const { bookId, fromChapter, toChapter, totalChapters, chapterWords, direction, onEvent, overwriteExisting = false } = args;
  const maxRetries = Math.max(1, Number.parseInt(String(args.maxRetries || 3), 10) || 3);
  const retryBaseDelayMs = Math.max(0, Number(args.retryBaseDelayMs ?? 1000) || 0);
  // local = 只跑确定性门禁（零成本）；model = 追加一次独立审核调用并做定向修订。
  const reviewMode = args.reviewMode === 'model' ? 'model' : 'local';
  const softThreshold = Number.isFinite(Number(args.softThreshold)) ? Number(args.softThreshold) : 3.2;
  const maxRevisions = Math.max(0, Number.parseInt(String(args.maxRevisions ?? 1), 10) || 0);
  // 默认保持历史行为：某一章彻底失败就停在原地。开启后改为隔离该章并继续，
  // 适合无人值守长跑，但会让后续章节在缺少前章正文的情况下推进。
  //   stop —— 任一章失败立即停机（旧行为，适合有人盯着）
  //   skip —— 隔离失败章节并继续，永不因单章失败停机
  //   auto —— 默认：隔离并继续，但连续失败达到 maxConsecutiveFailures 时停机
  // auto 的取舍：单章失败多半是这一章的问题（细纲太满、篇幅不达标），继续跑代价可控；
  // 连续多章失败多半是渠道/配额/上下文这类系统性问题，继续跑只会把错误扩散到整卷。
  const recoverMode = ['stop', 'skip', 'auto'].includes(String(args.recoverMode || ''))
    ? String(args.recoverMode)
    : (args.continueOnQuarantine === true ? 'skip' : 'auto');
  const continueOnQuarantine = recoverMode !== 'stop';
  const maxConsecutiveFailures = Math.max(1, Number.parseInt(String(args.maxConsecutiveFailures ?? 2), 10) || 2);
  // 重写时把上次失败原因喂回提示词，避免"同样的话再问一遍得到同样的错"。
  const escalateRetry = args.escalateRetry !== false;
  if (!bookId) throw new Error('缺少 bookId');
  const savedPlan = totalChapters || chapterWords
    ? settings.setBookPlanSettings({ bookId, totalChapters, chapterWords })
    : settings.getBookPlanSettings({ bookId });
  const plan = settings.getBookPlanSettings({ bookId });
  const end = Number.parseInt(String(toChapter || savedPlan.totalChapters || plan.totalChapters || ''), 10);
  if (!Number.isFinite(end) || end <= 0) throw new Error('请先填写本书总章节数');
  const start = Math.max(1, Number.parseInt(String(fromChapter || 1), 10) || 1);
  if (start > end) throw new Error('起始章节不能大于结束章节');
  // 单次尝试的 token 上限是"跑飞检测"而不是成本上限：按目标字数推算正常开销再乘 6 倍，
  // 正常章节远达不到，只有续写/重试进入循环时才会触发。
  const expectedChapterTokens = Math.max(8000, Math.ceil(Number(plan.chapterWords || 2400) * 1.5) + 8000);
  const maxTokensPerChapter = Math.max(0, Number(args.maxTokensPerChapter ?? 0) || 0) ||
    Math.round(expectedChapterTokens * 6);
  const maxTokensPerRun = Math.max(0, Number(args.maxTokensPerRun ?? 0) || 0);
  const relayCfg = hybridRelay.getRelayConfig(bookId);
  // 检查点模式：checkpointAfter（首次试跑 N 章停下确认）或 checkpointEvery（每写满 N 章停下确认）
  const checkpointAfter = args.checkpointAfter != null
    ? Math.max(0, Number.parseInt(String(args.checkpointAfter || 0), 10) || 0)
    : relayCfg.checkpointAfter;
  const checkpointEvery = Math.max(0, Number.parseInt(String(args.checkpointEvery || 0), 10) || 0);

  const chn = llm.activeChannel();
  if (!chn || !chn.baseUrl) throw new Error('未配置模型渠道');
  const p = pk.prompts();
  const book = one(`SELECT * FROM books WHERE id=?`, bookId);
  if (!book) throw new Error('作品不存在');
  const style = settings.getBookStyle({ bookId });
  const model = chn.model || settings.getSettings().default_model || 'deepseek-chat';
  const channel = eventChannel(onEvent);
  const indexes = chapterFileIndexes(bookId);
  const created = [];
  const skipped = [];
  const repaired = [];
  const failed = [];
  const quarantined = [];
  // 编排状态是增强项：写不进数据库时降级为原来的无状态批量，不让整个任务失败。
  // 放在前置校验之后创建，避免模型渠道未配置时留下永远 running 的僵尸任务。
  let runId = '';
  // 续跑时复用原来的 run，不新建：否则 token 账目、章节状态和失败原因会被切成两段。
  const resumeRunId = String(args.resumeRunId || '');
  if (resumeRunId) {
    const existing = orch.getRun(resumeRunId);
    if (existing && existing.bookId === String(bookId)) runId = existing.id;
  }
  if (!runId) {
    try {
      const createdRun = orch.createRun({
        bookId,
        mode: 'full',
        fromChapter: start,
        toChapter: end,
        chapterWords: plan.chapterWords,
        maxRetries,
        options: {
          continueOnQuarantine, recoverMode, reviewMode, overwriteExisting: !!overwriteExisting,
          direction: direction || '', maxTokensPerRun, maxTokensPerChapter, maxConsecutiveFailures, checkpointEvery,
        },
      });
      runId = createdRun?.id || '';
    } catch (error) {
      runId = '';
    }
  }
  let keepAlive = null;
  let summariesDirty = false;
  let foreshadowDirty = false;
  let runStatus = 'failed';
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let stopReason = '';
  let consecutiveFailures = 0;
  let latestAudit = null;
  // 单次尝试的 token 累计（含续写与审核调用），用于识别"越写越长"的失控。
  // 每次尝试开始时清零：上一次的消耗已经是沉没成本，不该让下一次尝试直接撞上限。
  let chapterTokens = 0;
  const noteFailure = () => {
    consecutiveFailures += 1;
    if (recoverMode === 'stop') return true;
    if (recoverMode === 'skip') return false;
    return consecutiveFailures >= maxConsecutiveFailures;
  };
  const assertChapterBudget = () => {
    if (maxTokensPerChapter > 0 && chapterTokens > maxTokensPerChapter) {
      throw Object.assign(
        new Error(`本次尝试累计消耗 ${chapterTokens} tokens，超过单次上限 ${maxTokensPerChapter}，判定为失控`),
        { code: 'TOKEN_RUNAWAY' },
      );
    }
  };
  try {
    for (let n = start; n <= end; n++) {
      throwIfCancelled(bookId);
      if (runId) orch.ensureChapterRun({ runId, bookId, chapterNum: n });
      const existingFile = indexes.bodies.get(n);
      const existingContent = existingFile && (!overwriteExisting || existingFile.aiOff)
        ? (manuscript.readFileFrom({ bookId, group: '正文', name: existingFile.name }) || '')
        : '';
      // 人工交棒点：到达标记的交棒章前暂停，交由作者用共创精修本章后再续跑（续跑起点本身不重复暂停）。
      if (relayCfg.handoffChapters.includes(n) && !(resumeRunId && n === start) && !shouldSkipExistingBody(existingFile, existingContent, overwriteExisting)) {
        stopReason = `已到达第 ${n} 章人工交棒点，暂停等待共创精修后从状态页续跑`;
        runStatus = 'paused_checkpoint';
        if (runId) orch.pauseAtCheckpoint(runId, stopReason);
        sendEvent(ctx, channel, { type: 'step', index: n, kind: 'checkpoint', title: stopReason });
        break;
      }
      if (shouldSkipExistingBody(existingFile, existingContent, overwriteExisting)) {
        const memory = repairChapterMemory(bookId, n, indexes.outlines.get(n), existingContent);
        if (memory) {
          repaired.push({ n, kind: memory });
          const repairedKinds = new Set(memory.split('+'));
          if (repairedKinds.has('summary') || repairedKinds.has('volume')) summariesDirty = true;
          if (repairedKinds.has('summary') || repairedKinds.has('continuity')) foreshadowDirty = true;
        }
        skipped.push({ n, name: existingFile.name });
        if (runId) {
          orch.markChapterCommitted({
            runId, bookId, chapterNum: n,
            title: String(existingFile.name || '').replace(/\.md$/i, ''),
            bodyPath: existingFile.name,
            bodyChars: bodyCharCount(existingContent),
            quality: { gate: 'skipped', reason: existingFile.aiOff ? 'ai-off' : 'existing-body' },
            attemptCount: 0,
          });
        }
        const reason = existingFile.aiOff ? '已标记禁止 AI 修改' : '已有正文';
        sendEvent(ctx, channel, { type: 'step', index: n, title: `第${n}章${reason}，保留原文并跳过`, kind: 'skip' });
        if ((n - start + 1) % BATCH_YIELD_EVERY === 0) await yieldBatch();
        continue;
      }

      let outline = readOutlineFile(bookId, indexes.outlines.get(n));
      let outlineValue = outline?.value || null;
      if (!outline || !outlineLooksComplete(outlineValue)) {
        sendEvent(ctx, channel, { type: 'step', index: n, title: `第${n}章细纲缺失，正在按需补齐`, kind: 'outline' });
        let generated;
        try {
          generated = await orch.executeWithRetry({
            runId, bookId, chapterNum: n, phase: 'outline', maxAttempts: maxRetries, baseDelayMs: retryBaseDelayMs,
            shouldRetry: (error, kind) => !['cancelled', 'auth', 'context', 'budget'].includes(kind),
            onRetry: ({ error, attemptNo, delayMs }) => sendEvent(ctx, channel, {
              type: 'step', index: n, kind: 'retry',
              title: `第${n}章细纲生成失败（${String(error.message || error).slice(0, 60)}），${Math.round(delayMs / 1000)} 秒后第 ${attemptNo + 1} 次重试`,
            }),
            task: async (_attemptNo, recordUsage) => {
              const result = await generateOutlineForChapter({
                bookId, n, end, plan, direction, chn, model, book, style, ctx, channel, indexes,
                // 全托管模式下细纲与规划调用同样要进账，否则整轮预算刹车看不见这部分消耗。
                onUsage: recordUsage,
              });
              if (!result.ok) {
                throw Object.assign(new Error(result.message || '细纲生成失败'), { code: 'QUALITY_GATE' });
              }
              return result;
            },
          });
        } catch (error) {
          if (error && error.code === 'BATCH_CANCELLED') throw error;
          const message = error instanceof Error ? error.message : String(error);
          log.warn('novel', `第${n}章细纲（正文前置）失败：${message}`, error);
          failed.push({ n, message });
          quarantined.push({ n, phase: 'outline', message });
          if (runId) orch.setChapterStatus(runId, n, 'quarantined', { bookId, error: message });
          sendEvent(ctx, channel, { type: 'step', index: n, title: `第${n}章细纲生成失败，本章已隔离`, kind: 'error' });
          if (noteFailure()) {
            stopReason = `连续 ${consecutiveFailures} 章失败，已停机：${message.slice(0, 80)}`;
            break;
          }
          continue;
        }
        outlineValue = generated.outline;
        outline = { name: generated.name, content: JSON.stringify(generated.outline, null, 2) };
        indexes.outlines.set(n, { name: generated.name, aiOff: false });
      }
      if (runId) {
        orch.setChapterStatus(runId, n, 'outlined', {
          bookId,
          title: String(outlineValue?.title || `第${n}章`).trim(),
          outlinePath: outline?.name || null,
        });
      }
      const nextOutline = n < end ? readOutlineFile(bookId, indexes.outlines.get(n + 1)) : null;
      const planText = chapterPlanEntryText(bookId, n);
      const nextPlanText = !nextOutline && n < end ? chapterPlanEntryText(bookId, n + 1) : '';
      const title = String(outlineValue?.title || `第${n}章`).trim();
      const context = bookContextForOutline(bookId, n, indexes, 12000);
      const previousContext = previousChapterContext(bookId, n, indexes);
      const recalledContext = await chapterKnowledgeContext(
        bookId,
        [title, outline.content, previousContext].filter(Boolean).join('\n'),
        6000,
        n,
      );
      const auditHint = auditFeedback.auditFeedbackPrompt(bookId, { upToChapter: n - 1 });
      const anchorHint = hybridRelay.buildNovelStyleAnchorPrompt(bookId, n);
      const sys = [
        p.system ? String(p.system).trim() : '',
        generationContext(bookId, book, style, 'body'),
        String(p.skill_body || ''),
        anchorHint,
        auditHint,
        [
          '【自动正文模式】',
          '这是全书自动写作任务，禁止返回提问、选项、JSON 或写作说明。',
          `本轮只生成第${n}章正文，不要写其它章节。`,
          `全书预计 ${end} 章；本章标题为「${title}」。`,
          `本章正文目标约 ${plan.chapterWords || 2400} 字，正文主体不得提前结束；请写到完整收束并以完整句子结尾。`,
          previousContext ? '必须从上一章结尾的具体状态自然接续，保持人物位置、时间线、视角和未解决冲突一致。' : '',
          '必须遵守长期连续性状态中的人物状态、时空、既定事实和未回收线索；若资料彼此冲突，以最近正文和本章细纲为准，不得静默改写已确立事实。',
          '正文必须承接前文，并严格执行本章细纲；直接输出可发布的章节正文。',
        ].join('\n'),
      ].filter(Boolean).join('\n\n');
      const targetWords = Number(plan.chapterWords || 2400);
      const minimumWords = Math.max(320, Math.floor(targetWords * 0.85));
      const user = composeBodyPromptContext({
        bookTitle: book && book.title,
        n,
        direction,
        planText,
        outlineText: outline.content,
        nextOutlineText: nextOutline ? nextOutline.content : '',
        nextPlanText,
        context,
        previousContext,
        recalledContext,
        targetWords,
        minimumWords,
      });

      const previousBodyRaw = n > 1
        ? chapterFileContent(bookId, '正文', indexes.bodies.get(n - 1))
        : '';
      const expectedPov = String(book.pov || '');
      sendEvent(ctx, channel, { type: 'step', index: n, title: `正在生成第${n}章正文`, kind: 'body' });
      keepAlive = setInterval(() => {
        sendEvent(ctx, channel, { type: 'progress', index: n, chars: 0 });
      }, 12000);
      let body = '';
      let bodyAttempts = 0;
      let lastReview = null;
      let lastFailureText = '';
      try {
        body = await orch.executeWithRetry({
          runId, bookId, chapterNum: n, phase: 'body', maxAttempts: maxRetries, baseDelayMs: retryBaseDelayMs,
          shouldRetry: (error, kind) => !['cancelled', 'auth', 'context', 'budget'].includes(kind),
          onRetry: ({ error, attemptNo, delayMs }) => {
            lastFailureText = String(error.message || error).slice(0, 200);
            sendEvent(ctx, channel, {
              type: 'step', index: n, kind: 'retry',
              title: `第${n}章正文未通过校验（${String(error.message || error).slice(0, 60)}），${Math.round(delayMs / 1000)} 秒后第 ${attemptNo + 1} 次重写`,
            });
          },
          task: async (attemptNo, recordUsage) => {
            bodyAttempts = attemptNo;
            chapterTokens = 0;
            // 第二次起把上次被判不合格的原因写回提示词，否则同样的输入只会得到同样的错。
            const escalation = escalateRetry && attemptNo > 1 && lastFailureText
              ? [
                '【上一次尝试被判定不合格】',
                lastFailureText,
                '本次重写必须避开上一版的问题：不要复用上一版的开头、句式与收尾；不要输出任何解释、标题说明或元信息；确保正文完整收束并以完整句子结尾。',
              ].join('\n')
              : '';
            const attemptUser = escalation ? `${user}\n\n${escalation}` : user;
            const trackUsage = (raw) => {
              recordUsage(raw);
              chapterTokens += Number(raw?.prompt_tokens || raw?.promptTokens || 0) +
                Number(raw?.completion_tokens || raw?.completionTokens || 0);
            };
            // 只让第一次尝试把增量推给前端，重写不再重复刷屏。
            const streamDelta = attemptNo === 1
              ? (text) => sendEvent(ctx, channel, { type: 'delta', index: n, text })
              : null;
            let finishReason = null;
            const maxBodyTokens = Math.min(8192, Math.max(1024, Math.ceil(Number(plan.chapterWords || 2400) * 1.8)));
            let raw = await generateBodyOnce({
              chn,
              model,
              messages: [{ role: 'system', content: sys }, { role: 'user', content: attemptUser }],
              maxTokens: maxBodyTokens,
              onDelta: streamDelta,
              onMeta: (meta) => {
                if (meta.finishReason) finishReason = meta.finishReason;
                if (meta.usage) trackUsage(meta.usage);
              },
            });
            assertChapterBudget();
            // Models may stop early with a normal period. Continue until the chapter
            // reaches the configured length floor and has a complete ending.
            const attemptTargetWords = Number(plan.chapterWords || 2400);
            const attemptMinimumWords = Math.max(320, Math.floor(attemptTargetWords * 0.85));
            const maximumWords = Math.max(attemptMinimumWords, Math.ceil(attemptTargetWords * 1.25));
            let continuationCount = 0;
            while (continuationCount < 4) {
              const currentWords = bodyCharCount(raw);
              const tail = raw.trim().slice(-1);
              const hasEnding = /[。！？.!?…」』）》】\)\]"'”’]$/.test(tail);
              const needsMore = currentWords < attemptMinimumWords || !hasEnding || finishReason === 'length';
              if (!needsMore || (currentWords >= maximumWords && hasEnding)) break;
              continuationCount += 1;
              const remaining = Math.max(600, attemptTargetWords * 1.08 - currentWords);
              const continuationMaxTokens = Math.min(8192, Math.max(1024, Math.ceil(remaining * 1.7)));
              const continuation = await generateBodyOnce({
                chn,
                model,
                messages: composeContinuationMessages({
                  system: sys,
                  user,
                  raw,
                  currentWords,
                  targetWords: attemptTargetWords,
                  minimumWords: attemptMinimumWords,
                }),
                maxTokens: continuationMaxTokens,
                onDelta: streamDelta,
                // 续写同样要进账并刷新截断信号：漏记会让整轮预算和单章失控检测都看不见这部分消耗。
                onMeta: (meta) => {
                  if (meta.finishReason) finishReason = meta.finishReason;
                  if (meta.usage) trackUsage(meta.usage);
                },
              });
              if (!continuation.trim()) break;
              const merged = appendContinuationText(raw, continuation);
              if (merged.length - raw.length < 40) break;
              raw = merged;
              assertChapterBudget();
            }
            raw = dedupeRepeatedParagraphs(raw);
            const candidate = normalizeChapterBody(raw, title, n);
            if (!candidate) {
              throw Object.assign(new Error('模型返回的正文为空'), { code: 'QUALITY_GATE' });
            }

            // 第一层：确定性门禁。轻度可修缺陷先走局部自愈，修不动再整章重写。
            let effectiveCandidate = candidate;
            let gate = quality.runLocalGate({
              bookId, body: effectiveCandidate, outline: outlineValue, previousBody: previousBodyRaw,
              targetWords: plan.chapterWords, expectedPov,
            });
            if (!gate.passed && selfHeal.isSelfHealable(gate)) {
              const healed = await selfHeal.trySelfHeal({
                bookId, body: effectiveCandidate, gate, chn, model, outline: outlineValue,
                previousBody: previousBodyRaw, title, chapterNum: n, targetWords: plan.chapterWords,
                expectedPov, normalizeBody: normalizeChapterBody, onUsage: trackUsage,
              });
              if (healed.healed) { effectiveCandidate = healed.body; gate = healed.gate; }
            }
            if (!gate.passed) {
              if (runId) {
                orch.recordReview({
                  runId, bookId, chapterNum: n, attemptNo,
                  review: { passed: false, score: gate.score, issues: gate.issues, metrics: { ...gate.metrics, stage: 'local' } },
                });
              }
              throw Object.assign(new Error(`质量门禁未通过：${gate.summary}`), { code: 'QUALITY_GATE', gate });
            }

            let finalBody = effectiveCandidate;
            if (reviewMode === 'model') {
              // 第二层：独立审核调用。硬性不通过必须重写；软性偏低做定向修订。
              let review = await quality.reviewWithModel({
                channel: chn, model, body: finalBody, outline: outlineValue,
                previousBody: previousBodyRaw, targetWords: plan.chapterWords, onUsage: trackUsage,
              });
              if (review && !review.passed) {
                if (runId) orch.recordReview({ runId, bookId, chapterNum: n, attemptNo, review });
                throw Object.assign(new Error(`质量审核未通过：${review.summary}`), { code: 'QUALITY_GATE' });
              }
              if (review) {
                let revisions = 0;
                while (review.score < softThreshold && revisions < maxRevisions) {
                  revisions += 1;
                  const revised = await quality.reviseChapter({
                    channel: chn, model, body: finalBody,
                    issues: review.issues.filter((item) => item.message),
                    targetWords: plan.chapterWords, onUsage: trackUsage,
                  });
                  if (!revised) break;
                  // 修订稿同样要过一遍标题规范化与本地门禁，否则会绕过格式检查。
                  const revisedBody = normalizeChapterBody(revised, title, n);
                  const regate = quality.runLocalGate({
                    bookId, body: revisedBody, outline: outlineValue, previousBody: previousBodyRaw,
                    targetWords: plan.chapterWords, expectedPov,
                  });
                  if (!regate.passed) break;
                  const second = await quality.reviewWithModel({
                    channel: chn, model, body: revisedBody, outline: outlineValue,
                    previousBody: previousBodyRaw, targetWords: plan.chapterWords, onUsage: trackUsage,
                  });
                  if (!second || !second.passed || second.score <= review.score) break;
                  finalBody = revisedBody;
                  review = second;
                }
                lastReview = review;
                if (runId) orch.recordReview({ runId, bookId, chapterNum: n, attemptNo, review });
              }
            } else if (runId) {
              orch.recordReview({
                runId, bookId, chapterNum: n, attemptNo,
                review: { passed: true, score: gate.score, issues: gate.issues, metrics: { ...gate.metrics, stage: 'local' } },
              });
            }
            return finalBody;
          },
        });
      } catch (error) {
        // 取消不是章节的错，不能把它记成隔离。
        if (error && error.code === 'BATCH_CANCELLED') throw error;
        const message = error instanceof Error ? error.message : String(error);
        failed.push({ n, message });
        quarantined.push({ n, phase: 'body', message });
        if (runId) orch.setChapterStatus(runId, n, 'quarantined', { bookId, error: message, attemptCount: bodyAttempts });
        sendEvent(ctx, channel, { type: 'step', index: n, title: `第${n}章正文生成失败，本章已隔离`, kind: 'error' });
        if (noteFailure()) {
          stopReason = `连续 ${consecutiveFailures} 章失败，已停机：${message.slice(0, 80)}`;
          break;
        }
        continue;
      } finally {
        clearInterval(keepAlive);
        keepAlive = null;
      }

      const name = `第${n}章.md`;
      if (runId) {
        const qualityInfo = {
          gate: 'passed',
          reviewMode,
          chars: bodyCharCount(body),
          targetWords: Number(plan.chapterWords || 2400),
          attempts: bodyAttempts,
          score: lastReview ? lastReview.score : null,
          dimensions: lastReview && lastReview.dimensions ? lastReview.dimensions : null,
        };
        orch.setChapterStatus(runId, n, 'reviewed', {
          bookId, title, bodyChars: qualityInfo.chars, quality: qualityInfo, attemptCount: bodyAttempts,
        });
      }
      manuscript.writeFileTo({ bookId, group: '正文', name, content: body });
      upsertChapterSummary(bookId, n, outlineValue || { title, goal: '', scenes: [], hook: '' }, body);
      summariesDirty = true;
      foreshadowDirty = true;
      if (n % SUMMARY_SNAPSHOT_CHAPTERS === 0) upsertForeshadowLedger(bookId);
      upsertWritingCheckpoint(bookId, n, name, body);
      indexes.bodies.set(n, { name, aiOff: false });
      created.push({ n, name, title });
      if (runId) {
        orch.markChapterCommitted({
          runId, bookId, chapterNum: n, title,
          outlinePath: outline?.name || null,
          bodyPath: name,
          bodyChars: bodyCharCount(body),
          quality: {
            gate: 'passed', reviewMode, chars: bodyCharCount(body), attempts: bodyAttempts,
            score: lastReview ? lastReview.score : null,
          },
          attemptCount: bodyAttempts,
        });
      }
      // 每 10 章做跨章审计，每卷末做全局审计。审计只报告，不阻断生成。
      if (n % audit.WINDOW_SIZE === 0) {
        try {
          const report = audit.auditWindow({
            bookId, fromChapter: Math.max(start, n - audit.WINDOW_SIZE + 1), toChapter: n,
          });
          audit.save(report);
          audit.appendReportToFile({ bookId, report });
          latestAudit = report;
          if (report.issues.length) {
            sendEvent(ctx, channel, {
              type: 'step', index: n, kind: 'audit',
              title: `第${report.fromChapter}-${report.toChapter}章审计：${report.issues[0].message}`,
            });
          }
        } catch (error) { /* 审计是附加能力，不能影响正文落盘 */ }
      }
      if (n % audit.VOLUME_SIZE === 0) {
        try {
          const report = audit.auditVolume({ bookId, volumeNum: Math.ceil(n / audit.VOLUME_SIZE) });
          audit.save(report);
          audit.appendReportToFile({ bookId, report });
          latestAudit = report;
          if (report.issues.length) {
            sendEvent(ctx, channel, {
              type: 'step', index: n, kind: 'audit',
              title: `第${report.metrics.volume}卷审计：${report.issues[0].message}`,
            });
          }
        } catch (error) { /* 同上 */ }
      }
      sendEvent(ctx, channel, { type: 'step', index: n, title: `已保存第${n}章正文`, kind: 'done', name });
      consecutiveFailures = 0;
      // 检查点暂停：试跑前 N 章或每写满 N 章主动停下让作者验收，再一键续跑
      const hitCheckpoint = n < end && ((checkpointAfter > 0 && !resumeRunId && created.length >= checkpointAfter)
        || (checkpointEvery > 0 && created.length >= checkpointEvery));
      if (hitCheckpoint) {
        stopReason = `已到达检查点（本次新写 ${created.length} 章至第 ${n} 章），暂停等待作者验收，可随时续跑`;
        runStatus = 'paused_checkpoint';
        if (runId) orch.pauseAtCheckpoint(runId, stopReason);
        sendEvent(ctx, channel, { type: 'step', index: n, kind: 'checkpoint', title: stopReason });
        break;
      }
      // 整轮预算：超限就保留断点暂停，而不是把剩下的章节全跑成失败。
      if (maxTokensPerRun > 0) {
        const spent = runId ? orch.runUsage(runId).totalTokens : chapterTokens;
        if (spent >= maxTokensPerRun) {
          stopReason = `累计消耗 ${spent} tokens 已达到上限 ${maxTokensPerRun}`;
          runStatus = 'paused_budget';
          if (runId) orch.pauseRun(runId, stopReason);
          sendEvent(ctx, channel, {
            type: 'step', index: n, kind: 'budget',
            title: `已达到本轮 token 上限（${spent}/${maxTokensPerRun}），任务暂停，可从第 ${n + 1} 章续跑`,
          });
          break;
        }
      }
    }
    if (runStatus !== 'paused_budget' && runStatus !== 'paused_checkpoint') runStatus = quarantined.length ? 'quarantined' : 'completed';
  } catch (error) {
    runStatus = error && error.code === 'BATCH_CANCELLED' ? 'cancelled' : 'failed';
    throw error;
  } finally {
    if (keepAlive) clearInterval(keepAlive);
    // This is a cheap no-op when the materialized file is current, and closes
    // the crash window where SQLite was updated but Markdown was not.
    materializeChapterSummaries(bookId);
    if (foreshadowDirty) upsertForeshadowLedger(bookId);
    // 取消和异常路径同样要留痕，所以日志写在 finally 里而不是 return 之前。
    usage = runId ? orch.runUsage(runId) : { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    appendRunLog({
      bookId, runId, from: start, to: end, created, skipped, repaired,
      quarantined, usage, stopReason, status: runStatus,
    });
    if (runId) {
      try {
        if (runStatus === 'completed') orch.completeRun(runId);
        else if (runStatus === 'cancelled') orch.cancelRun(runId, '任务已取消');
        else if (runStatus === 'paused_budget' || runStatus === 'paused_checkpoint') { /* 循环里已暂停，保留断点等续跑 */ }
        else if (runStatus === 'quarantined') orch.quarantineRun(runId, failed[failed.length - 1]?.message || '存在被隔离的章节');
        else orch.quarantineRun(runId, failed[failed.length - 1]?.message || '生成中断');
      } catch (error) {
        // 编排状态写不进去不应掩盖真正的生成错误。
      }
    }
  }
  sendEvent(ctx, channel, {
    type: 'done', full: '', created, skipped, repaired, failed, quarantined, runId, stopReason, usage,
  });
  // 自动送评审团：只对本次新写的章节各跑一轮（只出意见、不自动改稿）。
  // 放在 finally 之后：评审失败不该把「正文已生成」的批次改判为失败。
  let autoReview = null;
  // quarantined = 个别章被隔离，但本次新写成的章仍应送评；
  // 取消 / 预算暂停 / 异常失败时不自动送评，避免作者已叫停后继续产生费用。
  if ((runStatus === 'completed' || runStatus === 'quarantined') && created.length) {
    try {
      autoReview = await require('./review-engine').autoReviewNovelChapters({
        bookId, idxs: created.map((item) => item.n), panelReview: args.panelReview,
        // 作者在自动评审期间点「停止」：跑完当前章就收手，不再继续产生费用。
        shouldStop: () => batchCancellations.has(String(bookId)),
      });
      if (autoReview && autoReview.panel) {
        const failedChapters = autoReview.sections.filter((item) => item.error);
        let title = `已送出评审团（${autoReview.panel}）：${autoReview.reviewed} 章有意见`;
        if (autoReview.capped) {
          title += `；本次只自动评审前 ${autoReview.maxItems} 章（共 ${autoReview.requested} 章），其余请在评审页手动发起`;
        }
        if (autoReview.budgetExhausted) {
          title += `；自动评审总预算 ${autoReview.tokenBudget.toLocaleString('zh-CN')} tokens 已用完（本轮已花 ${autoReview.tokensUsed.toLocaleString('zh-CN')}），`
            + `剩余 ${autoReview.notRun} 章未送评，可在评审页手动发起或调高预算`;
        }
        if (autoReview.cancelled) {
          title += `；已按「停止」中断，剩余 ${autoReview.notRun} 章未送评`;
        }
        if (failedChapters.length) {
          title += `；${failedChapters.length} 章未能评审（${failedChapters[0].error}）`;
        }
        sendEvent(ctx, channel, { type: 'step', index: 0, kind: 'review', title });
      }
    } catch (error) { /* 评审是增强项，不影响本次生成结果 */ }
  }
  return {
    ok: failed.length === 0 && !stopReason,
    created, skipped, repaired, failed, quarantined, runId,
    total: end - start + 1, stopReason, runStatus, usage, latestAudit, autoReview,
  };
}

async function batchGenerateOutlines(args, ctx) {
  batchCancellations.delete(String(args.bookId || ''));
  return withBatchTaskLock(args.bookId, '批量生成细纲', () => batchGenerateOutlinesUnlocked(args, ctx));
}

async function batchGenerateBodies(args, ctx) {
  batchCancellations.delete(String(args.bookId || ''));
  return withBatchTaskLock(args.bookId, '批量生成正文', () => batchGenerateBodiesUnlocked(args, ctx));
}

async function batchGenerateFull(args, ctx) {
  const { bookId } = args || {};
  batchCancellations.delete(String(bookId || ''));
  try {
    return await withBatchTaskLock(bookId, '全 AI 托管', async () => {
      if (!hasReadySetupDocs(bookId)) {
        throw new Error('设定尚未就绪：请先完成 AI 共创并保存剧情大纲，以及世界观或人物库');
      }
      // 长篇托管采用逐章滚动：规划当前窗口 -> 细纲 -> 正文 -> 审核 -> 摘要/伏笔归档。
      // 不预先生成全书细纲，因此任何一章完成后都可以安全中断并从下一章续写。
      // 无人值守路径默认开启模型审核，显式传入的 reviewMode 优先。
      // 全托管就是无人值守路径：默认给一个宽松的 token 上限（约 600 章的量），
      // 超限只是暂停并可续跑，但能挡住"重试死循环烧穿账单"这一种最坏情况。
      const body = await batchGenerateBodiesUnlocked({
        reviewMode: 'model',
        maxTokensPerRun: 8000000,
        ...args,
      }, ctx);
      return {
        ok: body.ok,
        phase: 'rolling',
        outline: null,
        body,
        created: body.created,
        skipped: body.skipped,
        failed: body.failed,
        // 全托管跑完必须交代下一步。
        // 无人值守最容易死在收尾：跑完几十章，前端只报一个「已完成」，
        // 作者既不知道还差多少章，也不知道该去体检、该去导出、还是该续写。
        nextSteps: novelBatchSteps({ bookId, body }),
      };
    });
  } finally {
    batchCancellations.delete(String(bookId || ''));
  }
}

// 小说全托管的收尾方向：按「还差多少章」分流，而不是永远推「再写一章」。
// 一本书是有终点的。到了终点还只给「继续写」，作者永远走不到收尾那一步，
// 观感就是「一直在写，不知道什么时候算完」——这和正文阶段的收尾分流是同一条原则。
function novelBatchSteps({ bookId, body }) {
  const failed = Array.isArray(body && body.failed) ? body.failed.length : 0;
  if (failed) {
    return [
      { label: '重写失败的那几章', prompt: '把这次没写出来的章节重写一遍', skill: '展开正文写作' },
      { label: '先看哪些章失败了', prompt: '把这次失败和隔离的章节、原因列成清单给我', skill: '设定一致性检查' },
    ];
  }
  let total = 0;
  let written = 0;
  try {
    total = Number(settings.getBookPlanSettings({ bookId }).totalChapters) || 0;
    // 章数以数据库里的 book 行为准：全托管刚写完时，文件系统扫描会慢半拍，
    // 用 chapter_count 才能反映「这一轮刚写的」章节。
    const row = require('./db').one(`SELECT chapter_count FROM books WHERE id=?`, String(bookId || ''));
    written = Number(row && row.chapter_count) || 0;
  } catch (e) { total = 0; written = 0; }
  const done = !total || written >= total;
  if (done) {
    return [
      { label: '全书体检一遍', prompt: '从头到尾检查一遍全书：设定冲突、伏笔没回收、人物前后不一致的地方，列成清单给我', skill: '设定一致性检查' },
      { label: '列主线伏笔回收清单', prompt: '把全书还没回收的伏笔和悬念列成清单，标出建议在哪一章收', skill: '剧情推演' },
      { label: '再写一章', prompt: '计划章数已经写完，再往下写一章', skill: '小说细纲生成' },
    ];
  }
  const left = total ? total - written : 0;
  return [
    { label: left ? `接着写剩下的 ${left} 章` : '接着往下写', prompt: '继续往下写，接续上一章结尾', skill: '展开正文写作' },
    { label: '先歇一下，看看进度', prompt: '现在全书写到哪了，还差多少章，有哪些伏笔没回收', skill: '剧情推演' },
  ];
}

function cancelBatch({ bookId }) {
  if (bookId) batchCancellations.add(String(bookId));
  return { ok: true };
}

// 无人值守长跑的可观测面：能查进度、能看隔离章节、能从断点续跑。
function generationRunStatus({ runId, bookId }) {
  let targetId = String(runId || '').trim();
  if (!targetId) {
    if (!bookId) throw new Error('缺少 runId 或 bookId');
    const active = orch.findResumableRun(bookId);
    const fallback = active || one(`SELECT id FROM generation_runs WHERE book_id=? ORDER BY updated_at DESC LIMIT 1`, bookId);
    targetId = String(fallback?.id || '');
  }
  if (!targetId) {
    return {
      run: null, chapters: [], chapterStats: {}, quarantined: [],
      attempts: { total: 0, failed: 0, promptTokens: 0, completionTokens: 0 },
      reviews: { total: 0, failed: 0, averageScore: null },
    };
  }
  const diagnostics = orch.runDiagnostics(targetId);
  if (!diagnostics) throw new Error('生成任务不存在');
  return diagnostics;
}

function runConsistencyAudit({ bookId, scope = 'window', fromChapter, toChapter, volumeNum } = {}) {
  if (!bookId) throw new Error('缺少 bookId');
  const report = scope === 'volume'
    ? audit.auditVolume({ bookId, volumeNum })
    : audit.auditWindow({ bookId, fromChapter, toChapter });
  audit.save(report);
  // 手动审计同样要留下可读产物，否则报告只躺在数据库里没人看得见。
  audit.appendReportToFile({ bookId, report });
  return report;
}

module.exports = {
  runSmart, genChapterOutline, batchGenerateOutlines, batchGenerateBodies, batchGenerateFull,
  cancelBatch, generationRunStatus, runConsistencyAudit,
  repairAfterBodySave, yieldBatch,
  __test: {
    batchGenerateOutlinesUnlocked, batchGenerateBodiesUnlocked,
    normalizeChapterBody, composeChapterSummaryContent, upsertChapterSummary, dedupeRepeatedParagraphs,
    appendContinuationText, bodyCharCount, bodyLooksComplete,
    existingBodyLooksUsable, shouldSkipExistingBody, repairChapterMemory,
    novelBatchSteps, appendRunLog,
  },
};

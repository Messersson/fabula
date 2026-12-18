'use strict';

// AI 评审机制：多厂商评审团 → 交叉验证 → 迭代优化。
//
// 设计边界（决定了它能扩展到哪里）：
//   1. **不认识工作台**。引擎只处理「作品」= {workbench, workId, sectionIdx, text}。
//      文档与小说各自提供两个适配器：读正文、写回修改。加第三个工作台时只加适配器，
//      评审流程、交叉验证、Skill 体系、轮次记录全部复用。
//   2. **不新建调用层**。评审员的模型来自用户已配置的渠道（`llm.channelList()`），
//      按 `channel_id` 显式指定——这正是现有 API 系统该承担的鉴权/配额/路由，
//      评审机制只负责「谁、按什么角色、按什么标准、审什么」。
//   3. **独立性靠结构保证，不靠提示词**。每位评审员各自一次调用、各自一份提示词、
//      互不可见；汇总发生在全部返回之后（`Promise.all`），任何评审员都拿不到别人的结论。
//   4. **可追溯**。每轮落 `review_rounds` + `review_opinions` + `review_decisions`：
//      谁说了什么、哪条被采纳、为什么没采纳、改前改后是什么，都能查回来。

const crypto = require('node:crypto');
const { q, one, run, transaction } = require('./db');
const llm = require('./llm');
const quality = require('./doc-quality');
const { chapterNumberFromName } = require('./chapter-names');
const {
  REVIEW_TEXT_MAX_CHARS, APPLY_INPUT_MAX_CHARS, APPLY_MIN_KEEP_RATIO, AUTO_REVIEW_LIMIT,
  SEVERITY_WEIGHT,
} = require('./review-limits');

// 评审员的 token 预算与严重度标签：这些是「跑一轮」的参数，留在引擎里。
const DEFAULT_REVIEWER_TOKENS = 3000;
const MIN_REVIEWER_TOKENS = 600;
// 一轮里评审员发言之外的两笔固定开销：组长仲裁 + 落改可行性评估（各 maxTokens 1200）。
// 自动评审的总预算必须把它们一起预留，否则「额度刚好够评审员」的最后一轮会在裁决阶段花超。
const ROUND_DECISION_TOKENS = 2400;
const SEVERITY_LABEL = { fatal: '致命', major: '重要', minor: '一般' };
// SEVERITY_WEIGHT 定义在 review-limits，与交叉验证共用同一份。
// MAX_REVIEWERS / WORKBENCH_LABEL / SKILL_KINDS / idOf / nowMs 随配置域一起搬到 review-panel。

// ---------- 配置域（设置 / 默认技能 / 评审团 / 评审库） ----------
// 已抽到 review-panel：这些全是配置读写，不调模型、不读稿件。
// 引擎只在一轮开始时查一次面板与技能，之后就是纯流程。
const {
  MAX_REVIEWERS, WORKBENCH_LABEL, SKILL_KINDS,
  idOf, nowMs, readSetting, writeSetting,
  isEnabled, setEnabled, setScope, enableState,
  autoReviewBudget, setAutoReviewBudget,
  DEFAULT_SKILLS, defaultSkillsFor, scopeStates, deleteWorkData,
  listChannels, channelOf, VENDOR_MARKS, MODEL_MARKS, genericLabelFor,
  normalizeReviewer, savePanel, getPanel, listPanels, deletePanel, panelWarnings, defaultPanel,
  parseAppliesTo, parseWeights, mergeWeights,
  saveSkill, getSkill, listSkills, deleteSkill, setSkillEnabled, listSkillVersions, rollbackSkillVersion,
  setSkillReviewers, reviewerIdsOfSkill, skillsBoundTo, listAllReviewers,
  scopeMatches, skillsFor, checkCompatibility,
} = require('./review-panel');


// ---------- 作品适配器 ----------
// 已抽到 review-work：工作台差异（文档 vs 小说）是独立关注点，
// 与「怎么评审」无关。这里只做转发，引擎其余部分不受影响。
const {
  intentOfDoc, intentOfNovel, docWork, novelWork,
  NOVEL_TARGETS, normalizeTarget, sortedNovelFiles, novelTargets,
  novelFilesFor, novelChapterOrdinal, resolveWork, rewriteWork,
} = require('./review-work');


// ---------- 评审员调用 ----------

function buildReviewerPrompt({ reviewer, work, skills, roundNo }) {
  const skillBlocks = [];
  if (skills.method.length) {
    skillBlocks.push(['【评审技能（方法论：先按这个框架审）】',
      skills.method.map((item) => `- ${item.name}：${item.body}`).join('\n')].join('\n'));
  }
  if (skills.style.length) {
    skillBlocks.push(['【评审风格（怎么表达）】',
      skills.style.map((item) => `- ${item.name}：${item.body}`).join('\n')].join('\n'));
  }
  if (skills.focus.length) {
    skillBlocks.push(['【评审重点（审什么，按此排序）】',
      skills.focus.map((item) => `- ${item.name}：${item.body}`).join('\n')].join('\n'));
  }
  const weights = skills.weights || {};
  const weightEntries = Object.entries(weights);
  if (weightEntries.length) {
    skillBlocks.push([
      '【维度权重（按此加权，不要自己平均）】',
      weightEntries.map(([name, value]) => `- ${name}：${value}`).join('\n'),
      '请为每个维度单独给 0~100 分并写进 dimensions；总分由系统按权重算出，你不用自己算总分。',
    ].join('\n'));
  }
  const sys = [
    `你是「${reviewer.name}」，一位独立评审员。`,
    reviewer.persona ? `【角色人设】${reviewer.persona}` : '',
    reviewer.specialty ? `【评审专长】${reviewer.specialty}` : '',
    reviewer.style ? `【风格偏好】${reviewer.style}` : '',
    `【作品类型】${work.typeName}`,
    ...skillBlocks,
    '【评审纪律】',
    '1. 只依据正文判断。正文没写的内容不要臆测为「应该有」，也不要替作者补写。',
    '2. 禁止空泛评论：「可以更深入」「有待提升」「建议加强」这类话一律不要。',
    '3. 每条问题必须指出位置（第几段/哪一句），并给出一条可执行的修改动作。',
    '4. 这是第 ' + roundNo + ' 轮评审。如果上一轮的意见已经改好，不要重复提同样的问题。',
    '5. 只输出 JSON，不要任何解释文字或代码围栏。',
  ].filter(Boolean).join('\n');
  const user = [
    `【作品】${work.title}`,
    `【正文】\n${String(work.text || '').slice(0, REVIEW_TEXT_MAX_CHARS)}`,
    '【输出格式（严格按此 JSON）】',
    '{"score": 78, "grade": "B", "summary": "3~5 句总体判断",',
    ' "highlights": [{"text": "亮点是什么", "why": "为什么好"}],',
    ' "issues": [{"severity": "fatal|major|minor", "dimension": "维度名", "text": "问题是什么", "where": "第几段"}],',
    ' "suggestions": [{"issue": "对应哪条问题", "change": "改什么", "how": "怎么改", "why": "为什么"}],',
    ' "dimensions": [{"name": "维度名（与评审重点/权重里的叫法一致）", "score": 75}],',
    ' "priority": ["按对质量提升的贡献排序的条目"],',
    ' "focus": ["本轮聚焦的维度"]}',
    '要求：issues 最多 8 条，按严重度排序；severity 只能是 fatal / major / minor；',
    'dimension 用该作品类型的通用维度（论文：论点论据/逻辑结构/数据引用/学术表达；',
    '小说：情节/人物/节奏/文笔；申报书：条件匹配/目标可行性/预算合理性/格式规范）。',
  ].join('\n\n');
  return { sys, user };
}

function clampScore(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function normalizeSeverity(value) {
  const text = String(value || '').toLowerCase();
  if (/fatal|致命|严重/.test(text)) return 'fatal';
  if (/major|重要|较大/.test(text)) return 'major';
  return 'minor';
}

// 按维度权重算总分：只对评审员真的给了分的维度加权，
// 没给分的维度不参与（按 0 分会把它当成「很差」，按 100 又会放水）。
// 没有权重时返回 null，由调用方退回模型自报的总分。
function weightedScore(dimensions, weights) {
  const map = weights || {};
  if (!Object.keys(map).length) return null;
  if (!Array.isArray(dimensions) || !dimensions.length) return null;
  let sum = 0;
  let totalWeight = 0;
  for (const item of dimensions) {
    const weight = Number(map[item.name]);
    if (!Number.isFinite(weight) || weight <= 0) continue;
    sum += Number(item.score) * weight;
    totalWeight += weight;
  }
  if (!totalWeight) return null;
  return Math.max(0, Math.min(100, Math.round(sum / totalWeight)));
}

function normalizeOpinion(parsed, { reviewer, channel, latencyMs, tokens, raw, weights = {} }) {
  const issues = (Array.isArray(parsed && parsed.issues) ? parsed.issues : [])
    .map((item) => {
      if (typeof item === 'string') return { severity: 'major', dimension: '综合', text: item.trim().slice(0, 240), where: '' };
      return {
        severity: normalizeSeverity(item && item.severity),
        dimension: String(item && item.dimension || '综合').trim().slice(0, 20),
        text: String(item && item.text || '').trim().slice(0, 240),
        where: String(item && item.where || '').trim().slice(0, 40),
      };
    })
    .filter((item) => item.text)
    .sort((a, b) => (SEVERITY_WEIGHT[b.severity] || 0) - (SEVERITY_WEIGHT[a.severity] || 0))
    .slice(0, 8);
  const highlights = (Array.isArray(parsed && parsed.highlights) ? parsed.highlights : [])
    .map((item) => (typeof item === 'string'
      ? { text: item.trim().slice(0, 160), why: '' }
      : { text: String(item && item.text || '').trim().slice(0, 160), why: String(item && item.why || '').trim().slice(0, 160) }))
    .filter((item) => item.text).slice(0, 6);
  const suggestions = (Array.isArray(parsed && parsed.suggestions) ? parsed.suggestions : [])
    .map((item) => ({
      issue: String(item && item.issue || '').trim().slice(0, 160),
      change: String(item && item.change || '').trim().slice(0, 200),
      how: String(item && item.how || '').trim().slice(0, 200),
      why: String(item && item.why || '').trim().slice(0, 200),
    }))
    .filter((item) => item.change).slice(0, 8);
  const dimensions = (Array.isArray(parsed && parsed.dimensions) ? parsed.dimensions : [])
    .map((item) => ({
      name: String(item && item.name || '').trim().slice(0, 20),
      score: clampScore(item && item.score),
    }))
    .filter((item) => item.name && item.score != null)
    .slice(0, 12);
  const weighted = weightedScore(dimensions, weights);
  return {
    reviewerId: reviewer.id,
    reviewerName: reviewer.name,
    modelLabel: reviewer.modelLabel || channel.label,
    // 有权重时用系统算的分：模型自报的总分经常和它自己的分维度分对不上。
    score: weighted != null ? weighted : clampScore(parsed && parsed.score),
    scoreBasis: weighted != null ? 'weighted' : 'model',
    dimensions,
    grade: String(parsed && parsed.grade || '').trim().slice(0, 8),
    summary: String(parsed && parsed.summary || '').trim().slice(0, 600),
    highlights, issues, suggestions,
    focus: (Array.isArray(parsed && parsed.focus) ? parsed.focus : []).map((item) => String(item).trim().slice(0, 40)).filter(Boolean).slice(0, 8),
    priority: (Array.isArray(parsed && parsed.priority) ? parsed.priority : []).map((item) => String(item).trim().slice(0, 160)).filter(Boolean).slice(0, 8),
    latencyMs, tokens, raw: String(raw || '').slice(0, 8000), error: '',
  };
}

async function callReviewer({ reviewer, work, skills, roundNo, signal = null, maxTokens = DEFAULT_REVIEWER_TOKENS }) {
  const channel = channelOf(reviewer.channelId);
  const { sys, user } = buildReviewerPrompt({ reviewer, work, skills, roundNo });
  const started = nowMs();
  let raw = '';
  let tokens = 0;
  for await (const ev of llm.chatCompletion({
    baseUrl: channel.baseUrl, apiKey: channel.key, model: channel.model || '',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.4, maxTokens, signal: signal || undefined,
  })) {
    if (ev.type === 'delta') raw += ev.text;
    if (ev.type === 'meta' && ev.usage) {
      tokens += Number(ev.usage.prompt_tokens || 0) + Number(ev.usage.completion_tokens || 0);
    }
  }
  const latencyMs = nowMs() - started;
  const cleaned = raw.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  const parsed = llm.extractJson(cleaned) || require('./doc-craft').extractJson(cleaned);
  if (!parsed) {
    throw new Error(`评审员「${reviewer.name}」没有返回可解析的 JSON（原文前 80 字：${cleaned.slice(0, 80)}）`);
  }
  return normalizeOpinion(parsed, {
    reviewer, channel, latencyMs, tokens, raw: cleaned, weights: skills.weights || {},
  });
}

// 偶发 429/5xx/连接中断值得再试一次；401/403 这类鉴权错误重试只会多打一次。
// 返回不可解析 JSON 也重试一次，但设了每轮预算时不重试——那一次调用已经花满 token，
// 再试会突破预算上限，宁可把错误如实交给作者。
const RETRYABLE_REVIEW_ERROR = /(fetch failed|timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|network|429|(^|\D)5\d\d(\D|$))/i;
const RETRYABLE_PARSE_ERROR = /没有返回可解析的 JSON/;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    if (signal && signal.addEventListener) {
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    }
  });
}

async function callReviewerWithRetry({ allowParseRetry = true, ...args }) {
  try {
    return await callReviewer(args);
  } catch (error) {
    if (args.signal && args.signal.aborted) throw error;
    const message = String(error && error.message || error);
    const retryable = RETRYABLE_REVIEW_ERROR.test(message)
      || (allowParseRetry && RETRYABLE_PARSE_ERROR.test(message));
    if (!retryable) throw error;
    console.log(`[review] 评审员「${args.reviewer && args.reviewer.name}」首次调用失败，重试一次：${message.slice(0, 120)}`);
    await sleep(800, args.signal);
    if (args.signal && args.signal.aborted) throw error;
    return callReviewer(args);
  }
}

// ---------- 交叉验证 ----------
// 已抽到 review-cross：相似度、合并、对立判定、加权打分都是纯计算，
// 与「怎么调模型、怎么写轮次」无关，单独成模块才能单独测。
const {
  signatureOf, coreTokens, sameIssue, detectConflict,
  suggestionsFor, instructionOf, suggestionsOf, summarizeDimensions,
  crossValidate, arbitrate, pollConflict,
  SIGNATURE_RULES, OPPOSITE_PAIRS,
} = require('./review-cross');


// ---------- 轮次 ----------

function nextRoundNo({ workbench, workId, sectionIdx, target = '' }) {
  const scope = normalizeTarget(workbench, target);
  const row = one(`SELECT COALESCE(MAX(round_no),0) AS n FROM review_rounds
    WHERE workbench=? AND work_id=? AND section_idx=? AND target=?`,
    String(workbench), String(workId), Number(sectionIdx) || 0, scope);
  return (Number(row && row.n) || 0) + 1;
}

function versionOf(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 8);
}

function saveOpinion(roundId, opinion) {
  run(`INSERT INTO review_opinions(id,round_id,reviewer_id,reviewer_name,model_label,score,grade,summary,
      highlights_json,issues_json,suggestions_json,focus_json,dimensions_json,priority_json,raw,tokens,latency_ms,error)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    idOf('op'), roundId, opinion.reviewerId || '', opinion.reviewerName || '', opinion.modelLabel || '',
    opinion.score == null ? null : Number(opinion.score), opinion.grade || '', opinion.summary || '',
    JSON.stringify(opinion.highlights || []), JSON.stringify(opinion.issues || []),
    JSON.stringify(opinion.suggestions || []), JSON.stringify(opinion.focus || []),
    JSON.stringify(opinion.dimensions || []), JSON.stringify(opinion.priority || []),
    opinion.raw || '', Number(opinion.tokens) || 0, Number(opinion.latencyMs) || 0, opinion.error || '');
}

function saveDecision(roundId, decision) {
  run(`INSERT INTO review_decisions(id,round_id,kind,dimension,text,severity,reviewers_json,suggestions_json,adopted,reason,instruction)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    idOf('dc'), roundId, decision.kind, decision.dimension || '', decision.text || '',
    decision.severity || 'minor', JSON.stringify(decision.reviewers || []),
    JSON.stringify(decision.suggestions || []),
    decision.adopted ? 1 : 0, decision.reason || '', decision.instruction || '');
}

// 一轮评审的主流程。
// 运行中的轮次：roundId → { controller, cancelled, startedAt }。
// 规范第二条要求「用户可随时暂停或终止评审，已产生的记录与版本需完整保留」。
// 光有 UI 上的按钮不够：必须能真的打断正在飞的模型调用，否则「终止」只是不再显示进度。
const activeRounds = new Map();

function cancelRound(roundId) {
  const key = String(roundId || '');
  const entry = activeRounds.get(key);
  if (!entry) {
    // 不在内存里（进程重启过）：只把库里的状态改成 cancelled，避免页面一直转圈
    const row = one(`SELECT status FROM review_rounds WHERE id=?`, key);
    if (!row) return { ok: false, reason: '轮次不存在' };
    // 暂停中的轮次也可以终止：它们同样有已产生的意见，不能让用户只能「继续」不能放弃。
    if (row.status !== 'running' && row.status !== 'paused') {
      return { ok: false, reason: `这一轮已结束（${row.status}）` };
    }
    run(`UPDATE review_rounds SET status='cancelled', cancelled_at=?, finished_at=? WHERE id=?`, nowMs(), nowMs(), key);
    return { ok: true, cancelled: true, note: '进程内没有这一轮的执行体，已标记为已终止' };
  }
  entry.cancelled = true;
  try { entry.controller.abort(); } catch { /* 已经结束 */ }
  return { ok: true, cancelled: true };
}

// 暂停与终止的区别：终止丢弃后续流程，暂停保留已产生的意见，之后可以接着汇总。
// 暂停请求在「意见收集」阶段生效：等每位评审员这次调用返回（已花的钱不白花），
// 停下且不进入仲裁；继续时直接从汇总开始，不会重新调用评审员。
function pauseRound(roundId) {
  const key = String(roundId || '');
  const entry = activeRounds.get(key);
  if (entry) {
    if (entry.phase && entry.phase !== 'collecting') {
      return { ok: false, reason: '这一轮已进入汇总阶段，暂停会丢掉已完成的仲裁，建议等它完成或直接终止' };
    }
    entry.paused = true;
    return { ok: true, paused: true, note: '已请求暂停：本轮意见收集结束后停下，已产生的意见保留' };
  }
  const row = one(`SELECT status FROM review_rounds WHERE id=?`, key);
  if (!row) return { ok: false, reason: '轮次不存在' };
  if (row.status === 'paused') return { ok: true, paused: true, note: '已经是暂停状态' };
  if (row.status !== 'running') return { ok: false, reason: `这一轮已结束（${row.status}）` };
  run(`UPDATE review_rounds SET status='paused', paused_at=? WHERE id=?`, nowMs(), key);
  return { ok: true, paused: true, note: '进程内没有这一轮的执行体，已标记为暂停；继续时从意见汇总阶段开始' };
}

function isRoundRunning(roundId) {
  return activeRounds.has(String(roundId || ''));
}

// 起跑前校验：把「评审团找不到」「作品没正文」「轮次已满」这些错误
// 在**发起之前**就抛出来，页面能立刻提示，而不是先跳转再在后台静默失败。
function preflight({ workbench = 'doc', workId = '', sectionIdx = 0, panelId = '', target = '' } = {}) {
  const work = resolveWork({ workbench, workId, sectionIdx, target });
  if (!String(work.text || '').trim()) throw new Error('这份作品还没有正文，无法评审');
  // 必须先解析作品才知道它是什么类型，再拿类型去挑评审团。
  // 这里踩过：先 defaultPanel(workbench) 再解析作品，于是「绑定论文类型的评审团」
  // 永远匹配不到（docType 传的是空串），页面上显示着评审团、跑起来却报「还没有配置评审团」。
  const docType = String(work.type || '').includes(':') ? String(work.type).split(':')[1] : '';
  const panel = panelId ? getPanel(panelId) : defaultPanel(workbench, docType);
  if (!panel) {
    throw new Error(docType
      ? `还没有配置评审团：请组建一个「${docType}」类型或通用的评审团（1~3 位评审员）`
      : '还没有配置评审团：先在「评审团」里组建一个（1~3 位评审员）');
  }
  const roundNo = nextRoundNo({
    workbench: work.workbench, workId: work.workId, sectionIdx: work.sectionIdx, target: work.target,
  });
  // 终止条件之一：达到用户设定的评审轮次。到了就不再起新一轮，而不是让作者自己数。
  const maxRounds = Number(panel.maxRounds) || 0;
  if (maxRounds > 0 && roundNo > maxRounds) {
    throw new Error(`这个评审团设定了最多 ${maxRounds} 轮，已跑满（当前第 ${roundNo} 轮）。要接着评审请先调高轮次上限`);
  }
  // 每轮预算按评审人数硬切分：3 位评审员各 3000 是「单次上限」，不是「整轮上限」。
  // 设了预算就把每个人的 maxTokens 降到预算/人数，保证一轮最多花这么多。
  const tokenBudget = Math.max(0, Number(panel.tokenBudget) || 0);
  const reviewerCount = Math.max(1, (panel.reviewers || []).length);
  if (tokenBudget > 0 && tokenBudget < reviewerCount * MIN_REVIEWER_TOKENS) {
    throw new Error(`评审团每轮预算 ${tokenBudget} tokens 太低：${reviewerCount} 位评审员至少需要 ${reviewerCount * MIN_REVIEWER_TOKENS}（每人 ${MIN_REVIEWER_TOKENS}）`);
  }
  const maxTokensPerReviewer = tokenBudget > 0
    ? Math.max(MIN_REVIEWER_TOKENS, Math.floor(tokenBudget / reviewerCount))
    : DEFAULT_REVIEWER_TOKENS;
  return { work, panel, roundNo, maxRounds, tokenBudget, maxTokensPerReviewer };
}

async function runRound({ workbench = 'doc', workId = '', sectionIdx = 0, panelId = '', target = '', apply = false, onUsage = null } = {}) {
  const { work, panel, roundNo, maxRounds, tokenBudget, maxTokensPerReviewer } = preflight({ workbench, workId, sectionIdx, panelId, target });
  const roundId = idOf('rd');
  const version = versionOf(work.text);
  const controller = new AbortController();
  const state = { controller, cancelled: false, paused: false, phase: 'collecting', startedAt: nowMs() };
  activeRounds.set(roundId, state);
  run(`INSERT INTO review_rounds(id,workbench,work_id,section_idx,target,panel_id,round_no,version,status,created_at,intent,before_text,apply_flag)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    roundId, work.workbench, work.workId, work.sectionIdx, work.target, panel.id, roundNo, version, 'running',
    nowMs(), String(work.intent || '').slice(0, 1200), String(work.text || '').slice(0, 60000), apply ? 1 : 0);

  try {
    // 独立性：并发调用，各自一份提示词，汇总发生在全部返回之后
    const opinions = await Promise.all(panel.reviewers.map(async (reviewer) => {
      try {
        const skills = skillsFor({ reviewerId: reviewer.id, workType: work.type });
        return await callReviewerWithRetry({
          reviewer, work, skills, roundNo, signal: controller.signal,
          maxTokens: maxTokensPerReviewer, allowParseRetry: tokenBudget === 0,
        });
      } catch (error) {
        return {
          reviewerId: reviewer.id, reviewerName: reviewer.name, modelLabel: reviewer.modelLabel,
          score: null, grade: '', summary: '', highlights: [], issues: [], suggestions: [], focus: [],
          error: String(error && error.message || error).slice(0, 300),
        };
      }
    }));
    for (const opinion of opinions) saveOpinion(roundId, opinion);

    // 终止：已产生的意见保留，不再往下走（不仲裁、不落改）
    if (state.cancelled) return finishCancelled(roundId, opinions);
    // 暂停：意见收集完成后停下，已产生的意见保留；继续时跳过重新评审，直接汇总
    if (state.paused) return finishPaused(roundId, opinions);

    return await finalizeRound({ roundId, work, panel, roundNo, maxRounds, opinions, apply, state, onUsage });
  } catch (error) {
    if (state.cancelled) return finishCancelled(roundId, []);
    run(`UPDATE review_rounds SET status=?, error=?, finished_at=? WHERE id=?`,
      'failed', String(error && error.message || error).slice(0, 400), nowMs(), roundId);
    throw error;
  } finally {
    activeRounds.delete(roundId);
  }
}

// 汇总阶段：交叉验证 → 仲裁 → 可行性评估 → 落库 → 可选落改。
// 单列出来是为了暂停恢复时能从这里接着跑：评审员调用是最慢的一步，
// 继续一轮不应该把已经付费拿到的意见重新问一遍。
async function finalizeRound({ roundId, work, panel, roundNo, maxRounds, opinions, apply = false, state, onUsage = null }) {
  state.phase = 'finalizing';
  const controller = state.controller || new AbortController();
  const { decisions, issueCount } = crossValidate(opinions);
  let merged = await arbitrate({ work, decisions, panel, onUsage, signal: controller.signal });
  if (state.cancelled) return finishCancelled(roundId, opinions);

  // 可行性评估：对照作者意图判断「这条意见该不该采纳」。
  // 放在仲裁之后、落改之前——顺序反了会把已被判为不适用的意见又改回去。
  const feasibility = await assessFeasibility({
    work, decisions: merged, onUsage, signal: controller.signal,
  });
  if (feasibility.decisions) merged = feasibility.decisions;
  for (const decision of merged) saveDecision(roundId, decision);

  const valid = opinions.filter((item) => !item.error);
  // 全员失败不能标「已完成」：那会让作者以为评审跑完了、只是没意见。
  // 真实原因通常是渠道不可用/密钥失效，必须显式报出来。
  if (!valid.length) {
    const reasons = [...new Set(opinions.map((item) => item.error).filter(Boolean))];
    const message = `全部评审员调用失败：${reasons.slice(0, 2).join('；')}`.slice(0, 400);
    run(`UPDATE review_rounds SET status=?, error=?, finished_at=?, report_json=? WHERE id=?`,
      'failed', message, nowMs(),
      JSON.stringify({ failed: true, failures: opinions.map((item) => `${item.reviewerName}：${item.error}`) }),
      roundId);
    return { ok: false, roundId, error: message, report: { failed: true } };
  }
  const avg = valid.length
    ? Math.round(valid.reduce((sum, item) => sum + (Number(item.score) || 0), 0) / valid.length) : null;
  // 终止建议：连续两轮没有新的可采纳意见，说明质量已趋稳
  const previous = q(`SELECT id, score FROM review_rounds WHERE workbench=? AND work_id=? AND section_idx=?
    AND target=? AND round_no=? AND status='done'`,
    work.workbench, work.workId, work.sectionIdx, work.target, roundNo - 1)[0];
  let converged = false;
  if (previous) {
    const prevAdopted = q(`SELECT text FROM review_decisions WHERE round_id=? AND adopted=1`, previous.id)
      .map((row) => String(row.text || ''));
    const currentAdopted = merged.filter((item) => item.adopted).map((item) => String(item.text || ''));
    const fresh = currentAdopted.filter((text) => !prevAdopted.some((prev) => sameIssue({ text, dimension: '' }, { text: prev, dimension: '' })));
    converged = currentAdopted.length > 0 && fresh.length === 0;
  }
  // 评分变化：只给单轮分数看不出「改完有没有变好」，这是规范 5.3 明确要的字段
  const prevScore = previous && previous.score != null ? Number(previous.score) : null;

  let applied = null;
  if (apply) {
    applied = await applyDecisions({ work, decisions: merged });
    // 落改后的正文单独存一份：报告里要能给出「改前 / 改后」而不是只有字数差
    const afterText = applied.applied ? await reloadWorkText(work) : '';
    if (afterText) {
      run(`UPDATE review_rounds SET after_text=? WHERE id=?`, afterText.slice(0, 60000), roundId);
    }
    applied.afterChars = afterText ? afterText.length : null;
    applied.beforeChars = String(work.text || '').length;
  }

  const workChars = String(work.text || '').length;
  const report = {
    roundNo, version: versionOf(work.text), title: work.title, typeName: work.typeName, target: work.target,
    intent: String(work.intent || '').slice(0, 1200),
    // 评审员只读到前 REVIEW_TEXT_MAX_CHARS 字。长稿不能假装「审了全文」：
    // 报告里把覆盖范围写清楚，页面据此提示作者改按章节/小节评审。
    coverage: {
      totalChars: workChars,
      reviewedChars: Math.min(workChars, REVIEW_TEXT_MAX_CHARS),
      limit: REVIEW_TEXT_MAX_CHARS,
      truncated: workChars > REVIEW_TEXT_MAX_CHARS,
    },
    panel: { id: panel.id, name: panel.name, maxRounds, reviewers: panel.reviewers.map((item) => ({ name: item.name, modelLabel: item.modelLabel })) },
    scores: valid.map((item) => ({ reviewer: item.reviewerName, score: item.score, grade: item.grade })),
    average: avg,
    prevScore,
    delta: avg != null && prevScore != null ? avg - prevScore : null,
    issueCount,
    adopted: merged.filter((item) => item.adopted).length,
    rejected: merged.filter((item) => !item.adopted).length,
    conflicts: merged.filter((item) => item.kind === 'conflict').length,
    dimensions: summarizeDimensions(merged),
    feasibility: feasibility.summary,
    converged,
    applied,
    failures: opinions.filter((item) => item.error).map((item) => `${item.reviewerName}：${item.error}`),
  };
  const verdict = converged ? 'converged' : (maxRounds > 0 && roundNo >= maxRounds ? 'rounds-reached' : 'revise');
  run(`UPDATE review_rounds SET status=?, score=?, prev_score=?, verdict=?, finished_at=?, report_json=? WHERE id=?`,
    'done', avg, prevScore, verdict, nowMs(), JSON.stringify(report), roundId);
  return { ok: true, roundId, report };
}

// 从暂停处继续：评审员调用不重跑，直接进入汇总与落改。
// 页面上「暂停」之后必须能「继续」，否则暂停就等于终止，只是换了个名字。
// 校验和状态更新是同步完成的（页面调用后可以立刻跳转），真正的模型调用在返回的 Promise 里。
function resumeRound(roundId) {
  const key = String(roundId || '');
  if (activeRounds.has(key)) throw new Error('这一轮仍在收尾，请等它停下来再继续');
  const row = one(`SELECT * FROM review_rounds WHERE id=?`, key);
  if (!row) throw new Error('轮次不存在');
  if (row.status !== 'paused') throw new Error(`这一轮不是暂停状态（${row.status}），无需继续`);
  const work = resolveWork({
    workbench: row.workbench, workId: row.work_id,
    sectionIdx: Number(row.section_idx || 0), target: row.target || '',
  });
  const panel = getPanel(row.panel_id);
  if (!panel) throw new Error('这一轮的评审团已被删除，无法继续；可以终止后重新起一轮');
  const snapshot = getRound(key);
  const opinions = snapshot ? snapshot.opinions : [];
  if (!opinions.some((item) => !item.error)) {
    throw new Error('这一轮没有可用的评审意见，无法继续；请终止后重新评审');
  }
  const controller = new AbortController();
  const state = { controller, cancelled: false, paused: false, phase: 'finalizing', startedAt: nowMs() };
  activeRounds.set(key, state);
  run(`UPDATE review_rounds SET status='running', resumed_at=? WHERE id=?`, nowMs(), key);
  return finalizeRound({
    roundId: key, work, panel,
    roundNo: Number(row.round_no || 1), maxRounds: Number(panel.maxRounds) || 0,
    opinions, apply: !!Number(row.apply_flag || 0), state,
  }).catch((error) => {
    if (state.cancelled) return finishCancelled(key, opinions);
    run(`UPDATE review_rounds SET status=?, error=?, finished_at=? WHERE id=?`,
      'failed', String(error && error.message || error).slice(0, 400), nowMs(), key);
    throw error;
  }).finally(() => {
    activeRounds.delete(key);
  });
}

// 暂停后收尾：状态置 paused，意见与轮次信息保留。
function finishPaused(roundId, opinions) {
  const report = {
    paused: true,
    opinions: opinions.length,
    note: '评审已暂停，已产生的意见保留。继续时从汇总阶段开始，不会重新调用评审员。',
  };
  run(`UPDATE review_rounds SET status='paused', paused_at=?, report_json=? WHERE id=?`,
    nowMs(), JSON.stringify(report), roundId);
  return { ok: true, roundId, paused: true, report };
}

// 终止后收尾：状态置 cancelled，已写入的意见保留（规范：已产生的记录需完整保留）。
function finishCancelled(roundId, opinions) {
  const report = {
    cancelled: true,
    opinions: opinions.length,
    note: '评审被手动终止，已产生的意见保留，未执行仲裁与落改。',
  };
  run(`UPDATE review_rounds SET status='cancelled', cancelled_at=?, finished_at=?, report_json=? WHERE id=?`,
    nowMs(), nowMs(), JSON.stringify(report), roundId);
  return { ok: true, roundId, cancelled: true, report };
}

// 落改后重新读一遍正文：不同工作台的读法不同，统一在这里取。
async function reloadWorkText(work) {
  try {
    const fresh = resolveWork({
      workbench: work.workbench, workId: work.workId, sectionIdx: work.sectionIdx, target: work.target,
    });
    return String(fresh.text || '');
  } catch { return ''; }
}

// 可行性评估：对照作者意图，把「不该采纳」的意见挡下来。
//
// 规范第六条：「判断每条意见是否适用于当前作品类型、是否符合用户创作意图、是否可执行落地；
// 与用户明确表达的创作目标冲突的意见应标记为不采纳，并说明理由」。
//
// 只对已采纳的意见做一次调用（通常 3~8 条），比每条各调一次便宜得多，
// 而且判断本来就需要看到全部意见——逐条判会丢掉「这几条之间互相矛盾」的上下文。
async function assessFeasibility({ work, decisions = [], onUsage = null, signal = null } = {}) {
  const candidates = decisions.filter((item) => item.adopted);
  if (!candidates.length) return { decisions, summary: null };
  const channel = llm.activeChannel();
  if (!channel || !channel.baseUrl) return { decisions, summary: null };
  const sys = [
    '你是这份作品的负责人，正在判断评审意见是否值得执行。',
    '判断标准只有三条：是否适用于该文体、是否符合作者已声明的意图、是否可落地执行。',
    '与作者意图冲突的意见，即使评审员说得有道理，也要判为不采纳——作者的目标不是把作品改成评审员的作品。',
    '只输出 JSON。',
  ].join('\n');
  const user = [
    `【作品】${work.title}（${work.typeName}）`,
    `【作者意图】\n${String(work.intent || '（作者没有声明意图）').slice(0, 1200)}`,
    '【待判断的意见】',
    ...candidates.map((item, index) => `${index + 1}. [${item.dimension}] ${item.instruction || item.text}`),
    '【输出格式】',
    '{"rulings":[{"index":1,"applicable":true,"reason":"为什么适用/不适用（一句话）"}]}',
    '只有确实与作者意图或文体冲突时才判 false；拿不准就判 true。',
  ].join('\n\n');
  let raw = '';
  try {
    for await (const ev of llm.chatCompletion({
      baseUrl: channel.baseUrl, apiKey: channel.key, model: channel.model || '',
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      temperature: 0.2, maxTokens: 1200, signal: signal || undefined,
    })) {
      if (ev.type === 'delta') raw += ev.text;
      if (ev.type === 'meta' && ev.usage && onUsage) onUsage(ev.usage);
    }
  } catch {
    // 评估失败不阻断评审：宁可多采纳一条，也不要整轮作废
    return { decisions, summary: null };
  }
  const parsed = require('./doc-craft').extractJson(raw);
  const rulings = Array.isArray(parsed && parsed.rulings) ? parsed.rulings : [];
  if (!rulings.length) return { decisions, summary: null };

  let rejected = 0;
  const next = decisions.map((item) => {
    if (!item.adopted) return item;
    const index = candidates.indexOf(item) + 1;
    const ruling = rulings.find((entry) => Number(entry && entry.index) === index);
    if (!ruling) return item;
    if (ruling.applicable === false) {
      rejected += 1;
      return {
        ...item,
        adopted: 0,
        reason: `${item.reason}；可行性评估判为不适用——${String(ruling.reason || '与作者意图或文体不符').slice(0, 160)}`,
      };
    }
    return { ...item, reason: `${item.reason}；可行性评估通过` };
  });
  return {
    decisions: next,
    summary: { checked: candidates.length, rejected, note: rejected ? `${rejected} 条因与作者意图或文体冲突未采纳` : '全部意见与作者意图一致' },
  };
}

// 把采纳的意见转成一次修改。逐条列出来，而不是笼统「按意见修改」——
// 笼统指令会让作者模型自己挑，挑的往往是最省事的那几条。
async function applyDecisions({ work, decisions }) {
  if (!work.apply) {
    return { applied: false, reason: '这份作品不支持自动落改（整篇评审只给意见，请到具体小节执行）' };
  }
  const adopted = decisions.filter((item) => item.adopted);
  if (!adopted.length) return { applied: false, reason: '本轮没有可采纳的意见' };
  const instruction = [
    '按以下评审意见逐条修改（保留原文已有的事实、数据与引用编号，不要新增未提供的材料）：',
    ...adopted.map((item, index) => `${index + 1}. [${item.dimension}] ${item.instruction || item.text}`),
  ].join('\n');
  // 落改被拒绝（超长、模型截断、写盘失败）时保留意见与轮次，
  // 只在报告里说明「未落改」——不能因为改稿失败把整轮评审判成失败。
  try {
    const result = await work.apply(instruction);
    return { applied: !!(result && result.ok !== false), instruction, result };
  } catch (error) {
    return { applied: false, reason: String(error && error.message || error).slice(0, 300), instruction };
  }
}

// 两段式勾选落改：先看完评审意见，由作者逐条勾选要采纳的意见，再触发落改。
// 这样既避免盲目全自动改坏正文，又不必手工把意见逐条抄回共创框。
async function applySelectedDecisions({ roundId = '', decisionIds = [] } = {}) {
  const row = one(`SELECT * FROM review_rounds WHERE id=?`, String(roundId || ''));
  if (!row) throw new Error('轮次不存在');
  if (row.status !== 'done') throw new Error('只有已完成的评审轮次才能按勾选意见落改');
  const pickedSet = new Set((Array.isArray(decisionIds) ? decisionIds : [decisionIds]).map((id) => String(id || '').trim()).filter(Boolean));
  if (!pickedSet.size) throw new Error('请至少勾选一条要落改的意见');
  const allRows = q(`SELECT * FROM review_decisions WHERE round_id=?`, row.id);
  const selected = allRows.filter((item) => pickedSet.has(String(item.id))).map((item) => ({
    id: item.id,
    kind: item.kind,
    dimension: item.dimension,
    text: item.text,
    severity: item.severity,
    adopted: true,
    reason: item.reason,
    instruction: item.instruction,
  }));
  if (!selected.length) throw new Error('勾选的意见不存在于本轮评审中');
  const work = resolveWork({
    workbench: row.workbench, workId: row.work_id,
    sectionIdx: Number(row.section_idx || 0), target: row.target || '',
  });
  const beforeText = String(work.text || '');
  const applied = await applyDecisions({ work, decisions: selected });
  let afterText = '';
  if (applied && applied.applied) {
    afterText = await reloadWorkText(work);
    let report = {};
    try { report = JSON.parse(row.report_json || '{}') || {}; } catch { report = {}; }
    report.applied = {
      ...applied,
      selectedCount: selected.length,
      selectedIds: selected.map((item) => item.id),
      manualSelection: true,
    };
    run(`UPDATE review_rounds SET before_text=?, after_text=?, restored_at=0, report_json=? WHERE id=?`,
      beforeText, afterText, JSON.stringify(report), row.id);
  }
  return {
    ok: !!(applied && applied.applied),
    roundId: row.id,
    applied,
    selectedCount: selected.length,
    beforeChars: beforeText.length,
    afterChars: afterText.length,
  };
}

// 恢复到这一轮落改前。自动落改是整节/整章覆盖：作者点了「按意见修改」之后
// 如果发现改坏了，必须能一键回到改前，而不是只能自己重写一遍。
// 只在「当前正文仍等于本轮落改结果」时允许，否则会把它之后的修改一起抹掉。
function restoreWork({ roundId = '' } = {}) {
  const row = one(`SELECT * FROM review_rounds WHERE id=?`, String(roundId || ''));
  if (!row) throw new Error('轮次不存在');
  const before = String(row.before_text || '');
  const after = String(row.after_text || '');
  if (!before.trim()) throw new Error('这一轮没有保存修改前的正文，无法恢复');
  if (!after) throw new Error('这一轮没有落到正文的改动，无需恢复');
  if (Number(row.restored_at || 0)) throw new Error('这一轮已经恢复过，不能重复恢复');
  const work = resolveWork({
    workbench: row.workbench, workId: row.work_id,
    sectionIdx: Number(row.section_idx || 0), target: row.target || '',
  });
  if (!work.restore) throw new Error('这一轮的对象不支持恢复（整篇 / 整组评审请回到具体小节或章节修改）');
  if (String(work.text || '') !== after) {
    throw new Error('正文在这一轮之后又被修改过，恢复会覆盖更新的内容；请先在正文里对比版本，再决定恢复哪一版');
  }
  work.restore(before);
  run(`UPDATE review_rounds SET restored_at=? WHERE id=?`, nowMs(), row.id);
  return { ok: true, roundId: row.id, chars: before.length };
}

function getRound(roundId) {  const row = one(`SELECT * FROM review_rounds WHERE id=?`, String(roundId || ''));
  if (!row) return null;
  const opinions = q(`SELECT * FROM review_opinions WHERE round_id=?`, row.id).map((item) => ({
    reviewerId: item.reviewer_id, reviewerName: item.reviewer_name, modelLabel: item.model_label,
    score: item.score == null ? null : Number(item.score), grade: item.grade, summary: item.summary,
    highlights: safeJson(item.highlights_json), issues: safeJson(item.issues_json),
    suggestions: safeJson(item.suggestions_json), focus: safeJson(item.focus_json),
    dimensions: safeJson(item.dimensions_json), priority: safeJson(item.priority_json),
    latencyMs: Number(item.latency_ms || 0), tokens: Number(item.tokens || 0), error: item.error,
  }));
  const decisions = q(`SELECT * FROM review_decisions WHERE round_id=? ORDER BY adopted DESC, severity DESC`, row.id)
    .map((item) => ({
      id: item.id,
      kind: item.kind, dimension: item.dimension, text: item.text, severity: item.severity,
      reviewers: safeJson(item.reviewers_json), suggestions: safeJson(item.suggestions_json),
      adopted: !!Number(item.adopted),
      reason: item.reason, instruction: item.instruction,
    }));
  let report = null;
  try { report = JSON.parse(row.report_json || 'null'); } catch { report = null; }
  return {
    id: row.id, workbench: row.workbench, workId: row.work_id, sectionIdx: Number(row.section_idx || 0),
    target: row.target || (row.workbench === 'doc' ? 'section' : 'chapter'),
    panelId: row.panel_id, roundNo: Number(row.round_no || 1), version: row.version,
    status: row.status, score: row.score == null ? null : Number(row.score),
    prevScore: row.prev_score == null ? null : Number(row.prev_score),
    intent: String(row.intent || ''),
    beforeText: String(row.before_text || ''),
    afterText: String(row.after_text || ''),
    cancelledAt: Number(row.cancelled_at || 0),
    pausedAt: Number(row.paused_at || 0), resumedAt: Number(row.resumed_at || 0),
    restoredAt: Number(row.restored_at || 0),
    verdict: row.verdict, createdAt: Number(row.created_at || 0), finishedAt: Number(row.finished_at || 0),
    error: row.error, report, opinions, decisions,
  };
}

function safeJson(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function listRounds({ workbench, workId, sectionIdx = null, target = '', limit = 20 } = {}) {
  const clauses = ['workbench=?', 'work_id=?', 'target=?'];
  const args = [String(workbench), String(workId), normalizeTarget(workbench, target)];
  if (sectionIdx != null) { clauses.push('section_idx=?'); args.push(Number(sectionIdx) || 0); }
  return q(`SELECT id, round_no, status, score, verdict, created_at, finished_at, version
    FROM review_rounds WHERE ${clauses.join(' AND ')} ORDER BY round_no DESC LIMIT ?`, ...args, Math.max(1, Number(limit) || 20))
    .map((row) => ({
      id: row.id, roundNo: Number(row.round_no || 1), status: row.status,
      score: row.score == null ? null : Number(row.score), verdict: row.verdict,
      createdAt: Number(row.created_at || 0), finishedAt: Number(row.finished_at || 0), version: row.version,
    }));
}

// ---------- 蒸馏 ----------

// 从优秀作品里提炼「可迁移的评审标准」，而不是复制作品本身。
// 判据：产出的规则必须能拿去审另一篇稿子——「这篇文章用了三个小标题」不是标准，
// 「引言须在 300 字内交代研究问题与创新点」才是。
async function distillSkill({ sample = '', workType = 'doc:paper', kind = 'focus', name = '', reviewerId = '' } = {}) {
  const text = String(sample || '').trim();
  if (text.length < 300) throw new Error('蒸馏样本太短（至少 300 字），否则提炼不出可迁移的标准');
  const channel = llm.activeChannel();
  if (!channel || !channel.baseUrl) throw new Error('未配置模型渠道');
  const kindLabel = SKILL_KINDS[kind] || SKILL_KINDS.focus;
  // 优劣甄别是方案 8.2 明确要求的一步：不是所有「这篇作品的写法」都值得变成标准。
  // 优秀作品里也有平庸段落（凑字数的过渡、模板化的开头），照单全收会把噪声固化成规则，
  // 之后每个评审员都拿它扣分——这比不蒸馏更糟。
  const sys = [
    '你是评审体系设计者。任务是从一份作品里提炼「可迁移的评审标准」，供评审员审其他作品时使用。',
    '必须先做优劣甄别：这篇作品里哪些写法确实值得标准化，哪些只是这篇的个别选择或平庸之处。',
    '关键区分：不能复述作品内容，也不能写「本文结构清晰」这种评价；',
    '要写成对**任何同类作品**都成立的检查项，形如「X 部分必须包含 Y，否则扣分」。',
    '只输出 JSON。',
  ].join('\n');
  const user = [
    `【蒸馏源类型】${workType}`,
    `【要生成的 Skill 类型】${kindLabel}`,
    `【样本】\n${text.slice(0, 14000)}`,
    '【输出格式】',
    '{"name":"不超过 14 字的 Skill 名","appliesTo":["doc:paper"],"body":"3~6 条可执行检查项，每条一行，写清「检查什么、什么算不合格」",',
    ' "evidence":["样本里支撑这条标准的具体位置或写法"],',
    ' "discarded":["样本里有、但不值得标准化的写法，以及为什么不值得"]}',
    `appliesTo 用这些取值：novel / doc / doc:${String(workType).split(':')[1] || 'paper'} / *`,
    'discarded 至少写一条：如果连一条都说不出，说明你没做甄别，只是把全文抽象了一遍。',
  ].join('\n\n');
  let raw = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: channel.baseUrl, apiKey: channel.key, model: channel.model || '',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.3, maxTokens: 1500,
  })) {
    if (ev.type === 'delta') raw += ev.text;
  }
  const parsed = require('./doc-craft').extractJson(raw);
  if (!parsed || !String(parsed.body || '').trim()) throw new Error('模型没有返回可用的 Skill 草稿');
  const body = String(parsed.body || '').trim().slice(0, 2000);
  if (body.length < 20) throw new Error('生成的 Skill 太短，无法作为评审标准使用');
  const appliesTo = parseAppliesTo(parsed.appliesTo);
  // 入库校验：适用类型必须明确，否则这条 Skill 会在所有作品上乱匹配
  const scopes = appliesTo.length ? appliesTo : [workType];
  const skillName = String(name || parsed.name || '蒸馏 Skill').slice(0, 60);

  // 入库校验（方案 8.2）：不与现有同类型 Skill 重复。
  // 重复的 Skill 不会让评审更准，只会让同一件事被扣两次分。
  const duplicate = findDuplicateSkill({ name: skillName, body, kind, scopes });
  if (duplicate) {
    throw new Error(`这条 Skill 与已有的「${duplicate.name}」高度重复（相似度 ${Math.round(duplicate.score * 100)}%），`
      + '请换一个蒸馏角度，或直接改那条 Skill');
  }
  // 甄别结果不能是空的：一条都写不出「不值得标准化」的地方，说明模型只是把全文
  // 抽象了一遍，而不是在判断哪些写法值得沉淀。这种 Skill 入库后会把噪声固化成规则。
  const discarded = (Array.isArray(parsed.discarded) ? parsed.discarded : [])
    .map((item) => String(item).trim()).filter(Boolean).map((item) => item.slice(0, 160)).slice(0, 6);
  if (!discarded.length) {
    throw new Error('模型没有指出样本里「不值得标准化」的写法，说明它没有做优劣甄别；请重试，或换一篇更有代表性的样本');
  }

  const skill = saveSkill({
    reviewerId: String(reviewerId || ''), kind, name: skillName,
    appliesTo: scopes, body, source: 'distilled',
  });
  return {
    ...skill,
    evidence: (Array.isArray(parsed.evidence) ? parsed.evidence : []).slice(0, 6),
    discarded,
  };
}

// 重复校验：同类、适用范围有交集、名字或正文高度相似。
// 阈值取 0.72——同一套标准的两种措辞通常在这个区间，而「都讲论证」的两条
// 不同检查项会低于它（实测：同一问题的两种说法约 0.33）。
function findDuplicateSkill({ name, body, kind, scopes }) {
  const existing = listSkills({ kind });
  const nameGrams = quality.bigrams(String(name || ''));
  const bodyGrams = quality.bigrams(String(body || ''));
  for (const skill of existing) {
    if (!skill.appliesTo.some((scope) => scopes.includes(scope) || scope === '*' || scopes.includes('*'))) continue;
    const nameScore = quality.similarity(nameGrams, quality.bigrams(skill.name));
    const bodyScore = quality.similarity(bodyGrams, quality.bigrams(skill.body));
    const score = Math.max(nameScore, bodyScore);
    if (score >= 0.72) return { id: skill.id, name: skill.name, score };
  }
  return null;
}

// 蒸馏源推荐（方案 8.3「平台内已获高评分的作品」）：
// 从历史评审里挑均分高的小节，作者不必自己翻找「哪篇写得好」。
function suggestDistillSources({ workbench = 'doc', limit = 8 } = {}) {
  const rows = q(`SELECT work_id, section_idx, MAX(score) AS best, MAX(round_no) AS round_no, COUNT(*) AS rounds
    FROM review_rounds WHERE workbench=? AND status='done' AND score IS NOT NULL
    GROUP BY work_id, section_idx HAVING best >= 70 ORDER BY best DESC LIMIT ?`,
    String(workbench), Math.max(1, Math.min(30, Number(limit) || 8)));
  return rows.map((row) => {
    let title = String(row.work_id);
    try {
      const work = resolveWork({ workbench, workId: row.work_id, sectionIdx: row.section_idx });
      title = work.title;
    } catch { /* 作品可能已删除，保留 id */ }
    return {
      workbench, workId: String(row.work_id), sectionIdx: Number(row.section_idx) || 0,
      title, score: Number(row.best) || null, rounds: Number(row.rounds) || 0,
    };
  });
}

// 直接从一篇高评分作品蒸馏（不必手工粘贴全文）。
async function distillFromWork({ workbench = 'doc', workId = '', sectionIdx = 0, kind = 'focus', reviewerId = '', name = '' } = {}) {
  const work = resolveWork({ workbench, workId, sectionIdx });
  if (!String(work.text || '').trim()) throw new Error('这篇作品没有正文，无法蒸馏');
  // 给一句能指导下一步的话，而不是抛一个「样本太短」让作者猜要补多少
  if (String(work.text).length < 300) {
    throw new Error(`这篇作品只有 ${String(work.text).length} 字，蒸馏不出可迁移的标准。`
      + '换一篇更完整的作品，或在「整篇」维度上蒸馏（sectionIdx=0）');
  }
  const skill = await distillSkill({
    sample: work.text, workType: work.type, kind, reviewerId, name,
  });
  return { ...skill, sourceTitle: work.title };
}

// 作品写完后自动进入评审：这是「开启状态」的定义。
//
// 两条自我约束：
//   1. **只评审、不自动落改**。自动改稿意味着「AI 未经确认就改了你的正文」，
//      而评审意见本来就该由作者决定采不采纳。自动落改留给用户在轮次页显式点。
//   2. **只跑一轮**。自动连跑多轮会在作者离开电脑时把账单翻几倍；
//      质量是否收敛是作者看到第一轮报告后的判断。
// 自动评审一次最多送多少节/章：这是「自动」的上限，不是评审引擎的上限。
// 超出的部分不静默丢弃——返回值里带上 requested/capped，页面要能告诉作者差多少。
function autoReviewSelection(idxs, maxItems) {
  const cap = Math.max(1, Math.min(AUTO_REVIEW_LIMIT, Number(maxItems) || AUTO_REVIEW_LIMIT));
  const requested = [...new Set((Array.isArray(idxs) ? idxs : [])
    .map((idx) => Math.floor(Number(idx)))
    .filter((idx) => idx > 0))];
  return { cap, requested, list: requested.slice(0, cap), capped: requested.length > cap };
}

// 一轮已经落库的评审员用量（意见表里每人一条 tokens）。
// 仲裁与可行性评估的用量走 onUsage 回调，由调用方另行累加。
function roundTokens(roundId) {
  const row = one(`SELECT COALESCE(SUM(tokens),0) AS total FROM review_opinions WHERE round_id=?`, String(roundId || ''));
  return Number(row && row.total) || 0;
}

// 一轮的最坏开销：评审团设了单轮预算就按它算，否则按每位评审员的默认上限算，
// 再叠上仲裁与可行性评估这两笔固定开销——总预算闸门要拦的是整轮，不只是评审员发言。
function roundCostCap(panel) {
  const count = Math.max(1, panel && Array.isArray(panel.reviewers) ? panel.reviewers.length : 1);
  const budget = Math.max(0, Number(panel && panel.tokenBudget) || 0);
  return (budget > 0 ? budget : count * DEFAULT_REVIEWER_TOKENS) + ROUND_DECISION_TOKENS;
}

async function autoReviewSections({
  projectId, idxs = [], maxItems = AUTO_REVIEW_LIMIT, maxTokens = null, shouldStop = null,
} = {}) {
  const docEngine = require('./engine-bridge').get('doc');
  const project = docEngine.getProject(projectId);
  if (!project) return { skipped: true, reason: '文档项目不存在' };
  if (!isEnabled('doc', project.docType)) return { skipped: true, reason: '评审机制未开启' };
  const panel = defaultPanel('doc', project.docType);
  if (!panel) return { skipped: true, reason: '还没有配置评审团' };
  const { cap, requested, list, capped } = autoReviewSelection(idxs, maxItems);
  if (!list.length) return { skipped: true, reason: '没有新写的小节' };
  const budget = maxTokens == null ? autoReviewBudget() : Math.max(0, Math.floor(Number(maxTokens)) || 0);
  const stopNow = typeof shouldStop === 'function' ? shouldStop : () => false;
  const costCap = roundCostCap(panel);
  const results = [];
  let spent = 0;
  let budgetExhausted = false;
  let cancelled = false;
  for (const idx of list) {
    if (stopNow()) { cancelled = true; break; }
    // 闸门必须在开跑**之前**拦：等花超了再停，总预算就只是事后统计数字。
    if (budget > 0 && spent + costCap > budget) { budgetExhausted = true; break; }
    let extraTokens = 0;
    try {
      const round = await runRound({
        workbench: 'doc', workId: projectId, sectionIdx: idx, target: 'section',
        panelId: panel.id, apply: false,
        onUsage: (usage) => {
          extraTokens += Number(usage && usage.prompt_tokens || 0) + Number(usage && usage.completion_tokens || 0);
        },
      });
      spent += roundTokens(round.roundId) + extraTokens;
      if (!round.ok) {
        results.push({ idx, roundId: round.roundId, error: String(round.error || '评审失败').slice(0, 200) });
      } else {
        results.push({ idx, title: round.report.title, roundId: round.roundId, score: round.report.average });
      }
    } catch (error) {
      spent += extraTokens;
      // 单节评审失败不影响其它节，也不该让整篇生成报错
      results.push({ idx, error: String(error && error.message || error).slice(0, 200) });
    }
    if (stopNow()) { cancelled = true; break; }
  }
  return {
    skipped: false, panel: panel.name, sections: results,
    requested: requested.length, reviewed: results.filter((item) => !item.error).length,
    capped, maxItems: cap,
    tokenBudget: budget, tokensUsed: spent, budgetExhausted, cancelled,
    // 因预算/取消而没跑的节数；超上限（capped）的部分单独由 requested/maxItems 表达。
    notRun: Math.max(0, list.length - results.length),
  };
}

// 小说章节写完自动进入评审：与文档侧同一条规则——只评一轮、只出意见、不自动改稿。
async function autoReviewNovelChapters({
  bookId, idxs = [], panelReview = null, maxItems = AUTO_REVIEW_LIMIT, maxTokens = null, shouldStop = null,
} = {}) {
  if (!bookId) return { skipped: true, reason: '缺少作品 ID' };
  if (panelReview === false) return { skipped: true, reason: '本次生成取消勾选送评审团' };
  if (!isEnabled('novel')) return { skipped: true, reason: '评审机制未开启' };
  const panel = defaultPanel('novel');
  if (!panel) return { skipped: true, reason: '还没有配置评审团' };
  // idxs 是章号（生成循环给出的 n），评审对象却按文件名排序后的第 N 个文件取。
  // 章号有缺章/断更时两者不相等，必须逐章解析，不能直接把章号当序号。
  const { cap, requested, list, capped } = autoReviewSelection(idxs, maxItems);
  if (!list.length) return { skipped: true, reason: '没有新写的章节' };
  const budget = maxTokens == null ? autoReviewBudget() : Math.max(0, Math.floor(Number(maxTokens)) || 0);
  const stopNow = typeof shouldStop === 'function' ? shouldStop : () => false;
  const costCap = roundCostCap(panel);
  const results = [];
  let spent = 0;
  let budgetExhausted = false;
  let cancelled = false;
  for (const chapterNo of list) {
    if (stopNow()) { cancelled = true; break; }
    if (budget > 0 && spent + costCap > budget) { budgetExhausted = true; break; }
    let extraTokens = 0;
    try {
      const sectionIdx = novelChapterOrdinal(bookId, chapterNo);
      if (!sectionIdx) {
        results.push({ idx: chapterNo, error: `找不到第${chapterNo}章的正文文件，已跳过` });
        continue;
      }
      const round = await runRound({
        workbench: 'novel', workId: String(bookId), sectionIdx, target: 'chapter',
        panelId: panel.id, apply: false,
        onUsage: (usage) => {
          extraTokens += Number(usage && usage.prompt_tokens || 0) + Number(usage && usage.completion_tokens || 0);
        },
      });
      spent += roundTokens(round.roundId) + extraTokens;
      if (!round.ok) {
        results.push({ idx: chapterNo, sectionIdx, roundId: round.roundId, error: String(round.error || '评审失败').slice(0, 200) });
      } else {
        results.push({
          idx: chapterNo, sectionIdx, title: round.report.title,
          roundId: round.roundId, score: round.report.average,
        });
      }
    } catch (error) {
      spent += extraTokens;
      results.push({ idx: chapterNo, error: String(error && error.message || error).slice(0, 200) });
    }
    if (stopNow()) { cancelled = true; break; }
  }
  return {
    skipped: false, panel: panel.name, sections: results,
    requested: requested.length, reviewed: results.filter((item) => !item.error).length,
    capped, maxItems: cap,
    tokenBudget: budget, tokensUsed: spent, budgetExhausted, cancelled,
    notRun: Math.max(0, list.length - results.length),
  };
}

module.exports = {
  MAX_REVIEWERS, WORKBENCH_LABEL, SKILL_KINDS, SEVERITY_LABEL,
  isEnabled, setEnabled, enableState, scopeStates, setScope,
  listChannels, savePanel, getPanel, listPanels, deletePanel, defaultPanel, genericLabelFor, panelWarnings,
  saveSkill, getSkill, listSkills, deleteSkill, setSkillEnabled, listSkillVersions, rollbackSkillVersion, listSkillVersions, rollbackSkillVersion, skillsFor, checkCompatibility, scopeMatches,
  setSkillReviewers, reviewerIdsOfSkill, skillsBoundTo, listAllReviewers,
  parseWeights, mergeWeights, weightedScore, DEFAULT_SKILLS, defaultSkillsFor,
  resolveWork, runRound, applyDecisions, applySelectedDecisions, getRound, listRounds,
  novelTargets, novelFilesFor, normalizeTarget, autoReviewNovelChapters,
  crossValidate, detectConflict, sameIssue, buildReviewerPrompt, distillSkill, autoReviewSections, arbitrate, pollConflict,
  summarizeDimensions, suggestionsFor, instructionOf,
  findDuplicateSkill, suggestDistillSources, distillFromWork,
  cancelRound, pauseRound, resumeRound, isRoundRunning, assessFeasibility, reloadWorkText, defaultSkillsFor, DEFAULT_SKILLS, preflight,
  deleteWorkData,
  rewriteWork, versionOf, nextRoundNo, restoreWork, autoReviewBudget, setAutoReviewBudget,
};

// 通过中立注册表对外暴露能力（见 lib/engine-bridge.js）。
// doc-engine 写完正文要自动送评，但它不能 require 本文件（会形成循环依赖），
// 所以由本文件主动注册，doc-engine 按名字取用。
require('./engine-bridge').register('review', {
  autoReviewSections,
});

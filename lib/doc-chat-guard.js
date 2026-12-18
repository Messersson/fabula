'use strict';

// 文档共创对话的解析与安全护栏：
// 1) 解析「下一步 / 方向」与「问：+ 候选答案」；
// 2) 成稿剥离尾部方向/追问块；
// 3) 防截断覆写护栏（长节不静默截断，骤短返回不自动覆写原稿）；
// 4) 防多条追问因凑够字数而被误判成稿。
const coStep = require('./co-step');

const DIRECTION_HEAD = /^[ \t]*(?:方向|下一步|接下来)[ \t]*[:：]/;
const DIRECTION_ITEM = /^[ \t]*(?:[-*·•]|\d+[.、])[ \t]*\S/;
const ASK_HEAD = /^[ \t]*问[ \t]*[:：]/;
const QUESTION_LEAD = /^(?:问|请确认|需要确认|需要你确认)[ \t]*[:：][ \t]*/;
const OPTION_LEAD = /^[ \t]*(?:[-*·•]|[（(]?[A-Da-d1-4][)）.、][ \t]*)/;
const CONTENT_CTX_LIMIT = 12000;

function extractDirections(text) {
  const plan = coStep.extractStepPlan(text, { maxItems: 6, maxItemChars: 80 });
  if (plan && plan.options.length) return plan.options;
  const lines = String(text || '').split('\n');
  const start = lines.findIndex((line) => DIRECTION_HEAD.test(line));
  if (start < 0) return [];
  const picked = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (!DIRECTION_ITEM.test(line)) break;
    picked.push(line.trim().replace(/^(?:[-*·•]|\d+[.、])[ \t]*/, '').trim());
    if (picked.length >= 6) break;
  }
  return picked.filter((item) => item.length >= 2 && item.length <= 80);
}

function defaultSteps(section, kind = '') {
  const hasDraft = String((section && section.content) || '').trim().length > 0;
  if (kind === 'draft' || hasDraft) {
    return ['先评一遍，看清哪里站不住', '按这一版继续往下推一节'];
  }
  return ['按现有信息写一版本节正文', '先补三条可核对的依据再动笔'];
}

function extractQuestions(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length && out.length < 4; i += 1) {
    const raw = lines[i];
    const cleaned = raw.trim().replace(QUESTION_LEAD, '').replace(/^(?:[-*·•]|\d+[.、])[ \t]*/, '');
    const mark = cleaned.search(/[?？]/);
    if (mark < 0) continue;
    const q = cleaned.slice(0, mark + 1).trim();
    if (q.length < 4 || q.length > 160) continue;
    const after = cleaned.slice(mark + 1);
    if (/^[」』”"']/.test(after)) continue;
    if (/[「『“]/.test(q)) continue;
    const options = [];
    for (let j = i + 1; j < lines.length && options.length < 4; j += 1) {
      const line = lines[j];
      if (!line.trim()) continue;
      if (!OPTION_LEAD.test(line)) break;
      const label = line.trim().replace(OPTION_LEAD, '').trim();
      if (label.length < 2) continue;
      if (label.length > 60) break;
      if (/[?？]/.test(label)) break;
      options.push(label);
    }
    out.push({ q, options });
  }
  return out;
}

function stripTrailingDirections(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    if (DIRECTION_HEAD.test(lines[i])) {
      let j = i - 1;
      while (j >= 0 && !lines[j].trim()) j -= 1;
      return lines.slice(0, j + 1).join('\n').trim();
    }
    if (ASK_HEAD.test(lines[i])) return lines.slice(0, i).join('\n').trim();
    if (!DIRECTION_ITEM.test(lines[i])) return text;
  }
  return text;
}

function buildCurrentDraftBlock(existingContent) {
  const existing = String(existingContent || '').trim();
  if (!existing) return '';
  if (existing.length <= CONTENT_CTX_LIMIT) {
    return `【当前稿（共 ${existing.length} 字）】\n${existing}`;
  }
  return `【当前稿节选（原文共 ${existing.length} 字，超出单轮对话上限已截断前 ${CONTENT_CTX_LIMIT} 字；请只讨论或给出局部修改段落，不要尝试重写整节以免丢失后文）】\n${existing.slice(0, CONTENT_CTX_LIMIT)}`;
}

// 判定一轮共创回复应归类为 draft / question / rejected，并计算最终可落稿正文与提示。
function classifyChatReply({ out, userText, existingContent, section, minChars, sectionGate }) {
  let options = extractDirections(out);
  const asks = extractQuestions(out);
  const questions = asks.map((item) => item.q);
  const cleanedDraft = stripTrailingDirections(out);
  let failure = sectionGate(cleanedDraft, minChars);

  const explicitAskLines = out.split('\n').filter((line) => ASK_HEAD.test(line)).length;
  const cleanedAskLines = cleanedDraft.split('\n').filter((line) => ASK_HEAD.test(line)).length;
  const isAskOnlyTurn = (explicitAskLines >= 2 && cleanedAskLines >= 1)
    || (asks.filter((item) => item.options.length > 0).length >= 2);

  let guardReason = '';
  const existing = String(existingContent || '').trim();
  const wantsShorten = /(精简|压缩|删减|缩减|缩短|砍掉|只留|删去|精炼|精炼一点)/.test(String(userText || ''));
  if (!failure && !isAskOnlyTurn && existing.length >= 600 && !wantsShorten
    && cleanedDraft.length < Math.floor(existing.length * 0.65)) {
    guardReason = `返回正文仅 ${cleanedDraft.length} 字，远短于当前稿（${existing.length} 字），为防止丢失后半段正文未自动覆盖。如需精简请在消息里注明，或手动复制采用。`;
  }

  const kind = isAskOnlyTurn
    ? 'question'
    : guardReason
      ? 'rejected'
      : !failure
        ? 'draft'
        : (options.length || questions.length ? 'question' : 'rejected');
  if (guardReason) failure = guardReason;
  if (!options.length) options = defaultSteps(section, kind);

  return { kind, failure, options, asks, questions, cleanedDraft };
}

module.exports = {
  DIRECTION_HEAD,
  DIRECTION_ITEM,
  ASK_HEAD,
  CONTENT_CTX_LIMIT,
  extractDirections,
  defaultSteps,
  extractQuestions,
  stripTrailingDirections,
  buildCurrentDraftBlock,
  classifyChatReply,
};

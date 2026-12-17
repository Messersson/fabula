// 小说提示词的上下文组装：把「本书资料 / 上一章锚点 / 召回内容 / 篇幅要求」
// 塞进一个固定的字符预算里。
//
// 为什么单独拎出来：这段是纯函数，只跟常量有关，与数据库和 IPC 无关。
// 原来它长在 handlers-misc 里，任何人想调一下预算分配都只能改那个 3000 行的文件。
// 抽出来之后可以直接单元测试，也能看清「哪些内容优先保、哪些可以压」。
'use strict';

const OUTLINE_PROMPT_CONTEXT_CHARS = 26000;
const BODY_PROMPT_CONTEXT_CHARS = 30000;
const CONTINUATION_ANCHOR_CHARS = 6500;

function compactText(text, limit) {
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  const head = Math.ceil(limit * 0.45);
  return `${s.slice(0, head)}\n...（中间内容已省略）...\n${s.slice(-(limit - head))}`;
}
function tailText(text, limit) {
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  return `...（前文已省略）...\n${s.slice(-limit)}`;
}

function fitTextBudget(text, limit, keepTail = false) {
  const value = String(text || '').trim();
  const max = Math.max(0, Math.floor(Number(limit) || 0));
  if (!value || !max) return '';
  if (value.length <= max) return value;
  const marker = keepTail ? '\n...（前文已压缩）...\n' : '\n...（中间内容已压缩）...\n';
  if (max <= marker.length) return value.slice(0, max);
  const room = max - marker.length;
  if (keepTail) return `${marker}${value.slice(-room)}`;
  const head = Math.ceil(room * 0.55);
  return `${value.slice(0, head)}${marker}${value.slice(-(room - head))}`;
}

// Allocate a hard character budget across prompt sections. Minimums protect
// critical facts; weights determine how spare room is shared by longer input.
function composePromptSections(sections, maxChars) {
  const active = (Array.isArray(sections) ? sections : [])
    .map((section) => ({
      text: String(section && section.text || '').trim(),
      min: Math.max(0, Number(section && section.minChars) || 0),
      weight: Math.max(0.1, Number(section && section.weight) || 1),
      keepTail: !!(section && section.keepTail),
    }))
    .filter((section) => section.text);
  if (!active.length) return '';
  const limit = Math.max(200, Math.floor(Number(maxChars) || 0));
  const separator = '\n\n';
  const contentLimit = Math.max(0, limit - separator.length * Math.max(0, active.length - 1));
  const minimums = active.map((section) => Math.min(section.text.length, section.min));
  const minimumTotal = minimums.reduce((sum, value) => sum + value, 0);
  const scale = minimumTotal > contentLimit ? contentLimit / Math.max(1, minimumTotal) : 1;
  const allocations = minimums.map((value) => Math.floor(value * scale));
  let remaining = contentLimit - allocations.reduce((sum, value) => sum + value, 0);
  const deficits = active.map((section, index) => Math.max(0, section.text.length - allocations[index]));
  const totalWeight = deficits.reduce((sum, deficit, index) => sum + (deficit > 0 ? active[index].weight : 0), 0);
  if (remaining > 0 && totalWeight > 0) {
    active.forEach((section, index) => {
      if (!deficits[index]) return;
      const extra = Math.min(deficits[index], Math.floor(remaining * section.weight / totalWeight));
      allocations[index] += extra;
    });
    remaining = contentLimit - allocations.reduce((sum, value) => sum + value, 0);
    for (const index of active.map((_, i) => i).sort((a, b) => active[b].weight - active[a].weight)) {
      if (remaining <= 0) break;
      const extra = Math.min(remaining, Math.max(0, active[index].text.length - allocations[index]));
      allocations[index] += extra;
      remaining -= extra;
    }
  }
  const rendered = active
    .map((section, index) => fitTextBudget(section.text, allocations[index], section.keepTail))
    .filter(Boolean)
    .join(separator);
  return rendered.length <= limit ? rendered : fitTextBudget(rendered, limit);
}

function composeOutlinePromptContext({ bookTitle, n, direction, planned, context, previousContext, recalledContext }) {
  return composePromptSections([
    { text: `为《${bookTitle || '本书'}》生成【第${n}章】细纲。`, minChars: 80, weight: 0.2 },
    { text: direction ? `作者补充方向：${direction}` : '', minChars: 300, weight: 0.6 },
    { text: planned ? `【章节规划】\n${planned}` : '', minChars: 900, weight: 2 },
    { text: context ? `【本书资料与前序内容】\n${context}` : '', minChars: 5500, weight: 6 },
    { text: previousContext ? `【章节承接锚点】\n${previousContext}\n本章必须紧接上一章的时间、地点、人物状态和未解决冲突，不得跳跃或重置。` : '', minChars: 2800, weight: 4, keepTail: true },
    { text: recalledContext ? `【知识库相关召回】\n${recalledContext}\n仅将其中与本章相关的设定、伏笔和人物状态纳入细纲，不要机械复述。` : '', minChars: 1600, weight: 3 },
    { text: '请直接产出本章细纲 JSON。', minChars: 80, weight: 0.2 },
  ], OUTLINE_PROMPT_CONTEXT_CHARS);
}

function composeBodyPromptContext({
  bookTitle, n, direction, planText, outlineText, nextOutlineText, nextPlanText,
  context, previousContext, recalledContext, targetWords, minimumWords,
}) {
  return composePromptSections([
    { text: `为《${bookTitle || '本书'}》写第${n}章正文。`, minChars: 80, weight: 0.2 },
    { text: direction ? `作者补充方向：${direction}` : '', minChars: 300, weight: 0.5 },
    { text: planText ? `【本章规划】\n${planText}` : '', minChars: 700, weight: 1.5 },
    { text: `【第${n}章细纲】\n${outlineText}`, minChars: 6500, weight: 8 },
    { text: nextOutlineText ? `【下一章细纲·只用于本章收束钩子，禁止提前展开】\n${nextOutlineText}` : '', minChars: 1000, weight: 1.2 },
    { text: nextPlanText ? `【下一章规划·只用于本章收束钩子】\n${nextPlanText}` : '', minChars: 200, weight: 0.3 },
    { text: context ? `【本书资料与前文】\n${context}` : '', minChars: 5000, weight: 5 },
    { text: previousContext ? `【上一章承接锚点】\n${previousContext}\n请从上一章正文最后的动作、对话或悬念继续写，第一段不得重新介绍世界观或跳到无关场景。` : '', minChars: 3200, weight: 5, keepTail: true },
    { text: recalledContext ? `【知识库相关召回】\n${recalledContext}\n优先遵守其中已确定的人物、世界观、时间线和伏笔；如与本章细纲冲突，以最新细纲和上一章正文为准。` : '', minChars: 1600, weight: 3 },
    { text: `【篇幅要求】本章正文目标约 ${targetWords} 字，至少完成约 ${minimumWords} 字；不要刚写完开头就结束。`, minChars: 150, weight: 0.2 },
    { text: '只输出本章正文，不要解释，不要输出代码围栏，不要提前写下一章。', minChars: 80, weight: 0.2 },
  ], BODY_PROMPT_CONTEXT_CHARS);
}

function continuationAnchorText(raw, limit = CONTINUATION_ANCHOR_CHARS) {
  const value = String(raw || '').trim();
  const max = Math.max(1000, Number(limit) || CONTINUATION_ANCHOR_CHARS);
  if (value.length <= max) return value;
  return `...（更早正文已省略）...\n${value.slice(-max)}`;
}

function composeContinuationMessages({ system, user, raw, currentWords, targetWords, minimumWords }) {
  return [
    { role: 'system', content: String(system || '') },
    { role: 'user', content: String(user || '') },
    { role: 'assistant', content: continuationAnchorText(raw) },
    {
      role: 'user',
      content: `上面的助手消息只保留了已生成正文的结尾，前文已省略。正文目前约 ${currentWords} 字；请从最后一句自然接续，只输出续写内容。本章总长度目标约 ${targetWords} 字，至少写到约 ${minimumWords} 字并完成结尾，不要重复前文。`,
    },
  ];
}

module.exports = {
  compactText, tailText, fitTextBudget, composePromptSections,
  composeOutlinePromptContext, composeBodyPromptContext,
  continuationAnchorText, composeContinuationMessages,
  OUTLINE_PROMPT_CONTEXT_CHARS, BODY_PROMPT_CONTEXT_CHARS, CONTINUATION_ANCHOR_CHARS,
};

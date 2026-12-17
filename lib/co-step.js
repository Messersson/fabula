'use strict';

// 共创「下一步」契约 —— 小说与文档两个工作台共用。
//
// 交互模型：AI 一步一步带着写。每轮结尾必须交代「下一步做什么」+ 2~4 个具体做法
// （第一个是推荐项），作者有想法就直接写建议，没有就点按钮执行。
//
// 为什么用纯文本约定而不是让模型输出 JSON：
//   流式输出是逐字上屏的，模型一旦吐 ```json 围栏，作者会先看到一段生 JSON 再看到按钮。
//   写成「下一步：… + 列表」既人类可读，又能被这里确定性解析成按钮。
//
// 格式（两侧提示词同一份）：
//   下一步：按现有设定写第一章
//   - 直接开写，先给 800 字
//   - 先把第一章的冲突再收紧一点
const STEP_HEAD = /^\s*(?:下一步|方向|接下来)\s*[:：]\s*(.+)$/;
const STEP_ITEM = /^\s*(?:[-*·•]|\d+\s*[.、)）])\s*(.+)$/;

// 从正文尾部解析出下一步与候选做法。
// 只认**最后一段**：正文中间出现的「下一步：」是叙述的一部分，不该变成按钮。
function extractStepPlan(text, { maxItems = 4, maxItemChars = 60 } = {}) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const head = lines[i].match(STEP_HEAD);
    if (!head) continue;
    const options = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j].trim();
      if (!line) continue;
      const item = line.match(STEP_ITEM);
      if (!item) break;
      const label = item[1].trim();
      // 太短没有信息量，太长按钮会撑爆；超出就截断而不是丢弃
      if (label.length >= 2) options.push(label.slice(0, maxItemChars));
      if (options.length >= maxItems) break;
    }
    return { step: head[1].trim().slice(0, 80), options };
  }
  return null;
}

// 把解析出的做法转成小说侧的 nextSteps（带 prompt，点一下就等于把这句话发出去）。
// 第一个标成推荐：前端按钮按顺序渲染，作者不表态时最可能点的就是它。
function toNextSteps(plan) {
  if (!plan || !Array.isArray(plan.options) || !plan.options.length) return [];
  return plan.options.map((label, index) => ({
    // 推荐项不再加 ▶ 前缀：图标是「AI 味」的一部分，靠顺序表达推荐即可。
    label,
    prompt: label,
  }));
}

// 成稿时把尾部的「下一步」块剥掉：清单不该跟着正文一起落库。
function stripStepPlan(text) {
  const s = String(text || '');
  const lines = s.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    if (STEP_HEAD.test(lines[i])) return lines.slice(0, i).join('\n').trim();
    if (!STEP_ITEM.test(lines[i])) return s;
  }
  return s;
}

// ---------- 追问契约 ----------
//
// 「下一步」是 AI 建议作者做什么；「追问」是 AI 反过来需要作者告诉它什么。
// 两者在前端是两个不同的卡片，不能混为一谈：混了作者会以为「答问题」和「下指令」
// 是同一件事，点错之后 AI 的行为完全不符合预期。
//
// 格式（与提示词的【追问】段一致）：
//   问：主角开局是主动型还是被动型？
//   - 主动型，开局就有明确目标
//   - 被动型，被事件推着走
const ASK_HEAD = /^\s*问\s*[:：]\s*(.+)$/;
const ASK_ITEM = /^\s*(?:[-*·•]|\d+\s*[.、)）])\s*(.+)$/;

// 抽出第一个带候选答案的提问。
// 只认「问：」开头：普通问句散落在讨论里（「你觉得呢？」），
// 那些是对话的一部分，抽出来当卡片反而打断了交流。
function extractAskPlan(text, { maxItems = 3, maxItemChars = 60 } = {}) {
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const head = lines[i].match(ASK_HEAD);
    if (!head) continue;
    const question = head[1].trim().slice(0, 120);
    if (question.length < 4) continue;
    const options = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j].trim();
      if (!line) continue;
      // 撞到下一个提问或「下一步」抬头就停：这是另一块内容了
      if (ASK_HEAD.test(line) || STEP_HEAD.test(line)) break;
      const item = line.match(ASK_ITEM);
      if (!item) break;
      const label = item[1].trim();
      if (label.length >= 2) options.push(label.slice(0, maxItemChars));
      if (options.length >= maxItems) break;
    }
    // 没候选答案的提问不转卡片：前端 askopts 卡片必须有点的东西，
    // 一个没有选项的卡片比不出现更让人困惑。
    if (options.length) return { question, options };
  }
  return null;
}

module.exports = {
  extractStepPlan, toNextSteps, stripStepPlan, STEP_HEAD, STEP_ITEM,
  extractAskPlan, ASK_HEAD, ASK_ITEM,
};

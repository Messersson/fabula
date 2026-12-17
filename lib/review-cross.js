'use strict';

// 交叉验证：把多位评审员的意见合并成一份「哪些一致、哪些冲突、哪些要仲裁」。
//
// 为什么单独成模块：
// 这段约 400 行，全部是纯计算——文本相似度、同义合并、对立判定、加权打分。
// 它不写数据库、不调模型（除了仲裁那一步），因此可以直接单元测试。
// 原来它夹在评审引擎中间，任何一次「合并规则」的调整都必须重跑整个评审流程才能验证。
//
// 独立性靠结构保证：评审员之间互不可见，汇总只发生在这里。

const { one } = require('./db');
const llm = require('./llm');
const quality = require('./doc-quality');
const { SEVERITY_WEIGHT } = require('./review-limits');
const { channelOf } = require('./review-panel');
const log = require('./log');

// ---------- 交叉验证 ----------

// 两位评审员说的是不是同一件事。
//
// 只比文字相似度是不行的，实测数据说明了原因：
//   「论证过于简略，只有结论没有机制解释」vs「论证过简，缺少机制层面的解释」= 0.333（同一问题换说法）
//   「论证缺少机制解释」vs「论证缺少数据支撑」                      = 0.429（同维度两个不同问题）
// 后者的相似度反而更高——任何单一阈值都会同时犯两种错：要么漏合并共识，要么把两个问题并成一个。
//
// 所以判据分三层：
//   1. 问题类型（缺 / 冗余 / 不一致 / 格式）不同 → 一定不是同一件事（它们甚至可能构成分歧）；
//   2. 类型相同但核心词没有重合（「机制」vs「数据」）→ 是同一维度下的两个问题；
//   3. 类型相同且核心词有重合 → 是同一件事的两种说法。
const SIGNATURE_RULES = [
  ['lack', /(简略|过简|缺少|缺失|不足|没有|单薄|不够|空泛|空洞|模糊|偏少)/],
  ['redundant', /(冗余|重复|啰嗦|过长|堆砌|偏多)/],
  ['inconsistent', /(不一致|矛盾|漂移|前后不一|自相矛盾)/],
  ['format', /(不规范|格式|体例|缺项|编号乱)/],
];

function signatureOf(text) {
  const source = String(text || '');
  return SIGNATURE_RULES.filter(([, pattern]) => pattern.test(source)).map(([name]) => name).sort().join('+');
}

// 核心词：去掉问题类型词与高频虚词之后剩下的二元字组。
// 「机制解释」与「机制层面的解释」共享「机制」；「机制」与「数据支撑」什么都不共享。
const FILLER_GRAMS = new Set([
  '这个', '那个', '以及', '并且', '而且', '但是', '所以', '因为', '如果', '可以', '需要', '应该',
  '没有', '缺少', '不足', '过于', '比较', '非常', '比较', '部分', '问题', '方面', '情况', '进行',
  '一个', '一些', '这些', '那些', '不是', '就是', '还是', '或者', '同时', '另外', '此外',
]);

function coreTokens(text) {
  const clean = String(text || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  const set = new Set();
  for (let i = 0; i + 2 <= clean.length; i += 1) {
    const gram = clean.slice(i, i + 2);
    if (!FILLER_GRAMS.has(gram)) set.add(gram);
  }
  return set;
}

function sameIssue(a, b) {
  const textA = String(a && a.text || '');
  const textB = String(b && b.text || '');
  if (!textA || !textB) return false;
  const sigA = signatureOf(textA);
  const sigB = signatureOf(textB);
  // 类型明确且不同：不是同一件事（过简 vs 冗余 就是这种）
  if (sigA && sigB && sigA !== sigB) return false;

  const tokensA = coreTokens(textA);
  const tokensB = coreTokens(textB);
  let shared = 0;
  for (const gram of tokensA) if (tokensB.has(gram)) shared += 1;
  const sameDimension = a.dimension && b.dimension && a.dimension === b.dimension;

  // 核心词有重合，且（类型相同或维度相同）→ 同一件事的两种说法
  if (shared >= 1 && (sigA === sigB || sameDimension)) {
    // 同维度下核心词重合太少时，要求类型一致，避免「都提到论证」就被并成一条
    if (shared >= 2 || sigA === sigB) return true;
  }
  // 没有类型词可比时退回文字相似度（阈值高，避免误并）
  if (!sigA && !sigB) {
    const score = quality.similarity(quality.bigrams(textA), quality.bigrams(textB));
    return sameDimension ? score >= 0.5 : score >= 0.7;
  }
  return false;
}

// 冲突识别：同一维度上出现方向相反的评价。
// 「论证过简」与「论证冗余」不是同一条意见的两种说法，是两种相反的修改方向——
// 盲目合并会让创作者 AI 收到「加长」和「删减」两条互斥指令。
const OPPOSITE_PAIRS = [
  [/(简略|不足|缺少|单薄|过于简|不够充分|太短)/, /(冗余|啰嗦|过长|重复|堆砌|过于详|太长)/],
  [/(过多|过量|偏多)/, /(过少|偏少)/],
  [/(过于抽象|太虚|空泛)/, /(过于琐碎|太细|细节堆砌)/],
];

function detectConflict(a, b) {
  if (a.dimension !== b.dimension) return false;
  for (const [left, right] of OPPOSITE_PAIRS) {
    if ((left.test(a.text) && right.test(b.text)) || (right.test(a.text) && left.test(b.text))) return true;
  }
  return false;
}

// 评审员给出的建议里，哪几条是在回应这条问题。
// 建议的 issue 字段是对应的问题原文；换一种说法也要能对上，所以复用 sameIssue。
function suggestionsFor(issue, suggestions) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  const seen = new Set();
  return list.filter((item) => {
    if (!item || !item.change) return false;
    const anchor = String(item.issue || '').trim();
    if (!anchor) return false;
    const same = sameIssue(
      { text: anchor, dimension: issue.dimension },
      { text: issue.text, dimension: issue.dimension },
    ) || String(anchor).includes(String(issue.text).slice(0, 12))
      || String(issue.text).includes(anchor.slice(0, 12));
    if (!same) return false;
    if (seen.has(item.change)) return false;
    seen.add(item.change);
    return true;
  }).slice(0, 4);
}

// 把一条问题 + 对应建议写成可执行的修改指令。
// 只写问题原文（「论证过简」）模型会自己猜怎么改；写清「改什么/怎么改/为什么」才能落地。
function instructionOf(issue, suggestions = []) {
  if (!suggestions.length) return issue.text;
  return suggestions.map((item) => {
    const how = item.how ? `；怎么改：${item.how}` : '';
    const why = item.why ? `；为什么：${item.why}` : '';
    return `改什么：${item.change}${how}${why}`;
  }).join(' ／ ').slice(0, 500);
}

// 合并一个簇里所有评审员对同一问题的建议（按 change 去重）。
function suggestionsOf(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    for (const suggestion of item.suggestions || []) {
      const key = String(suggestion.change || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ ...suggestion, reviewer: item.reviewerName || '' });
    }
  }
  return out.slice(0, 6);
}

// 维度汇总：需求第六条要求「按维度归类」。
// 报告里给出一张维度表（问题数/采纳数/共识数/参与评审员），作者一眼能看出问题集中在哪。
function summarizeDimensions(decisions = []) {
  const map = new Map();
  for (const item of decisions) {
    const key = String(item.dimension || '综合');
    const row = map.get(key) || { dimension: key, issues: 0, adopted: 0, consensus: 0, reviewers: new Set() };
    row.issues += 1;
    if (item.adopted) row.adopted += 1;
    if (item.kind === 'consensus') row.consensus += 1;
    for (const reviewer of item.reviewers || []) row.reviewers.add(String(reviewer));
    map.set(key, row);
  }
  return [...map.values()]
    .map((row) => ({ dimension: row.dimension, issues: row.issues, adopted: row.adopted, consensus: row.consensus, reviewers: row.reviewers.size }))
    .sort((a, b) => b.issues - a.issues || b.adopted - a.adopted);
}

function crossValidate(opinions) {
  const valid = opinions.filter((item) => item && !item.error);
  const entries = [];
  for (const opinion of valid) {
    for (const issue of opinion.issues) {
      entries.push({
        ...issue,
        reviewerId: opinion.reviewerId,
        reviewerName: opinion.reviewerName,
        suggestions: suggestionsFor(issue, opinion.suggestions),
      });
    }
  }
  // 聚类：跨评审员的同一问题合并成一条「共识」
  const clusters = [];
  for (const entry of entries) {
    const hit = clusters.find((cluster) => cluster.items.some((item) => sameIssue(item, entry)));
    if (hit) hit.items.push(entry);
    else clusters.push({ items: [entry] });
  }

  // 分歧识别必须在**聚类之间**做，而不是只在聚类内部。
  // 「论证过简」与「论证冗余」是方向相反的两条意见，相似度很低、一定落在两个簇里——
  // 只在簇内比对，这类最需要仲裁的分歧永远不会被发现，两条互斥指令会一起被采纳。
  const conflictGroups = [];
  const consumed = new Set();
  for (let i = 0; i < clusters.length; i += 1) {
    if (consumed.has(i)) continue;
    for (let j = i + 1; j < clusters.length; j += 1) {
      if (consumed.has(j)) continue;
      const a = clusters[i].items[0];
      const b = clusters[j].items[0];
      if (!detectConflict(a, b)) continue;
      consumed.add(i); consumed.add(j);
      conflictGroups.push([clusters[i], clusters[j]]);
      break;
    }
  }

  const decisions = [];
  const needArbitration = [];
  // 分歧处理按「多数倾向优先」：
  //   2 票 vs 1 票 → 采纳多数、把少数意见写进理由（这正是评审机制要保留的信息）；
  //   1 票 vs 1 票 → 才需要评审组长仲裁。
  // 一有分歧就全部回抛给仲裁，既慢又贵，而且多数倾向本来就已经是可靠信号。
  for (const group of conflictGroups) {
    const sides = group.map((cluster) => ({
      items: cluster.items,
      reviewers: [...new Set(cluster.items.map((item) => item.reviewerId))],
      text: cluster.items[0].text,
      suggestions: suggestionsOf(cluster.items),
      severity: cluster.items.reduce((worst, item) => ((SEVERITY_WEIGHT[item.severity] || 0) > (SEVERITY_WEIGHT[worst] || 0) ? item.severity : worst), 'minor'),
    })).sort((a, b) => b.reviewers.length - a.reviewers.length);
    const majority = sides[0];
    const minority = sides[1];
    const allReviewers = [...new Set(sides.flatMap((side) => side.reviewers))];
    const dimension = majority.items[0].dimension || '综合';
    if (majority.reviewers.length > minority.reviewers.length) {
      const suggestions = suggestionsOf(majority.items);
      decisions.push({
        kind: 'conflict',
        dimension,
        text: majority.text,
        severity: majority.severity,
        reviewers: allReviewers,
        suggestions,
        adopted: 1,
        reason: `分歧（${majority.reviewers.length} 票 vs ${minority.reviewers.length} 票）：`
          + `按多数倾向采纳「${majority.text.slice(0, 60)}」；`
          + `少数意见已记录——「${minority.text.slice(0, 60)}」`,
        instruction: instructionOf(majority.items[0], suggestions),
      });
      continue;
    }
    const decision = {
      kind: 'conflict',
      dimension,
      text: `${majority.text} ／ ${minority.text}`,
      severity: majority.severity,
      reviewers: allReviewers,
      suggestions: [...suggestionsOf(majority.items), ...suggestionsOf(minority.items)].slice(0, 6),
      adopted: 0,
      reason: '评审员意见均分（1 票 vs 1 票）且方向相反，待复评裁决',
      instruction: '',
      // 两方原文要留着：回抛给评审团复评时，必须把「两种相反意见」原样摆出来
      sides: [
        { text: majority.text, reviewers: majority.reviewers },
        { text: minority.text, reviewers: minority.reviewers },
      ],
    };
    decisions.push(decision);
    needArbitration.push(decision);
  }
  const activeClusters = clusters.filter((cluster, index) => !consumed.has(index));
  for (const cluster of activeClusters) {
    const items = cluster.items;
    const reviewers = [...new Set(items.map((item) => item.reviewerId))];
    const severity = items.reduce((worst, item) => ((SEVERITY_WEIGHT[item.severity] || 0) > (SEVERITY_WEIGHT[worst] || 0) ? item.severity : worst), 'minor');
    const dimension = items[0].dimension || '综合';
    const suggestions = suggestionsOf(items);
    // 共识：两位以上评审员独立提出同一问题，权重最高
    if (reviewers.length >= 2) {
      decisions.push({
        kind: 'consensus',
        dimension,
        text: items[0].text,
        severity,
        reviewers,
        suggestions,
        adopted: 1,
        reason: `${reviewers.length} 位评审员独立提出同一问题，按共识处理`,
        instruction: instructionOf(items[0], suggestions),
      });
      continue;
    }
    // 单人意见：致命问题一律采纳；重要问题采纳；一般问题记录不采纳
    const adopted = severity === 'fatal' || severity === 'major';
    decisions.push({
      kind: 'single',
      dimension,
      text: items[0].text,
      severity,
      reviewers,
      suggestions,
      adopted,
      reason: adopted
        ? (severity === 'fatal' ? '单人提出但属致命问题：影响作品成立，必须改' : '单人提出但属重要问题：建议采纳')
        : '单人提出的一般问题：记录备查，本轮不改',
      instruction: instructionOf(items[0], suggestions),
    });
  }
  // conflicts 只返回真正需要仲裁的那些（平票），多数倾向已就地裁决
  return { decisions, conflicts: needArbitration, opinionCount: valid.length, issueCount: entries.length };
}

// 冲突仲裁：方案六要求「若意见均分且争议影响重大，可将该争议点单独回抛给评审团补充说明」。
//
// 所以先回抛给评审团本身：每位评审员看到「两种相反意见」的原文，各自判一次哪边更站得住。
// 票多的一方胜出——这比让一个没参与评审的「组长」拍板更符合机制的本意：
// 裁决应该来自评审团内部的分歧收敛，而不是外部权威。
// 只有复评也平票（或全部调用失败）时，才退回单一组长裁决。
async function arbitrate({ work, decisions = [], panel = null, onUsage = null, signal = null }) {
  // 只处理「待裁决的分歧」，其余原样返回。
  // 返回的是**完整决策数组**，调用方按位置合并——早先按 text 匹配，
  // 而裁决会把 text 换成胜方原文，于是匹配不上、裁决结果被静默丢弃。
  const pending = decisions.filter((item) => item.kind === 'conflict' && !item.adopted);
  if (!pending.length) return decisions;
  const channel = llm.activeChannel();
  if (!channel || !channel.baseUrl) return decisions;

  const replaced = new Map();
  // 第一步：回抛给评审团复评
  for (const conflict of pending) {
    if (!Array.isArray(conflict.sides) || conflict.sides.length < 2) continue;
    const reviewers = (panel && Array.isArray(panel.reviewers)) ? panel.reviewers : [];
    const votes = [];
    for (const reviewer of reviewers) {
      try {
        const vote = await pollConflict({
          reviewer, work, conflict, onUsage, signal,
        });
        if (vote) votes.push(vote);
      } catch (error) {
        // 单个评审员复评失败不影响其他票，但必须留痕：
        // 否则「没有票」和「全部失败」在结果里长得一模一样。
        log.warn('review', `评审员 ${reviewer.name || reviewer.id} 复评失败`, error);
      }
    }
    const sideOne = votes.filter((item) => item.side === 1).length;
    const sideTwo = votes.filter((item) => item.side === 2).length;
    if (sideOne !== sideTwo) {
      const winnerIndex = sideOne > sideTwo ? 0 : 1;
      const winner = conflict.sides[winnerIndex];
      const loser = conflict.sides[winnerIndex === 0 ? 1 : 0];
      replaced.set(conflict, {
        ...conflict,
        adopted: 1,
        text: winner.text,
        suggestions: winner.suggestions || [],
        instruction: instructionOf({ text: winner.text }, winner.suggestions || []),
        reason: `评审团复评（${Math.max(sideOne, sideTwo)} 票 vs ${Math.min(sideOne, sideTwo)} 票）：`
          + `采纳「${winner.text.slice(0, 50)}」；另一种意见已记录——「${loser.text.slice(0, 50)}」`,
        arbitration: { mode: 'panel', votes: votes.length, sideOne, sideTwo },
      });
      continue;
    }
    // 复评仍平票：交给组长
    replaced.set(conflict, { ...conflict, arbitration: { mode: 'chief-pending', votes: votes.length, sideOne, sideTwo } });
  }

  // 用「原始决策 → 最新状态」的映射：裁决会生成新对象，
  // 若拿新对象当 key，后面组长裁决的结果会写到错的键上，合并时读不到。
  const needChief = [...replaced.entries()].filter(([, item]) => item.arbitration && item.arbitration.mode === 'chief-pending');
  const merge = () => decisions.map((item) => replaced.get(item) || item);
  if (!needChief.length) return merge();
  const sys = [
    '你是评审组长，负责裁决评审团内部的分歧。',
    '只依据正文判断哪一方更站得住，不要折中成「既要又要」。',
    '只输出 JSON。',
  ].join('\n');
  const user = [
    `【作品】${work.title}`,
    '【分歧清单】',
    ...needChief.map(([, item], index) => `${index + 1}. [${item.dimension}] ${item.text}（提出者：${item.reviewers.join('、')}）`),
    `【正文】\n${String(work.text || '').slice(0, 12000)}`,
    '【输出格式】',
    '{"rulings":[{"index":1,"winner":"意见原文里更成立的那一方","reason":"为什么","instruction":"给作者的具体修改指令"}]}',
  ].join('\n\n');
  let raw = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: channel.baseUrl, apiKey: channel.key, model: channel.model || '',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.2, maxTokens: 1200, signal: signal || undefined,
  })) {
    if (ev.type === 'delta') raw += ev.text;
    if (ev.type === 'meta' && ev.usage && onUsage) onUsage(ev.usage);
  }
  const parsed = require('./doc-craft').extractJson(raw);
  const rulings = Array.isArray(parsed && parsed.rulings) ? parsed.rulings : [];
  needChief.forEach(([original, item], index) => {
    const ruling = rulings.find((entry) => Number(entry && entry.index) === index + 1) || null;
    if (!ruling) {
      replaced.set(original, { ...item, reason: `${item.reason}；组长裁决没有返回结论，本轮不改` });
      return;
    }
    replaced.set(original, {
      ...item,
      adopted: 1,
      reason: `评审团复评平票（${item.arbitration.sideOne} 票 vs ${item.arbitration.sideTwo} 票），由评审组长裁决：`
        + String(ruling.reason || '采纳更站得住的一方').slice(0, 180),
      instruction: String(ruling.instruction || ruling.winner || item.text).slice(0, 240),
      arbitration: { ...item.arbitration, mode: 'chief' },
    });
  });
  return merge();
}

// 向一位评审员复评一个分歧点：只让他判「哪边更站得住」，不重新审全篇。
async function pollConflict({ reviewer, work, conflict, onUsage = null, signal = null }) {
  const channel = channelOf(reviewer.channelId);
  const sys = [
    `你是「${reviewer.name}」，评审团成员。现在评审团内部出现分歧，需要你补充说明。`,
    reviewer.persona ? `【角色人设】${reviewer.persona}` : '',
    '只判断哪一方更站得住，不要折中成「两者都要注意」。只输出 JSON。',
  ].filter(Boolean).join('\n');
  const user = [
    `【作品】${work.title}（${work.typeName}）`,
    `【分歧维度】${conflict.dimension}`,
    `【意见 A】${conflict.sides[0].text}`,
    `【意见 B】${conflict.sides[1].text}`,
    `【正文节选】\n${String(work.text || '').slice(0, 6000)}`,
    '【输出格式】{"side": 1 或 2, "reason": "为什么这一方更站得住（一句话）"}',
  ].join('\n\n');
  let raw = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: channel.baseUrl, apiKey: channel.key, model: channel.model || '',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.2, maxTokens: 400, signal: signal || undefined,
  })) {
    if (ev.type === 'delta') raw += ev.text;
    if (ev.type === 'meta' && ev.usage && onUsage) onUsage(ev.usage);
  }
  const parsed = require('./doc-craft').extractJson(raw);
  const side = Number(parsed && parsed.side);
  if (side !== 1 && side !== 2) return null;
  return { reviewerId: reviewer.id, reviewerName: reviewer.name, side, reason: String(parsed.reason || '').slice(0, 200) };
}

module.exports = {
  signatureOf, coreTokens, sameIssue, detectConflict,
  suggestionsFor, instructionOf, suggestionsOf, summarizeDimensions,
  crossValidate, arbitrate, pollConflict,
  SIGNATURE_RULES, OPPOSITE_PAIRS,
};

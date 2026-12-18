'use strict';

// 小说全托管轻度门禁缺陷局部自愈：
// 本地门禁若只卡在「残留代码围栏 / 模型自述 / 多余标题 / 内部重复段 / AI 套话超标 / 末尾差半句」，
// 不该整章丢弃重写 3000 字——先做零成本确定性清理，再对套话/收尾做一次轻量定向修补。
const llm = require('./llm');
const quality = require('./quality-gate');

const HEALABLE_CODES = new Set(['cliche', 'format', 'ending', 'repeat_internal']);
const META_LINE_RE = /^(?:作为(?:一个)?(?:AI|人工智能|语言模型)|以下是(?:我)?(?:为你)?(?:生成|撰写|续写)|希望(?:这|本)章(?:能)?(?:让|令)你(?:满意)|本章(?:完|结束)[。\s]*$)/i;
const EOS_RE = /<\|(?:eos|endoftext|im_end|end)\|>/gi;

function deterministicClean(body) {
  let text = String(body || '').replace(/\r\n?/g, '\n');
  text = text.replace(/```[a-zA-Z0-9_-]*\n?/g, '').replace(EOS_RE, '');
  const rawLines = text.split('\n');
  const kept = [];
  let headingSeen = false;
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (META_LINE_RE.test(trimmed)) continue;
    if (/^#{1,3}\s+/.test(trimmed)) {
      if (!headingSeen) {
        headingSeen = true;
        kept.push(line);
      } else {
        // 多余的 Markdown 标题降为普通分隔段，避免误删标题里的剧情信息
        kept.push(trimmed.replace(/^#{1,3}\s+/, ''));
      }
      continue;
    }
    kept.push(line);
  }
  text = kept.join('\n').replace(/\n{4,}/g, '\n\n').trim();
  // 去重完全相同的长段落
  const paras = text.split(/\n{2,}/);
  const seen = new Set();
  const deduped = [];
  for (const p of paras) {
    const norm = p.replace(/[\s\u3000，。！？、；：…—「」『』“”"'‘’]/g, '');
    if (norm.length >= 80 && seen.has(norm)) continue;
    if (norm.length >= 80) seen.add(norm);
    deduped.push(p);
  }
  return deduped.join('\n\n').trim();
}

function isSelfHealable(gate) {
  if (!gate || gate.passed) return false;
  const hard = (gate.issues || []).filter((item) => item.severity === 'hard');
  if (!hard.length) return false;
  return hard.every((item) => HEALABLE_CODES.has(item.code));
}

async function trySelfHeal({
  bookId, body, gate, chn, model, outline = null, previousBody = '',
  title = '', chapterNum = 0, targetWords = 2400, expectedPov = '',
  normalizeBody = null, onUsage = null,
}) {
  if (!isSelfHealable(gate)) return { healed: false };
  const norm = typeof normalizeBody === 'function' ? normalizeBody : (text) => text;

  // 第一步：零成本确定性清理（围栏、自述、多余标题、内部重复段）
  const cleaned = norm(deterministicClean(body), title, chapterNum);
  if (cleaned && cleaned !== body) {
    const g1 = quality.runLocalGate({
      bookId, body: cleaned, outline, previousBody, targetWords, expectedPov,
    });
    if (g1.passed) return { healed: true, body: cleaned, gate: g1, method: 'deterministic' };
    body = cleaned;
    gate = g1;
    if (!isSelfHealable(gate)) return { healed: false };
  }

  // 第二步：针对 AI 套话或末尾未收尾做一次轻量局部修补（保留原有剧情与篇幅）
  if (!chn || !chn.baseUrl) return { healed: false };
  const hardIssues = (gate.issues || []).filter((item) => item.severity === 'hard');
  const fixPrompts = hardIssues.map((item, i) => `${i + 1}. ${item.message}`).join('\n');
  const sys = [
    '你是资深网文文字编辑，只做精准局部修补，绝不改写剧情走向与人物设定。',
    '要求：逐条消除下面指出的硬伤（替换 AI 套话为具体动作/神态/细节；补全未收尾的最后一句）；其余满意的段落原样保留，保持字数基本不变；直接输出修补后的完整章节正文，不要任何说明。',
  ].join('\n');
  const user = `【需修补的局部问题】\n${fixPrompts}\n\n【原章正文】\n${body}`;
  try {
    const repairedRaw = await llm.chatOnce({
      baseUrl: chn.baseUrl,
      apiKey: chn.key,
      model: model || chn.model || 'deepseek-chat',
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      temperature: 0.4,
      maxTokens: Math.min(8192, Math.max(1200, Math.ceil(body.length * 1.4))),
      onMeta: (ev) => { if (ev && ev.usage && typeof onUsage === 'function') onUsage(ev.usage); },
    });
    const candidate = norm(deterministicClean(repairedRaw), title, chapterNum);
    if (!candidate || candidate.length < Math.floor(body.length * 0.85)) return { healed: false };
    const g2 = quality.runLocalGate({
      bookId, body: candidate, outline, previousBody, targetWords, expectedPov,
    });
    if (g2.passed) return { healed: true, body: candidate, gate: g2, method: 'targeted' };
  } catch (error) {
    // 局部自愈失败不影响外层重试，退回原有完整重写路径
    return { healed: false };
  }
  return { healed: false };
}

module.exports = { deterministicClean, isSelfHealable, trySelfHeal, HEALABLE_CODES };

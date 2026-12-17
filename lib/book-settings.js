'use strict';

// 书籍设置与元数据：settings 表的键值约定 + book_meta 的读写。
//
// 为什么要从 handlers-core 下沉：
// 小说生成（大纲、正文、全托管）几乎每一步都要读「这本书多少章、每章多少字、
// 文风怎么设、主技能是哪个」。这些读取原来只能通过 handlers-core 拿，
// 于是任何想从 handlers-misc 里拆出去的新模块都会反向依赖处理器层——
// 拆分就变成了循环依赖，只能一直堆在同一个 3000 行文件里。
//
// 依赖方向：本模块只依赖 db 与 json-safe，属于 L1，谁都可以用。
// handlers-core 保留同名函数作为转发，外部调用方无需改动。

const { q, one, run } = require('./db');
const { readJsonArray } = require('./json-safe');

// ---------- settings 键值 ----------
// 渠道条目标准化：前端依赖 models/modelLabels 等字段
function normalizeChannelsJson(raw) {
  let arr;
  try {
    arr = raw ? JSON.parse(raw) : [];
  } catch {
    // 渠道 JSON 坏掉时返回空数组：这条链路的上游是用户在设置页手改的内容，
    // 一处语法错误不应该让整页设置打不开。真正的噪音在写入时就会被 normalize。
    return '[]';
  }
  if (!Array.isArray(arr)) return '[]';
  const out = arr
    .filter((c) => c.id !== 'ch_builtin_free' && !(c && c.builtin && c.providerId === 'builtin'))
    .map((c) => ({
      ...c,
      models: Array.isArray(c.models) ? c.models : [],
      modelLabels: c.modelLabels && typeof c.modelLabels === 'object' ? c.modelLabels : {},
      type: c.type || 'direct',
      builtin: !!c.builtin,
    }));
  return JSON.stringify(out);
}

function getSettings() {
  const out = {};
  for (const r of q(`SELECT key, value FROM settings`)) {
    out[r.key] = /^channel_key__/.test(r.key) ? '***' : r.value;
  }
  if (out.channels) out.channels = normalizeChannelsJson(out.channels);
  return out;
}

function getSetting(key) {
  const row = one(`SELECT value FROM settings WHERE key=?`, key);
  return row ? row.value : null;
}

function setSetting(k, v) {
  if (/^channel_key__/.test(k) && v === '***') return;
  if (k === 'channels') v = normalizeChannelsJson(v);
  run(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v == null ? '' : String(v));
}

function positiveInt(value) {
  const n = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function getBookPlanSettings({ bookId }) {
  if (!bookId) return { totalChapters: 0, chapterWords: 0 };
  const s = getSettings();
  return {
    totalChapters: positiveInt(s[`book_total_chapters__${bookId}`]),
    chapterWords: positiveInt(s[`book_chapter_words__${bookId}`]),
  };
}

function setBookPlanSettings({ bookId, totalChapters, chapterWords }) {
  if (!bookId) throw new Error('缺少 bookId');
  const total = Math.min(5000, positiveInt(totalChapters));
  const words = Math.min(50000, positiveInt(chapterWords));
  setSetting(`book_total_chapters__${bookId}`, total || '');
  setSetting(`book_chapter_words__${bookId}`, words || '');
  return { ok: true, totalChapters: total, chapterWords: words };
}

// ---------- book_meta ----------
function getBookMeta(bookId) {
  let m = one(`SELECT * FROM book_meta WHERE book_id=?`, bookId);
  if (!m) {
    run(`INSERT INTO book_meta(book_id,style_json,humanize,primary_skill,support_skills_json) VALUES(?,?,0,NULL,'[]')`, bookId, 'null');
    m = one(`SELECT * FROM book_meta WHERE book_id=?`, bookId);
  }
  return {
    styleJson: m.style_json, humanize: !!m.humanize, primarySkill: m.primary_skill,
    supportSkills: readJsonArray(m.support_skills_json, []), leadText: m.lead_text || '',
  };
}

function setBookMeta(bookId, { styleJson, humanize, primarySkill, supportSkills, leadText }) {
  const m = getBookMeta(bookId);
  run(`INSERT INTO book_meta(book_id,style_json,humanize,primary_skill,support_skills_json,lead_text)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(book_id) DO UPDATE SET style_json=excluded.style_json, humanize=excluded.humanize,
         primary_skill=excluded.primary_skill, support_skills_json=excluded.support_skills_json,
         lead_text=excluded.lead_text`,
    bookId,
    styleJson !== undefined ? JSON.stringify(styleJson) : m.styleJson,
    humanize !== undefined ? (humanize ? 1 : 0) : (m.humanize ? 1 : 0),
    primarySkill !== undefined ? primarySkill : m.primarySkill,
    supportSkills !== undefined ? JSON.stringify(supportSkills) : JSON.stringify(m.supportSkills),
    leadText !== undefined ? leadText : m.leadText);
}

function getBookStyle({ bookId }) {
  const m = getBookMeta(bookId);
  let raw = null;
  try {
    raw = m.styleJson ? JSON.parse(m.styleJson) : null;
  } catch {
    // 历史数据里存过非 JSON 的裸字符串（'auto' / 'off' / 'style:xxx'），
    // 这是旧格式而不是损坏，下面按字符串分支正常处理。
    raw = m.styleJson;
  }
  const fallback = {
    key: 'auto', resolvedKey: 'auto', resolvedName: '自动·跟随题材',
    isAuto: true, hasDistill: false, needsRedistill: false, styleSkillId: null,
  };
  if (!raw) return fallback;
  if (typeof raw === 'string') {
    if (raw === 'auto') return fallback;
    if (raw === 'off') return { ...fallback, key: 'off', resolvedKey: 'off', resolvedName: '关闭', isAuto: false };
    if (raw === 'distill') return { ...fallback, key: 'distill', resolvedKey: 'distill', resolvedName: '原作风格', isAuto: false };
    if (raw.startsWith('style:')) {
      const id = raw.slice(6);
      const skill = one(`SELECT * FROM skills WHERE id=?`, id);
      return {
        ...fallback, key: raw, resolvedKey: raw, resolvedName: skill ? skill.name : '已失效文风',
        isAuto: false, styleSkillId: id, summary: skill ? skill.prompt_template : '',
      };
    }
    return { ...fallback, key: raw, resolvedKey: raw, resolvedName: raw, isAuto: false };
  }
  if (raw && typeof raw === 'object') {
    const id = raw.styleSkillId || (String(raw.key || '').startsWith('style:') ? String(raw.key).slice(6) : '');
    const skill = id ? one(`SELECT * FROM skills WHERE id=?`, id) : null;
    return {
      ...fallback, ...raw,
      styleSkillId: id || raw.styleSkillId || null,
      resolvedName: raw.resolvedName || (skill ? skill.name : raw.key || '本书文风'),
      summary: raw.summary || (skill ? skill.prompt_template : ''),
      hasDistill: !!raw.hasDistill,
      needsRedistill: !!raw.needsRedistill,
      isAuto: raw.key === 'auto' || !!raw.isAuto,
    };
  }
  return fallback;
}

module.exports = {
  normalizeChannelsJson,
  getSettings, getSetting, setSetting, positiveInt,
  getBookPlanSettings, setBookPlanSettings,
  getBookMeta, setBookMeta, getBookStyle,
};

'use strict';

// 小说正文生成之前的「上下文装配」：章节摘要、章节计划、召回资料、上一章锚点。
//
// 为什么单独成模块：
// 这些函数决定模型在看到提示词之前，究竟「记得」这本书的哪些部分。它们是长篇
// 不断线的关键，也是最容易出错的地方（摘要重复物化、计划窗口越界、召回串到他书）。
// 原来它们夹在一个 2600 行的文件里，和导入导出、离线桩混在一起，改动风险很高。
//
// 依赖方向：只依赖 L1（book-settings / manuscript-store）与纯函数模块，
// 不依赖任何 handlers-*，因此可以被引擎层和测试直接引用。

const { q, one, run, transaction, DATA_DIR } = require('./db');
const settings = require('./book-settings');
const manuscript = require('./manuscript-store');
const longform = require('./longform-memory');
const knowledge = require('./vector-store');
const pk = require('./prompts');
const llm = require('./llm');
const { chapterNumberFromName } = require('./chapter-names');
const novelPrompt = require('./novel-prompt');
const { readJson, readJsonArray } = require('./json-safe');
const auditFeedback = require('./novel-audit-feedback');

const {
  compactText, tailText, fitTextBudget, composePromptSections,
  composeOutlinePromptContext, composeBodyPromptContext,
  continuationAnchorText, composeContinuationMessages,
} = novelPrompt;

const now = () => Date.now();
const BOOK_FORMS = new Set(['short', 'medium', 'midlong', 'long', 'million']);
const PLAN_WINDOW_CHAPTERS = 20;
const SUMMARY_CONTEXT_CHAPTERS = 10;
const SUMMARY_SNAPSHOT_CHAPTERS = 20;
const CHAPTER_SUMMARY_CHARS = 1400;
const SUMMARY_APPEND_PENDING_PREFIX = 'chapter_summary_append_pending__';

function configuredForm(book) {
  if (!book || !book.id) return '';
  const form = String(settings.getSettings()[`book_form__${book.id}`] || '').trim();
  return BOOK_FORMS.has(form) ? form : '';
}
function formFor(book) {
  const explicit = configuredForm(book);
  if (explicit) return explicit;
  if (!book) return 'midlong';
  const w = book.word_count || 0;
  if (w > 0 && w < 30000) return 'short';
  if (w <= 150000) return 'medium';
  if (w <= 500000) return 'midlong';
  if (w <= 1000000) return 'long';
  return 'million';
}
function bookPlanPrompt(bookId) {
  const plan = settings.getBookPlanSettings({ bookId });
  if (!plan.totalChapters && !plan.chapterWords) return '';
  const lines = ['【本书容量规划】'];
  if (plan.totalChapters) lines.push(`- 全书预计 ${plan.totalChapters} 章。`);
  if (plan.chapterWords) {
    lines.push(`- 每章正文目标约 ${plan.chapterWords} 字，允许按剧情自然上下浮动 10% 到 15%。`);
    lines.push(`- 细纲按约 ${plan.chapterWords} 字的容量拆为 2 到 4 个场景；正文写作的【篇幅要求】即本章约 ${plan.chapterWords} 字。`);
  }
  return lines.join('\n');
}
function chapterFileIndex(tree, groupDir) {
  const group = tree.find((g) => g.groupDir === groupDir) || { files: [] };
  const files = new Map();
  for (const file of group.files) {
    const n = chapterNumberFromName(file.name);
    if (!n || files.has(n)) continue;
    files.set(n, { name: file.name, aiOff: !!file.aiOff });
  }
  return files;
}
function chapterFileIndexes(bookId) {
  const tree = manuscript.scanTree({ bookId });
  return {
    tree,
    outlines: chapterFileIndex(tree, '细纲'),
    bodies: chapterFileIndex(tree, '正文'),
  };
}
function chapterFileContent(bookId, group, file) {
  if (!file || file.aiOff) return '';
  return manuscript.readFileFrom({ bookId, group, name: file.name }) || '';
}
function readOutlineFile(bookId, file) {
  const content = chapterFileContent(bookId, '细纲', file);
  if (!content.trim()) return null;
  try {
    return { name: file.name, content, value: JSON.parse(content) };
  } catch (error) {
    return { name: file.name, content, value: null };
  }
}
async function yieldBatch() {
  await new Promise((resolve) => setImmediate(resolve));
}
function nextChapterNum(bookId) {
  const group = manuscript.scanTree({ bookId }).find((g) => g.groupDir === '正文') || { files: [] };
  const max = group.files.reduce((n, f) => Math.max(n, chapterNumberFromName(f.name)), 0);
  return max + 1;
}
function parseChapterSummaryMarkdown(content) {
  const sections = new Map();
  const source = String(content || '');
  const headings = [...source.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)];
  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i];
    const title = String(heading[1] || '').trim();
    const n = chapterNumberFromName(title);
    if (!n) continue;
    const start = heading.index + heading[0].length;
    const end = i + 1 < headings.length ? headings[i + 1].index : source.length;
    const body = source.slice(start, end).trim();
    if (body) sections.set(n, { title, content: body });
  }
  return sections;
}

function replaceChapterSummaryRows(bookId, sections) {
  transaction(() => {
    run(`DELETE FROM chapter_summaries WHERE book_id=?`, bookId);
    const t = now();
    for (const [n, section] of sections) {
      run(`INSERT INTO chapter_summaries(book_id, chapter_num, title, content, updated_at) VALUES(?,?,?,?,?)`,
        bookId, n, section.title || `第${n}章`, section.content, t);
    }
  });
  const latest = Math.max(0, ...[...sections.keys()].map(Number));
  settings.setSetting(`chapter_summary_materialized_until__${bookId}`, String(latest));
}

function ensureChapterSummariesImported(bookId) {
  const stamp = sourceFileStamp(bookId, '章节摘要.md');
  if (!stamp) return;
  // While an append is pending, the Markdown tail may be incomplete or newer
  // than its committed marker. SQLite remains authoritative until materialize
  // rolls the append forward or back.
  if (one(`SELECT value FROM settings WHERE key=?`, `${SUMMARY_APPEND_PENDING_PREFIX}${bookId}`)) return;
  const count = Number(one(`SELECT COUNT(*) AS count FROM chapter_summaries WHERE book_id=?`, bookId)?.count || 0);
  const key = `chapter_summary_source_stamp__${bookId}`;
  const saved = one(`SELECT value FROM settings WHERE key=?`, key)?.value || '';
  if (count > 0 && saved === stamp) return;
  const sections = parseChapterSummaryMarkdown(manuscript.readFileFrom({ bookId, group: '设定', name: '章节摘要.md' }) || '');
  if (!sections.size) return;
  replaceChapterSummaryRows(bookId, sections);
  settings.setSetting(key, stamp);
}

function chapterSummarySection(row) {
  return `## ${row.title || `第${row.chapter_num}章`}\n${String(row.content || '').trim()}\n\n`;
}

function materializeChapterSummaries(bookId, { force = false, changedChapter = 0 } = {}) {
  ensureChapterSummariesImported(bookId);
  const stats = one(`SELECT COUNT(*) AS count, MAX(chapter_num) AS latest
    FROM chapter_summaries WHERE book_id=?`, bookId) || {};
  const latest = Number(stats.latest) || 0;
  if (!latest) return { mode: 'empty', chapters: 0, until: 0 };
  const markerKey = `chapter_summary_materialized_until__${bookId}`;
  const pendingKey = `${SUMMARY_APPEND_PENDING_PREFIX}${bookId}`;
  const marker = Number(one(`SELECT value FROM settings WHERE key=?`, markerKey)?.value || 0);
  const changed = Number(changedChapter) || 0;
  const fileStat = manuscript.fileStatFrom({ bookId, group: '设定', name: '章节摘要.md' });
  let fullRewrite = force || !fileStat || !marker || marker > latest || (changed > 0 && changed <= marker);

  // A crash can leave appended bytes on disk before the materialization marker
  // is committed. Roll back to the pre-append offset and append from SQLite
  // again, which makes summary materialization idempotent.
  const pendingRaw = one(`SELECT value FROM settings WHERE key=?`, pendingKey)?.value || '';
  let pending = null;
  let pendingCorrupt = false;
  if (pendingRaw) {
    pending = readJson(pendingRaw, null);
    // 标记存在但读不出来：磁盘上可能已经追加了一半。这时必须整篇重写，
    // 当成「没有 pending」会让同一批章节被追加第二遍，摘要文件里出现两份。
    if (!pending || typeof pending !== 'object') pendingCorrupt = true;
  }
  if (pendingCorrupt) {
    log.warn('summary', `章节摘要的恢复标记已损坏，改按全量重写处理（book=${bookId}）`);
    fullRewrite = true;
    run(`DELETE FROM settings WHERE key=?`, pendingKey);
  }
  let recoveredPending = false;
  if (pending) {
    if (marker >= Number(pending.until || 0)) {
      run(`DELETE FROM settings WHERE key=?`, pendingKey);
    } else if (!fileStat || Number(fileStat.size) < Number(pending.offset || 0)) {
      fullRewrite = true;
      run(`DELETE FROM settings WHERE key=?`, pendingKey);
    } else {
      manuscript.truncateFileTo({ bookId, group: '设定', name: '章节摘要.md', size: Number(pending.offset) });
      // 截断后旧的向量索引仍指向已删内容，先删掉再重建；删失败不阻断，
      // 下面 recoveredPending 分支会重新索引整篇。
      try { knowledge.removeFile({ bookId, group: '设定', name: '章节摘要.md' }); } catch (err) {
        log.warn('summary', '截断章节摘要后清理旧向量索引失败（将按整篇重建覆盖）', err);
      }
      run(`DELETE FROM settings WHERE key=?`, pendingKey);
      recoveredPending = true;
    }
  }

  if (!fullRewrite && marker === latest) {
    return { mode: 'unchanged', chapters: 0, until: latest };
  }
  if (!fullRewrite && marker < latest) {
    const missing = q(`SELECT chapter_num, title, content FROM chapter_summaries
      WHERE book_id=? AND chapter_num>? ORDER BY chapter_num`, bookId, marker);
    if (missing.length) {
      const appendStat = manuscript.fileStatFrom({ bookId, group: '设定', name: '章节摘要.md' });
      settings.setSetting(pendingKey, JSON.stringify({
        offset: Number(appendStat?.size || 0), marker, until: latest, startedAt: now(),
      }));
      manuscript.appendFileTo({
        bookId,
        group: '设定',
        name: '章节摘要.md',
        content: missing.map(chapterSummarySection).join(''),
      });
      if (recoveredPending) {
        try {
          knowledge.indexFile({
            bookId,
            group: '设定',
            name: '章节摘要.md',
            content: manuscript.readFileFrom({ bookId, group: '设定', name: '章节摘要.md' }),
            mtime: Math.floor(manuscript.fileStatFrom({ bookId, group: '设定', name: '章节摘要.md' }).mtimeMs),
          });
        } catch (err) {
          // 索引没建上，这一篇的语义召回会缺章；文件本身已正确落盘，不阻断后续。
          log.warn('summary', '恢复后重建章节摘要向量索引失败（检索会缺这一篇）', err);
        }
      }
      settings.setSetting(markerKey, String(latest));
      run(`DELETE FROM settings WHERE key=?`, pendingKey);
      settings.setSetting(`chapter_summary_source_stamp__${bookId}`, sourceFileStamp(bookId, '章节摘要.md'));
      return { mode: 'append', chapters: missing.length, until: latest };
    }
  }

  run(`DELETE FROM settings WHERE key=?`, pendingKey);
  const rows = q(`SELECT chapter_num, title, content FROM chapter_summaries
    WHERE book_id=? ORDER BY chapter_num`, bookId);
  const content = `# 章节摘要\n\n${rows.map(chapterSummarySection).join('')}`.trimEnd() + '\n';
  manuscript.writeFileTo({ bookId, group: '设定', name: '章节摘要.md', content });
  settings.setSetting(markerKey, String(latest));
  settings.setSetting(`chapter_summary_source_stamp__${bookId}`, sourceFileStamp(bookId, '章节摘要.md'));
  return { mode: 'rewrite', chapters: rows.length, until: latest };
}

function recentChapterSummaries(bookId, targetChapter, limit = SUMMARY_CONTEXT_CHAPTERS) {
  ensureChapterSummariesImported(bookId);
  return q(`SELECT chapter_num, title, content FROM chapter_summaries
    WHERE book_id=? AND chapter_num<? ORDER BY chapter_num DESC LIMIT ?`, bookId, Number(targetChapter || 1), limit)
    .reverse()
    .map((row) => `## ${row.title || `第${row.chapter_num}章`}\n${compactText(row.content, 420)}`)
    .join('\n\n');
}
function bookContextForOutline(bookId, targetChapter, indexes = null, maxChars = OUTLINE_CONTEXT_CHARS) {
  const tree = indexes?.tree || manuscript.scanTree({ bookId });
  const parts = [];
  const settingGroup = tree.find((g) => g.groupDir === '设定');
  if (settingGroup) {
    const budgets = new Map([
      ['剧情大纲.md', 2600], ['人物库.md', 2000], ['世界观.md', 1400],
      ['伏笔台账.md', 2000], ['连载进度.md', 700], ['大事记.md', 700],
    ]);
    const special = new Set(['章节规划.md', '章节摘要.md', '世界规则.md', '正典事件.md', ...budgets.keys()]);
    const ordered = settingGroup.files.filter((file) => !file.aiOff).slice().sort((a, b) => {
      const ai = [...budgets.keys()].indexOf(a.name);
      const bi = [...budgets.keys()].indexOf(b.name);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
    let supplemental = 0;
    for (const f of ordered) {
      if (special.has(f.name)) continue;
      const text = manuscript.readFileFrom({ bookId, group: '设定', name: f.name });
      if (text) {
        parts.push(`# 补充设定：${f.name}\n${compactText(text, 450)}`);
        supplemental++;
      }
      if (supplemental >= 4) break;
    }
    for (const [name, budget] of budgets) {
      const text = manuscript.readFileFrom({ bookId, group: '设定', name });
      if (text) parts.push(`# 核心资料：${name}\n${name === '伏笔台账.md' ? tailText(text, budget) : compactText(text, budget)}`);
    }
  }
  const storyState = longform.storyStateContext(bookId, targetChapter, 3000);
  if (storyState) parts.push(storyState);
  const volumeSummary = longform.volumeSummaryContext(bookId, targetChapter, longform.DEFAULT_VOLUME_CHAPTERS, 2200);
  if (volumeSummary) parts.push(volumeSummary);
  // 世界规则与正典事件是"任何章节都不得违背"的硬约束，细纲与正文两条路径都要带上。
  const worldRules = longform.worldRulesContext(bookId, 1600);
  if (worldRules) parts.push(worldRules);
  const canonEvents = longform.canonEventsContext(bookId, targetChapter, 2200);
  if (canonEvents) parts.push(canonEvents);
  const planEntries = chapterPlanRange(bookId, Number(targetChapter || 1) - 5, Number(targetChapter || 1) + 2);
  const nearbyPlan = [...planEntries.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([n, text]) => `### 第${n}章\n${compactText(text, 450)}`)
    .join('\n\n');
  if (nearbyPlan) parts.push(`# 当前章节规划窗口\n${nearbyPlan}`);
  const summaries = recentChapterSummaries(bookId, targetChapter);
  if (summaries) parts.push(`# 最近章节摘要\n${summaries}`);
  const outlineIndex = indexes?.outlines || chapterFileIndex(tree, '细纲');
  const priorOutlineNumbers = [...outlineIndex.keys()]
    .filter((n) => n < targetChapter && !outlineIndex.get(n).aiOff)
    .sort((a, b) => b - a)
    .slice(0, 1)
    .sort((a, b) => a - b);
  for (const n of priorOutlineNumbers) {
    const file = outlineIndex.get(n);
    const text = chapterFileContent(bookId, '细纲', file);
    if (text) parts.push(`# 前序细纲：${file.name}\n${compactText(text, 700)}`);
  }
  const bodyIndex = indexes?.bodies || chapterFileIndex(tree, '正文');
  const priorBodyNumbers = [...bodyIndex.keys()]
    .filter((n) => n < targetChapter && !bodyIndex.get(n).aiOff)
    .sort((a, b) => b - a)
    .slice(0, 1)
    .sort((a, b) => a - b);
  for (const n of priorBodyNumbers) {
    const file = bodyIndex.get(n);
    const text = chapterFileContent(bookId, '正文', file);
    if (text) parts.push(`# 前文结尾：${file.name}\n${tailText(text, 1200)}`);
  }
  return fitTextBudget(parts.join('\n\n'), maxChars);
}

function bookSkillText(bookId, taskKind = '') {
  const meta = settings.getBookMeta(bookId);
  const cfg = settings.getSettings();
  const ids = [meta.primarySkill, ...(meta.supportSkills || [])].filter(Boolean);
  if (taskKind) {
    const primary = cfg[`book_primary_skill__${bookId}__${taskKind}`];
    if (primary) ids.push(primary);
    // 这个 key 存的是 JSON 数组；历史上也有写成逗号分隔的，两种都认。
    const rawSupport = cfg[`book_support_skills__${bookId}__${taskKind}`];
    const support = readJsonArray(rawSupport, []);
    const list = support.length
      ? support
      : String(rawSupport || '').split(',').map((s) => s.trim()).filter(Boolean);
    ids.push(...list);
  }
  const seen = new Set();
  const parts = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const skill = one(`SELECT * FROM skills WHERE id=?`, id);
    if (!skill || skill.domain === 'doc') continue;
    const tpl = pk.skillFullTemplate(skill) || skill.prompt_template || '';
    if (tpl) parts.push(`【本书技能：${skill.name}】\n${tpl}`);
  }
  return parts.join('\n\n');
}

function generationContext(bookId, book, style, taskKind = '') {
  // 注意：这里的局部变量不能叫 settings，会遮蔽同名模块。
  const s = settings.getSettings();
  const meta = settings.getBookMeta(bookId);
  const platform = s[`book_platform__${bookId}`] || '';
  const audience = s[`book_audience__${bookId}`] || '';
  const genre = s[`book_genre__${bookId}`] || (book ? book.genre : '') || '';
  const parts = [
    book ? `【作品】《${book.title}》${genre ? ` · ${genre}` : ''}` : '',
    book && book.pov ? `【叙事人称】${book.pov}` : '',
    genre ? pk.genreCard(genre, formFor(book)) : '',
    bookPlanPrompt(bookId),
    pk.styleCardText(style),
    pk.platformCard(platform),
    audience ? `【目标读者】${audience}` : '',
    pk.prefCards(s),
    pk.antiAiTone(!!meta.humanize),
    bookSkillText(bookId, taskKind),
  ];
  return parts.filter(Boolean).join('\n\n');
}

function sourceFileStamp(bookId, name) {
  const stat = manuscript.fileStatFrom({ bookId, group: '设定', name });
  return stat ? `${Math.floor(stat.mtimeMs)}:${stat.size}` : '';
}
function parseChapterPlanMarkdown(content) {
  const entries = new Map();
  const re = /^#{2,4}[ \t]*第\s*(\d+)\s*章[^\n]*\n([\s\S]*?)(?=^#{2,4}[ \t]*第\s*\d+\s*章|(?![\s\S]))/gm;
  for (const match of String(content || '').matchAll(re)) {
    const n = Number(match[1]);
    const text = String(match[2] || '').trim();
    if (n && text) entries.set(n, text);
  }
  return entries;
}

function replaceChapterPlanRows(bookId, entries) {
  transaction(() => {
    run(`DELETE FROM chapter_plans WHERE book_id=?`, bookId);
    const t = now();
    for (const [n, text] of entries) {
      run(`INSERT INTO chapter_plans(book_id, chapter_num, content, updated_at) VALUES(?,?,?,?)`,
        bookId, n, String(text || '').trim(), t);
    }
  });
}

function ensureChapterPlansImported(bookId) {
  const stamp = sourceFileStamp(bookId, '章节规划.md');
  if (!stamp) return;
  const count = Number(one(`SELECT COUNT(*) AS count FROM chapter_plans WHERE book_id=?`, bookId)?.count || 0);
  const key = `chapter_plan_source_stamp__${bookId}`;
  const saved = one(`SELECT value FROM settings WHERE key=?`, key)?.value || '';
  if (count > 0 && saved === stamp) return;
  const entries = parseChapterPlanMarkdown(manuscript.readFileFrom({ bookId, group: '设定', name: '章节规划.md' }) || '');
  if (!entries.size) return;
  replaceChapterPlanRows(bookId, entries);
  settings.setSetting(key, stamp);
}

function chapterPlanRange(bookId, fromChapter, toChapter) {
  ensureChapterPlansImported(bookId);
  const rows = q(`SELECT chapter_num, content FROM chapter_plans
    WHERE book_id=? AND chapter_num BETWEEN ? AND ? ORDER BY chapter_num`, bookId,
  Number(fromChapter), Number(toChapter));
  return new Map(rows.map((row) => [Number(row.chapter_num), String(row.content || '')]));
}

function chapterPlanEntries(bookId) {
  ensureChapterPlansImported(bookId);
  const rows = q(`SELECT chapter_num, content FROM chapter_plans WHERE book_id=? ORDER BY chapter_num`, bookId);
  return new Map(rows.map((row) => [Number(row.chapter_num), String(row.content || '')]));
}

function chapterPlanEntryText(bookId, chapterNum) {
  ensureChapterPlansImported(bookId);
  const text = one(`SELECT content FROM chapter_plans WHERE book_id=? AND chapter_num=?`, bookId, Number(chapterNum))?.content;
  return text ? `第${chapterNum}章规划：\n${text}` : '';
}

function upsertChapterPlanEntries(bookId, entries) {
  const t = now();
  transaction(() => {
    for (const [n, text] of entries) {
      run(`INSERT INTO chapter_plans(book_id, chapter_num, content, updated_at) VALUES(?,?,?,?)
        ON CONFLICT(book_id, chapter_num) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at`,
      bookId, Number(n), String(text || '').trim(), t);
    }
  });
}

function materializeChapterPlan(bookId, entries = null) {
  const source = entries || chapterPlanEntries(bookId);
  if (!source.size) return;
  manuscript.writeFileTo({ bookId, group: '设定', name: '章节规划.md', content: serializeChapterPlan(source) });
  settings.setSetting(`chapter_plan_source_stamp__${bookId}`, sourceFileStamp(bookId, '章节规划.md'));
}

function serializeChapterPlan(entries) {
  const sorted = [...entries.entries()].sort((a, b) => a[0] - b[0]);
  let content = '# 章节规划\n\n';
  for (let i = 0; i < sorted.length; i += PLAN_WINDOW_CHAPTERS) {
    const window = sorted.slice(i, i + PLAN_WINDOW_CHAPTERS);
    content += `## 第${window[0][0]}-${window[window.length - 1][0]}章\n\n`;
    for (const [n, text] of window) content += `### 第${n}章\n${String(text || '').trim()}\n\n`;
  }
  return content.trimEnd() + '\n';
}

async function ensureChapterPlan({ bookId, totalChapters, chapterWords, fromChapter = 1, ctx, channel, chn, book, style, model, indexes = null, onUsage = null }) {
  const total = Math.max(1, Number(totalChapters) || 1);
  const windowStart = Math.min(total, Math.max(1, Number(fromChapter) || 1));
  const windowEnd = Math.min(total, windowStart + PLAN_WINDOW_CHAPTERS - 1);
  const existing = chapterPlanRange(bookId, windowStart, windowEnd);
  const missing = [];
  for (let n = windowStart; n <= windowEnd; n++) if (!existing.has(n)) missing.push(n);
  if (!missing.length) return { created: 0, total, windowStart, windowEnd };

  const p = pk.prompts();
  const baseContext = bookContextForOutline(bookId, windowStart, indexes, 16000);
  const priorText = q(`SELECT chapter_num, content FROM chapter_plans
    WHERE book_id=? AND chapter_num<? ORDER BY chapter_num DESC LIMIT 8`, bookId, windowStart)
    .reverse()
    .map((row) => `### 第${row.chapter_num}章\n${compactText(row.content, 900)}`)
    .join('\n\n');
  const chunkStart = missing[0];
  const chunkEnd = missing[missing.length - 1];
  sendEvent(ctx, channel, { type: 'step', index: chunkStart, title: `正在规划第${chunkStart}-${chunkEnd}章`, kind: 'plan' });
    const sys = [
      p.system ? String(p.system).trim() : '',
      generationContext(bookId, book, style, 'plot'),
      String(p.arc_plan || ''),
      String(p.arc_span_volume || ''),
      String(p.arc_force_deliver || ''),
      [
        '【本次规划范围】',
        `这是滚动分卷规划，只规划第${chunkStart}章到第${chunkEnd}章，不能缺章、不能跳号。`,
        '远期章节只保留剧情大纲中的卷级里程碑，不要提前编造后续卷的逐章流水账。',
        '每章 summary 写 2~4 句走向级梗概：本章目标、核心冲突、关系/实力变化、章末钩子。',
        '章节之间必须因果递进，不得原地打转、重复桥段或把高潮提前透支。',
        '只输出 {"arcPlan":{"chapters":[{"n":章号,"title":"标题","summary":"梗概"}]}}，不要解释。',
      ].join('\n'),
    ].filter(Boolean).join('\n\n');
    // 必须用 let：下面重试时会把「上次缺章」提示追加进去。
    // 这里曾经写成 const，于是每次重试都抛 TypeError 并被上层 catch 吞掉——
    // 表现为「规划偶尔失败」，实际是**每次重试都失败**。
    const auditHint = auditFeedback.auditFeedbackPrompt(bookId, { upToChapter: chunkStart - 1, forPlan: true });
    let user = [
      baseContext ? `【本书资料】\n${baseContext}` : '',
      priorText ? `【已规划章节】\n${priorText}` : '',
      auditHint,
      `【容量】全书 ${total} 章，每章约 ${chapterWords || 2400} 字；本次只交付当前规划窗口。`,
      `现在直接规划第${chunkStart}-${chunkEnd}章。`,
    ].filter(Boolean).join('\n\n');
    let parsed = null;
    let raw = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      raw = await llm.chatOnce({
        baseUrl: chn.baseUrl, apiKey: chn.key, model,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
        temperature: 0.55, maxTokens: 8192,
        onMeta: (ev) => { if (ev.usage) onUsage?.(ev.usage); },
      });
      parsed = llm.extractJson(raw);
      const chapters = parsed && parsed.arcPlan && Array.isArray(parsed.arcPlan.chapters)
        ? parsed.arcPlan.chapters : (Array.isArray(parsed && parsed.chapters) ? parsed.chapters : []);
      const nums = new Set(chapters.map((c) => Number(c && c.n)).filter(Boolean));
      if (chapters.length && [...Array(chunkEnd - chunkStart + 1)].every((_, j) => nums.has(chunkStart + j))) break;
      user += '\n\n上一次输出缺章或格式不对。现在必须补齐所有章号，只输出完整 arcPlan JSON。';
      parsed = null;
    }
    const chapters = parsed && parsed.arcPlan && Array.isArray(parsed.arcPlan.chapters)
      ? parsed.arcPlan.chapters : (Array.isArray(parsed && parsed.chapters) ? parsed.chapters : []);
    if (!chapters.length) throw new Error(`第${chunkStart}-${chunkEnd}章规划失败：模型没有返回完整章节规划`);
    const plannedNums = new Set(chapters.map((c) => Number(c && c.n)).filter(Boolean));
    if (![...Array(chunkEnd - chunkStart + 1)].every((_, j) => plannedNums.has(chunkStart + j))) {
      throw new Error(`第${chunkStart}-${chunkEnd}章规划不完整，请重试`);
    }
    let created = 0;
    const planned = new Map();
    for (const c of chapters.slice().sort((a, b) => Number(a.n) - Number(b.n))) {
      const n = Number(c.n);
      if (!n || n < chunkStart || n > chunkEnd) continue;
      planned.set(n, `${String(c.title || '').trim()}\n${String(c.summary || '').trim()}`.trim());
      created++;
    }
    upsertChapterPlanEntries(bookId, planned);
    materializeChapterPlan(bookId);
  sendEvent(ctx, channel, { type: 'step', index: windowEnd, title: `第${windowStart}-${windowEnd}章规划窗口已就绪`, kind: 'plan-done' });
  return { created, total, windowStart, windowEnd };
}

function previousChapterContext(bookId, targetChapter, indexes = null) {
  const previous = Number(targetChapter || 0) - 1;
  if (previous <= 0) return '';
  const parts = [];
  const source = indexes || chapterFileIndexes(bookId);
  const outlineFile = source.outlines.get(previous);
  if (outlineFile) {
    const text = chapterFileContent(bookId, '细纲', outlineFile);
    if (text) parts.push(`【上一章细纲：${outlineFile.name}】\n${compactText(text, 2600)}`);
  }
  const bodyFile = source.bodies.get(previous);
  if (bodyFile) {
    const text = chapterFileContent(bookId, '正文', bodyFile);
    if (text) {
      const normalized = String(text).trim();
      parts.push(`【上一章正文结尾：${bodyFile.name}】\n${normalized.slice(-6500)}`);
    }
  }
  return parts.length ? parts.join('\n\n') : '';
}

async function chapterKnowledgeContext(bookId, query, maxChars = 8000, beforeChapter = 0) {
  try {
    // beforeChapter 是硬过滤：写第 N 章时不得召回第 N 章及以后的片段，否则会把未来的
    // 伏笔回收、人物死亡等结论提前泄漏进当前章。
    // 配置了 embedding 时先做增量补齐与查询向量化（异步）；任何失败都回落到本地引擎。
    const prepared = await knowledge.prepareRetrieval(bookId, query);
    return knowledge.retrievalText({ bookId, query, limit: 8, maxChars, beforeChapter,
      queryVector: prepared ? prepared.queryVector : null }) || '';
  } catch (error) {
    return '';
  }
}
function outlineLooksComplete(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !value.ask &&
    typeof value.title === 'string' && String(value.goal || '').trim() &&
    String(value.hook || '').trim() && Array.isArray(value.scenes) && value.scenes.length >= 2;
}
function normalizeOutline(value, chapterNum) {
  const out = { ...value };
  const title = String(out.title || '').trim();
  if (!new RegExp(`第\\s*${chapterNum}\\s*章`).test(title) && chapterNumberFromName(title) !== chapterNum) {
    out.title = `第${chapterNum}章 ${title.replace(/^第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*章\s*/, '') || '细纲'}`;
  }
  if (out.highlight && !out['看点']) out['看点'] = out.highlight;
  out.scenes = out.scenes.map((scene) => ({
    title: scene.title || '场景',
    location: scene.location || '',
    characters: scene.characters || '',
    event: scene.event || '',
    purpose: scene.purpose || '',
  }));
  out.continuity = longform.normalizeContinuity(out, chapterNum);
  return out;
}
function eventChannel(onEvent) {
  if (onEvent == null) return null;
  if (typeof onEvent === 'string') return onEvent.replace(/^__CHANNEL__:/, '');
  return onEvent.id != null ? String(onEvent.id) : null;
}
function sendEvent(ctx, channel, e) {
  if (channel) ctx.send(JSON.stringify({ ch: channel, e }) + '\n');
}

module.exports = {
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
};

'use strict';

// 章节成稿之后的事：清洗正文、写章节摘要、修记忆、更新伏笔台账与连载进度、写生成日志。
//
// 为什么单独成模块：
// 「把这一章写出来」和「写完之后让下一章接得上」是两件事。前者是调用模型，
// 后者是一串必须幂等、可以中断重试的落库与落盘动作。它们原来混在同一个
// 575 行的批量循环旁边，导致修记忆的 bug 要在生成循环里翻。
//
// 这一块的全部函数都是「给定章节号与正文，更新衍生数据」，没有并发状态。

const { one, run } = require('./db');
const manuscript = require('./manuscript-store');
const longform = require('./longform-memory');
const { chapterNumberFromName } = require('./chapter-names');
const novelPrompt = require('./novel-prompt');
// 摘要与计划读写的实现仍在 novel-context：这里只用不写，避免两份口径。
const {
  ensureChapterSummariesImported, materializeChapterSummaries,
  readOutlineFile, outlineLooksComplete, chapterFileIndexes,
} = require('./novel-context');

const { compactText, tailText, fitTextBudget } = novelPrompt;
const { CHAPTER_SUMMARY_CHARS } = require('./novel-context');

const now = () => Date.now();

function dedupeRepeatedParagraphs(text) {
  const source = String(text || '');
  const parts = source.split(/\n{2,}/);
  const seen = new Set();
  const kept = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.replace(/\s/g, '');
    if (key.length >= 40 && seen.has(key)) continue;
    if (key.length >= 40) seen.add(key);
    kept.push(trimmed);
  }
  return kept.join('\n\n');
}

function appendContinuationText(base, addition) {
  const current = String(base || '').trimEnd();
  const next = String(addition || '').trim();
  if (!next) return current;
  const max = Math.min(1600, current.length, next.length);
  for (let len = max; len >= 40; len--) {
    if (current.endsWith(next.slice(0, len))) return `${current}\n\n${next.slice(len)}`.trim();
  }
  return `${current}\n\n${next}`.trim();
}

function normalizeChapterBody(text, title, chapterNum) {
  let out = String(text || '').trim()
    .replace(/<\|(?:eos|endoftext|im_end|end)\|>/gi, '')
    .replace(/\[(?:DONE|END)\]/gi, '')
    .replace(/^```(?:markdown|md|text)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  if (!out || out.length < 80 || (out.startsWith('{') && out.endsWith('}'))) return '';
  out = dedupeRepeatedParagraphs(out);
  const firstHeading = out.split(/\r?\n/).find((line) => /^#{1,3}\s+/.test(line));
  if (chapterNumberFromName(firstHeading) !== chapterNum) out = `# ${title}\n\n${out}`;
  const lines = out.split(/\r?\n/);
  if (lines.length > 2 && /^#{1,3}\s+/.test(lines[0]) && lines[1].trim() === lines[0].replace(/^#{1,3}\s+/, '').trim()) {
    lines.splice(1, 2);
    out = lines.join('\n');
  }
  return out;
}

function summaryText(value, limit = 360) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function summaryLine(label, value, limit = 360) {
  const text = summaryText(value, limit);
  return text ? `- ${label}：${text}` : '';
}

function composeChapterSummaryContent(bookId, chapterNum, outline, body) {
  const n = Number(chapterNum);
  const continuity = outline.continuity || longform.normalizeContinuity(outline, n);
  const planRow = one(`SELECT content FROM chapter_plans WHERE book_id=? AND chapter_num=?`, bookId, n);
  const planText = planRow ? String(planRow.content || '').trim() : '';
  const plannedSummary = planText.replace(/^[^\n]*\n/, '').trim();
  const scenes = Array.isArray(outline.scenes) ? outline.scenes : [];
  const progress = scenes
    .map((scene) => scene && (scene.event || scene.purpose || scene.title))
    .filter(Boolean)
    .slice(0, 4)
    .join('；');
  const conflict = outline.conflict || outline.coreConflict || outline['核心冲突'] || progress;
  const characterChanges = (Array.isArray(continuity.characters) ? continuity.characters : [])
    .filter((character) => character && character.name && (character.status || character.relations || character.goal))
    .slice(0, 5)
    .map((character) => {
      const details = [
        character.status,
        character.relations ? `关系：${character.relations}` : '',
        character.goal ? `目标：${character.goal}` : '',
      ].filter(Boolean).join('；');
      return `${character.name}${details ? `（${details}）` : ''}`;
    })
    .join('；');
  const facts = (Array.isArray(continuity.facts) ? continuity.facts : []).slice(0, 6);
  const foreshadow = outline.foreshadow || {};
  const threadChanges = [
    ...(Array.isArray(continuity.openThreads) ? continuity.openThreads : []).map((item) => `埋设/保持「${item}」`),
    ...(Array.isArray(foreshadow.planted) ? foreshadow.planted : []).map((item) => `埋设「${item}」`),
    ...(Array.isArray(foreshadow.advanced) ? foreshadow.advanced : []).map((item) => `推进「${item}」`),
    ...(Array.isArray(continuity.resolvedThreads) ? continuity.resolvedThreads : []).map((item) => `回收「${item}」`),
    ...(Array.isArray(foreshadow.resolved) ? foreshadow.resolved : []).map((item) => `回收「${item}」`),
  ].filter((item, index, items) => items.indexOf(item) === index);
  const cleanBody = String(body || '').replace(/^#{1,3}\s+[^\n]+\n*/, '').trim();
  const ending = tailText(cleanBody, 320).replace(/\s+/g, ' ').trim();
  const lines = [
    summaryLine('本章目标', outline.goal, 260),
    summaryLine('规划走向', plannedSummary, 360),
    summaryLine('关键冲突与推进', conflict, 420),
    summaryLine('人物与关系变化', characterChanges, 420),
    summaryLine('关键既定事实', facts.join('；'), 420),
    summaryLine('伏笔变化', threadChanges.join('；'), 380),
    summaryLine('章末钩子', outline.hook, 260),
    summaryLine('章末承接', ending, 360),
    `- 正文字数：${bodyCharCount(body)}`,
  ].filter(Boolean);
  return fitTextBudget(lines.join('\n'), CHAPTER_SUMMARY_CHARS);
}

function upsertChapterSummary(bookId, chapterNum, outline, body) {
  ensureChapterSummariesImported(bookId);
  const n = Number(chapterNum);
  let title = String(outline.title || `第${chapterNum}章`).trim();
  if (chapterNumberFromName(title) !== n) title = `第${n}章 ${title}`;
  const content = composeChapterSummaryContent(bookId, n, outline, body);
  run(`INSERT INTO chapter_summaries(book_id, chapter_num, title, content, updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(book_id, chapter_num) DO UPDATE SET title=excluded.title, content=excluded.content, updated_at=excluded.updated_at`,
  bookId, n, title, content, now());
  longform.recordContinuity(bookId, n, outline);
  longform.refreshVolumeSummary(bookId, n);
  materializeChapterSummaries(bookId, { changedChapter: n });
}

function repairChapterMemory(bookId, chapterNum, outlineFile, body) {
  const outlineRef = typeof outlineFile === 'string' ? { name: outlineFile, aiOff: false } : outlineFile;
  const outline = readOutlineFile(bookId, outlineRef);
  if (!outline || !outlineLooksComplete(outline.value)) return '';
  ensureChapterSummariesImported(bookId);
  const summaryExists = !!one(`SELECT 1 AS present FROM chapter_summaries WHERE book_id=? AND chapter_num=?`,
    bookId, chapterNum);
  const continuityExists = !!one(`SELECT 1 AS present FROM chapter_continuity WHERE book_id=? AND chapter_num=?`,
    bookId, chapterNum);
  if (!summaryExists) {
    upsertChapterSummary(bookId, chapterNum, outline.value, body);
    return 'summary';
  }
  const repaired = [];
  if (!continuityExists) {
    longform.recordContinuity(bookId, chapterNum, outline.value);
    repaired.push('continuity');
  }
  if (chapterNum % longform.DEFAULT_VOLUME_CHAPTERS === 0) {
    const volumeNum = Math.ceil(chapterNum / longform.DEFAULT_VOLUME_CHAPTERS);
    const volumeExists = !!one(`SELECT 1 AS present FROM volume_summaries WHERE book_id=? AND volume_num=?`,
      bookId, volumeNum);
    if (!volumeExists) {
      longform.refreshVolumeSummary(bookId, chapterNum);
      repaired.push('volume');
    }
  }
  return repaired.join('+');
}

// AI 共创路径保存正文后的长期记忆补齐：与批量跳过路径共用 repairChapterMemory。
// 没有细纲的交互章节退化为最小摘要（章末承接 + 标题），保证章节摘要、知识召回
// 和跨书审计的人物/伏笔统计不至于断档。
function repairAfterBodySave({ bookId, group, name } = {}) {
  if (!bookId || (group !== '正文' && group !== 'chapters')) return null;
  const n = chapterNumberFromName(name);
  if (!n) return null;
  const indexes = chapterFileIndexes(bookId);
  const body = manuscript.readFileFrom({ bookId, group: '正文', name }) || '';
  const repaired = repairChapterMemory(bookId, n, indexes.outlines.get(n) || null, body);
  if (repaired) return { repaired };
  const hasSummary = !!one(`SELECT 1 AS present FROM chapter_summaries WHERE book_id=? AND chapter_num=?`, bookId, n);
  if (hasSummary) return null;
  const title = String(name || '').replace(/\.md$/i, '');
  upsertChapterSummary(bookId, n, { title, goal: '', scenes: [], hook: '' }, body);
  return { repaired: 'summary-minimal' };
}

function upsertForeshadowLedger(bookId) {
  const content = longform.foreshadowLedgerMarkdown(bookId);
  manuscript.writeFileTo({ bookId, group: '设定', name: '伏笔台账.md', content });
}

function upsertWritingCheckpoint(bookId, chapterNum, fileName, body) {
  const ending = tailText(String(body || '').replace(/^#{1,3}\s+[^\n]+\n*/, '').trim(), 700);
  const content = [
    '# 连载进度',
    '',
    `- 最后完成章节：第${chapterNum}章`,
    `- 最后正文文件：${fileName}`,
    `- 本章正文字数：${bodyCharCount(body)}`,
    `- 更新时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    '',
    '## 下一章承接点',
    '',
    ending || '无',
    '',
  ].join('\n');
  manuscript.writeFileTo({ bookId, group: '设定', name: '连载进度.md', content });
}

function bodyCharCount(content) {
  return String(content || '')
    .replace(/^#{1,3}\s+[^\n]+\n*/i, '')
    .replace(/\s/g, '')
    .length;
}

function bodyLooksComplete(content, targetWords) {
  const text = String(content || '').replace(/<\|(?:eos|endoftext|im_end|end)\|>/gi, '').trim();
  if (!text || /<\|(?:eos|endoftext|im_end|end)\|>/i.test(String(content || ''))) return false;
  if (bodyCharCount(text) < Math.max(320, Math.floor(Number(targetWords || 2400) * 0.85))) return false;
  return /[。！？.!?…」』）》】\)\]"'”’]$/.test(text.slice(-1));
}

function existingBodyLooksUsable(content) {
  const text = String(content || '').replace(/<\|(?:eos|endoftext|im_end|end)\|>/gi, '').trim();
  return Boolean(text);
}

function shouldSkipExistingBody(file, content, overwriteExisting = false) {
  return Boolean(file && file.aiOff) || (!overwriteExisting && existingBodyLooksUsable(content));
}

// 无人值守跑完之后，人需要一份能直接读的交代：哪几章没写出来、为什么、花了多少。
// 追加到 设定/生成日志.md，不覆盖历史。
function appendRunLog({ bookId, runId, from, to, created, skipped, repaired, quarantined, usage, stopReason, status, kind = '正文' }) {
  try {
    const stamp = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    const when = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ` +
      `${pad(stamp.getHours())}:${pad(stamp.getMinutes())}`;
    const statusText = {
      completed: '完成', quarantined: '有章节被隔离', paused_budget: '预算暂停', interrupted: '进程中断', failed: '中断', cancelled: '已取消',
    }[status] || String(status || '');
    const lines = [`## ${when} 第${from}-${to}章（${statusText}）`, ''];
    if (kind !== '正文') lines.push(`- 阶段：${kind}`);
    lines.push(`- 新建 ${created.length} 章，跳过 ${skipped.length} 章，补齐记忆 ${repaired.length} 处`);
    if (quarantined.length) {
      lines.push(`- 隔离 ${quarantined.length} 章：`);
      for (const item of quarantined.slice(0, 20)) {
        const phase = item.phase === 'outline' ? '细纲' : '正文';
        lines.push(`  - 第${item.n}章（${phase}）：${String(item.message || '').slice(0, 160)}`);
      }
      if (quarantined.length > 20) lines.push(`  - 其余 ${quarantined.length - 20} 章省略`);
    }
    if (usage && usage.totalTokens) {
      lines.push(`- 消耗：提示 ${usage.promptTokens} / 生成 ${usage.completionTokens} tokens`);
    }
    if (stopReason) lines.push(`- 停机原因：${stopReason}`);
    lines.push(`- 任务：${runId || '无状态'}`);
    lines.push('');
    manuscript.appendFileTo({ bookId, group: '设定', name: '生成日志.md', content: lines.join('\n') + '\n' });
  } catch (error) {
    // 日志写失败不能影响生成结果。
  }
}

module.exports = {
  dedupeRepeatedParagraphs, appendContinuationText, normalizeChapterBody,
  summaryText, summaryLine, composeChapterSummaryContent, upsertChapterSummary,
  repairChapterMemory, repairAfterBodySave, upsertForeshadowLedger,
  upsertWritingCheckpoint, bodyCharCount, bodyLooksComplete,
  existingBodyLooksUsable, shouldSkipExistingBody, appendRunLog,
};

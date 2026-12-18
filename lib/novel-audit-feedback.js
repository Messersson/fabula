'use strict';

// 小说一致性审计回流闭环：
// 以往每 10 章 / 每卷的审计只写进 设定/一致性报告.md，后续规划和章节根本不读它。
// 这里把最近一次未解决的审计告警与超期悬空伏笔抽成精简提示段，直接注入下一轮滚动规划与后续章节。
const { q } = require('./db');
const { readJsonArray, readJsonObject } = require('./json-safe');

const OVERDUE_THREAD_GAP = 15;

function latestAuditIssues(bookId, { upToChapter = 0, limit = 6 } = {}) {
  if (!bookId) return [];
  const cap = Number(upToChapter) || 0;
  const rows = cap > 0
    ? q(`SELECT scope, from_chapter, to_chapter, issues_json FROM consistency_audits
         WHERE book_id=? AND to_chapter<=? ORDER BY created_at DESC LIMIT 4`, String(bookId), cap)
    : q(`SELECT scope, from_chapter, to_chapter, issues_json FROM consistency_audits
         WHERE book_id=? ORDER BY created_at DESC LIMIT 4`, String(bookId));
  const picked = [];
  const seen = new Set();
  for (const row of rows) {
    const issues = readJsonArray(row.issues_json, []);
    for (const item of issues) {
      const msg = String((item && item.message) || '').trim();
      if (!msg || seen.has(msg)) continue;
      seen.add(msg);
      picked.push({
        scope: row.scope,
        code: String((item && item.code) || 'audit'),
        severity: String((item && item.severity) || 'warn'),
        message: msg,
        toChapter: Number(row.to_chapter) || 0,
      });
      if (picked.length >= limit) return picked;
    }
  }
  return picked;
}

function overdueThreads(bookId, currentChapter, { minGap = OVERDUE_THREAD_GAP, limit = 4 } = {}) {
  if (!bookId) return [];
  const cur = Number(currentChapter) || 0;
  if (cur <= minGap) return [];
  const rows = q(`SELECT state_key, value, chapter_num FROM story_states
    WHERE book_id=? AND kind='thread' ORDER BY chapter_num ASC`, String(bookId));
  const out = [];
  for (const row of rows) {
    const val = readJsonObject(row.value, {});
    if (String(val.status || 'open') === 'resolved') continue;
    const planted = Number(row.chapter_num) || 0;
    const gap = cur - planted;
    if (gap < minGap) continue;
    out.push({
      key: String(row.state_key || ''),
      text: String(val.text || row.state_key || '').trim(),
      chapter: planted,
      gap,
    });
    if (out.length >= limit) break;
  }
  return out;
}

function auditFeedbackPrompt(bookId, { upToChapter = 0, forPlan = false } = {}) {
  if (!bookId) return '';
  const issues = latestAuditIssues(bookId, { upToChapter, limit: forPlan ? 6 : 4 });
  const threads = overdueThreads(bookId, upToChapter > 0 ? upToChapter + 1 : 0, { limit: forPlan ? 4 : 3 });
  if (!issues.length && !threads.length) return '';

  const lines = [
    forPlan
      ? '【前文一致性审计回流（本轮规划须优先纠偏）】'
      : '【前文一致性审计提醒（本章尽量自然纠偏，不要生硬说教）】',
  ];
  for (const item of issues) {
    lines.push(`- [${item.code}] ${item.message}`);
  }
  if (threads.length) {
    lines.push('- 悬空较久的伏笔（优先安排推进或回收）：'
      + threads.map((t) => `「${t.text.slice(0, 36)}」(第${t.chapter}章埋设，已隔${t.gap}章)`).join('；'));
  }
  return lines.join('\n');
}

module.exports = { latestAuditIssues, overdueThreads, auditFeedbackPrompt, OVERDUE_THREAD_GAP };

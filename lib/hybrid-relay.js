'use strict';

// 共创 ↔ 全托管混合接力（Hybrid Relay）：
// 1) 定调样稿（Style Anchor）：把人工共创精修好的前几章/节标为样稿，全托管后续生成自动抽取其节奏与笔触作为范本；
// 2) 人工交棒点（Handoff）：标出需要作者亲自共创精修的关键章/节，全托管跑到该章/节前自动暂停在 paused_checkpoint；
// 3) 检查点试跑（Checkpoint）：持久化每本书/项目的试跑章数（checkpointAfter）。
const { one, run } = require('./db');
const { readJsonObject } = require('./json-safe');
const manuscript = require('./manuscript-store');
const { chapterNumberFromName } = require('./chapter-names');

function parseNumList(input) {
  const arr = Array.isArray(input)
    ? input
    : String(input || '').split(/[,，、\s]+/);
  return [...new Set(arr.map((x) => Number.parseInt(String(x).trim(), 10)).filter((n) => Number.isFinite(n) && n > 0))]
    .sort((a, b) => a - b)
    .slice(0, 20);
}

function getRelayConfig(workId) {
  if (!workId) return { checkpointAfter: 0, styleAnchorChapters: [], handoffChapters: [] };
  const row = one(`SELECT value FROM settings WHERE key=?`, `relay_config__${String(workId)}`);
  const cfg = readJsonObject(row && row.value, {});
  return {
    checkpointAfter: Math.max(0, Number.parseInt(String(cfg.checkpointAfter || 0), 10) || 0),
    styleAnchorChapters: parseNumList(cfg.styleAnchorChapters),
    handoffChapters: parseNumList(cfg.handoffChapters),
  };
}

function saveRelayConfig(workId, next = {}) {
  if (!workId) throw new Error('缺少 workId');
  const prev = getRelayConfig(workId);
  const saved = {
    checkpointAfter: next.checkpointAfter != null
      ? Math.max(0, Number.parseInt(String(next.checkpointAfter || 0), 10) || 0)
      : prev.checkpointAfter,
    styleAnchorChapters: next.styleAnchorChapters != null
      ? parseNumList(next.styleAnchorChapters)
      : prev.styleAnchorChapters,
    handoffChapters: next.handoffChapters != null
      ? parseNumList(next.handoffChapters)
      : prev.handoffChapters,
  };
  run(`INSERT INTO settings(key, value) VALUES(?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    `relay_config__${String(workId)}`, JSON.stringify(saved));
  return saved;
}

function excerptStyleSample(text, maxChars = 750) {
  const clean = String(text || '').replace(/^#{1,3}\s+[^\n]+\n*/m, '').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const head = clean.slice(0, Math.floor(maxChars * 0.6));
  const tail = clean.slice(-Math.floor(maxChars * 0.35));
  return `${head}\n…\n${tail}`;
}

function buildNovelStyleAnchorPrompt(bookId, currentChapter) {
  const cfg = getRelayConfig(bookId);
  const targets = cfg.styleAnchorChapters.filter((n) => n < currentChapter).slice(0, 2);
  if (!targets.length) return '';
  const tree = manuscript.scanTree({ bookId });
  const bodyGroup = tree.find((g) => g.groupDir === '正文') || { files: [] };
  const samples = [];
  for (const n of targets) {
    const file = bodyGroup.files.find((f) => chapterNumberFromName(f.name) === n);
    if (!file) continue;
    const raw = manuscript.readFileFrom({ bookId, group: '正文', name: file.name });
    const excerpt = excerptStyleSample(raw, 750);
    if (excerpt) samples.push(`--- 第${n}章定调样稿节选 ---\n${excerpt}`);
  }
  if (!samples.length) return '';
  return `【本书共创定调样稿（请严格对齐以下章节的叙事节奏、对白密度与句式质感）】\n${samples.join('\n\n')}`;
}

function buildDocStyleAnchorPrompt(project, currentIdx) {
  if (!project || !project.id) return '';
  const cfg = getRelayConfig(project.id);
  const targets = cfg.styleAnchorChapters.filter((n) => n < currentIdx).slice(0, 2);
  if (!targets.length) return '';
  const samples = [];
  for (const idx of targets) {
    const sec = (project.sections || [])[idx - 1];
    if (!sec || !sec.content) continue;
    const excerpt = excerptStyleSample(sec.content, 700);
    if (excerpt) samples.push(`--- 第${idx}节「${sec.title}」定调样稿 ---\n${excerpt}`);
  }
  if (!samples.length) return '';
  return `【本文定调样稿参考（保持一致的论证口吻与行文密度）】\n${samples.join('\n\n')}`;
}

module.exports = {
  parseNumList,
  getRelayConfig,
  saveRelayConfig,
  buildNovelStyleAnchorPrompt,
  buildDocStyleAnchorPrompt,
};

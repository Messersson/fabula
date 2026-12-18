'use strict';

// 自包含 HTML / 打印友好版导出：内嵌 SVG 图表、MathML 公式、三线表与参考文献，
// 浏览器打开即可直接 Ctrl+P 导出高质量 PDF 或离线分享。
const statusPage = require('./status-page');
const docEngine = require('./doc-engine');
const mdMini = require('./md-mini');
const figure = require('./doc-figure');
const docMath = require('./doc-math');
const docTable = require('./doc-table');

const { escapeHtml } = statusPage;

function renderPrintHtml(projectId) {
  const project = docEngine.getProject(projectId);
  if (!project) return null;
  const assembled = docEngine.assembleMarkdown(projectId);
  const allFigures = (project.sections || []).flatMap((s) => Array.isArray(s.figures) ? s.figures : []);
  const allTables = (project.sections || []).flatMap((s) => Array.isArray(s.tables) ? s.tables : []);

  const bodyHtml = (project.sections || []).map((s) => {
    const level = Math.min(3, Math.max(1, Number(s.level) || 1));
    const tag = `h${Math.min(4, level + 1)}`;
    const content = String(s.content || '').trim();
    let html = '<p class="empty-sec">（本节尚未撰写）</p>';
    if (content) {
      const protectedMath = docMath.protectMath(content);
      const rendered = mdMini.render(protectedMath.text)
        .replace(/<p>【图\s*(\d+)\s*[：:][^】]*】<\/p>/g, (match, no) => {
          const fig = allFigures.find((f) => Number(f.no) === Number(no));
          return fig ? figure.figureSvg(fig) : match;
        })
        .replace(/<p>【表\s*(\d+)\s*[：:][^】]*】<\/p>/g, (match, no) => {
          const tbl = allTables.find((t) => Number(t.no) === Number(no));
          return tbl ? docTable.renderTableHtml(tbl) : match;
        });
      html = docMath.restoreMathHtml(rendered, protectedMath.items);
    }
    return `<section class="sec"><${tag}>${escapeHtml(s.title)}</${tag}>${html}</section>`;
  }).join('\n');

  const meta = project.meta || {};
  const metaLines = [
    meta.authors ? `作者：${meta.authors}` : '',
    meta.affiliation ? `单位：${meta.affiliation}` : '',
    meta.keywords ? `关键词：${meta.keywords}` : '',
    meta.fund ? `基金项目：${meta.fund}` : '',
  ].filter(Boolean).map((line) => `<div class="meta-line">${escapeHtml(line)}</div>`).join('');

  return {
    filename: `${String(project.title || 'document').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim() || 'document'}.html`,
    html: `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(project.title)}</title>
<style>
  @page { size: A4; margin: 22mm 20mm; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 20px 64px; background: #f3f4f6; color: #111827;
    font: 15px/1.85 "Songti SC", "SimSun", Georgia, serif; }
  .sheet { max-width: 820px; margin: 0 auto; background: #fff; padding: 48px 56px;
    box-shadow: 0 2px 12px rgba(0,0,0,.08); border-radius: 6px; }
  .toolbar { max-width: 820px; margin: 0 auto 14px; display: flex; justify-content: space-between; align-items: center;
    font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; font-size: 13px; }
  .btn { padding: 6px 14px; border-radius: 8px; border: 1px solid #d1d5db; background: #fff; color: #111; text-decoration: none; cursor: pointer; }
  .btn--primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  h1.doc-title { font-size: 24px; text-align: center; margin: 0 0 12px; font-family: "SimHei", "Microsoft YaHei", sans-serif; }
  .meta-box { text-align: center; color: #4b5563; font-size: 13px; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid #e5e7eb; }
  .sec { margin-top: 22px; }
  h2, h3, h4 { font-family: "SimHei", "Microsoft YaHei", sans-serif; margin: 18px 0 8px; page-break-after: avoid; }
  p { margin: 8px 0; text-indent: 2em; text-align: justify; }
  table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 13px; page-break-inside: avoid; }
  th, td { padding: 6px 8px; text-align: left; }
  thead tr { border-top: 1.5px solid #111; border-bottom: 1px solid #111; }
  tbody tr:last-child { border-bottom: 1.5px solid #111; }
  svg { max-width: 100%; height: auto; display: block; margin: 14px auto; page-break-inside: avoid; }
  .empty-sec { color: #9ca3af; font-style: italic; }
  @media print {
    body { background: #fff; padding: 0; }
    .sheet { box-shadow: none; padding: 0; max-width: none; }
    .toolbar { display: none; }
  }
</style></head><body>
<div class="toolbar">
  <a class="btn" href="/docs?id=${encodeURIComponent(project.id)}">← 返回文档工作台</a>
  <div style="display:flex;gap:8px">
    <button class="btn btn--primary" onclick="window.print()">🖨 打印 / 另存为 PDF</button>
    <a class="btn" href="/docs/project/${encodeURIComponent(project.id)}/docx">⬇ 导出 Word (.docx)</a>
  </div>
</div>
<article class="sheet">
  <h1 class="doc-title">${escapeHtml(project.title)}</h1>
  ${metaLines || project.brief ? `<div class="meta-box">${metaLines || escapeHtml(project.brief)}</div>` : ''}
  ${bodyHtml}
</article>
</body></html>`,
    markdownLength: assembled ? assembled.markdown.length : 0,
  };
}

module.exports = { renderPrintHtml };

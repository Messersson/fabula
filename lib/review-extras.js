'use strict';

// 评审页面增强组件：多轮收敛 SVG 趋势图 + 评审 Skill 版本历史回滚卡片。
const review = require('./review-engine');

function renderTrendChartSvg(rounds, escapeHtml) {
  const done = (Array.isArray(rounds) ? rounds : [])
    .filter((r) => r && r.status === 'done' && r.score != null)
    .slice()
    .sort((a, b) => Number(a.roundNo) - Number(b.roundNo));
  if (done.length < 2) return '';

  const W = 440;
  const H = 136;
  const padL = 32;
  const padR = 16;
  const padT = 18;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xAt = (i) => (done.length === 1 ? padL + plotW / 2 : padL + (i / (done.length - 1)) * plotW);
  const yScore = (s) => padT + plotH - (Math.max(0, Math.min(100, Number(s) || 0)) / 100) * plotH;

  const pts = done.map((r, i) => `${xAt(i).toFixed(1)},${yScore(r.score).toFixed(1)}`).join(' ');
  const dots = done.map((r, i) => {
    const cx = xAt(i).toFixed(1);
    const cy = yScore(r.score).toFixed(1);
    const issues = r.report && r.report.issueCount != null ? Number(r.report.issueCount) : null;
    return `<circle cx="${cx}" cy="${cy}" r="3.5" fill="#1d4ed8"/>`
      + `<text x="${cx}" y="${Math.max(12, Number(cy) - 7)}" text-anchor="middle" font-size="10.5" fill="#1c1f23">${Number(r.score)}${issues != null ? ` (${issues}问)` : ''}</text>`
      + `<text x="${cx}" y="${H - 6}" text-anchor="middle" font-size="10" fill="#6b7280">第${Number(r.roundNo)}轮</text>`;
  }).join('');

  return `<div class="card" style="padding:12px 16px">
 <div class="meta" style="margin-bottom:4px">多轮评审收敛趋势（均分与问题数）</div>
 <svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:${W}px;height:auto;display:block">
  <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#e5e7eb"/>
  <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#e5e7eb"/>
  <text x="${padL - 4}" y="${padT + 4}" text-anchor="end" font-size="9.5" fill="#9ca3af">100</text>
  <text x="${padL - 4}" y="${padT + plotH}" text-anchor="end" font-size="9.5" fill="#9ca3af">0</text>
  <polyline fill="none" stroke="#1d4ed8" stroke-width="2" points="${pts}"/>
  ${dots}
 </svg>
</div>`;
}

function renderSkillVersionsBox(skill, csrf, workbench, escapeHtml) {
  const versions = typeof review.listSkillVersions === 'function'
    ? review.listSkillVersions(skill.id)
    : [];
  if (!versions.length) return '';
  const rows = versions.map((v) => `<li style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin:4px 0">
 <span class="meta">${escapeHtml(new Date(v.createdAt).toLocaleString('zh-CN'))} · ${escapeHtml(v.name)}（${v.body.length}字）</span>
 <form method="post" action="/review/skill/rollback" class="inline" onsubmit="return confirm('回滚到此历史版本？当前内容会先存为新版本。')">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="workbench" value="${escapeHtml(workbench)}">
  <input type="hidden" name="skillId" value="${escapeHtml(skill.id)}">
  <input type="hidden" name="versionId" value="${Number(v.id)}">
  <button class="btn btn--sm" type="submit">↩ 回滚</button>
 </form>
</li>`).join('');
  return `<details style="margin-top:6px"><summary class="meta" style="cursor:pointer">版本历史（${versions.length}）</summary><ul class="list" style="margin-top:4px">${rows}</ul></details>`;
}

module.exports = { renderTrendChartSvg, renderSkillVersionsBox };

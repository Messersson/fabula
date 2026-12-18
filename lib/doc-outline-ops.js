'use strict';

// 文档小节 CRUD、素材在线编辑、版本查询与两阶段全篇骨架规划。
// 独立于 doc-engine.js，防止核心引擎继续膨胀；只依赖 db 与 doc-engine。
const { q, one, run, transaction } = require('./db');
const docEngine = require('./doc-engine');

const SHIFT_OFFSET = 10000;
const SWAP_TEMP = -999999;

function requireProject(projectId) {
  const proj = docEngine.getProject(projectId);
  if (!proj) throw new Error('文档项目不存在');
  return proj;
}

function assertNotTemplateLocked(project) {
  if (project.templateId) {
    throw new Error('当前文档已绑定模板，目录结构受模板锁定；请先点击「解除模板绑定」再增删或调整小节顺序');
  }
}

function addSection({ projectId, title, brief = '', level = 1, minChars = 0, afterIdx = 0 }) {
  const proj = requireProject(projectId);
  assertNotTemplateLocked(proj);
  const cleanTitle = String(title || '').trim().slice(0, 120);
  if (!cleanTitle) throw new Error('小节标题不能为空');
  const lvl = Math.min(3, Math.max(1, Number(level) || 1));
  const total = proj.sections.length;
  const insertIdx = afterIdx > 0 && afterIdx <= total ? afterIdx + 1 : total + 1;
  const base = Math.max(120, Math.min(10000, Number(minChars) || 600));
  const stamp = Date.now();

  transaction(() => {
    if (insertIdx <= total) {
      // 两阶段平移，避免 PRIMARY KEY (project_id, idx) 冲突
      run(`UPDATE doc_sections SET idx = idx + ? WHERE project_id=? AND idx >= ?`,
        SHIFT_OFFSET, proj.id, insertIdx);
      run(`UPDATE doc_sections SET idx = idx - ? WHERE project_id=? AND idx >= ?`,
        SHIFT_OFFSET - 1, proj.id, insertIdx + SHIFT_OFFSET);
      run(`UPDATE doc_section_versions SET idx = idx + 1 WHERE project_id=? AND idx >= ?`,
        proj.id, insertIdx);
    }
    run(`INSERT INTO doc_sections(project_id, idx, title, brief, content, status, source, updated_at, min_chars, base_chars, level)
         VALUES(?,?,?,?,?,'planned','manual',?,?,?,?)`,
      proj.id, insertIdx, cleanTitle, String(brief || '').trim().slice(0, 800), '', stamp, base, base, lvl);
    run(`UPDATE doc_projects SET updated_at=? WHERE id=?`, stamp, proj.id);
  });

  return { ok: true, idx: insertIdx, title: cleanTitle };
}

function updateSectionMeta({ projectId, idx, title, brief, level, minChars }) {
  const proj = requireProject(projectId);
  const targetIdx = Number(idx) || 0;
  const current = proj.sections.find((s) => s.idx === targetIdx);
  if (!current) throw new Error('小节不存在');
  const nextTitle = title != null ? String(title).trim().slice(0, 120) : current.title;
  if (!nextTitle) throw new Error('小节标题不能为空');
  const nextBrief = brief != null ? String(brief).trim().slice(0, 800) : current.brief;
  const nextLevel = !proj.templateId && level != null
    ? Math.min(3, Math.max(1, Number(level) || 1))
    : (Number(current.level) || 1);
  const nextMin = !proj.templateId && minChars != null && Number(minChars) > 0
    ? Math.max(120, Math.min(10000, Number(minChars)))
    : (Number(current.minChars) || 600);
  const stamp = Date.now();

  run(`UPDATE doc_sections SET title=?, brief=?, level=?, min_chars=?, base_chars=?, updated_at=?
       WHERE project_id=? AND idx=?`,
    nextTitle, nextBrief, nextLevel, nextMin, nextMin, stamp, proj.id, targetIdx);
  run(`UPDATE doc_projects SET updated_at=? WHERE id=?`, stamp, proj.id);
  return { ok: true, idx: targetIdx, title: nextTitle };
}

function moveSection({ projectId, idx, direction }) {
  const proj = requireProject(projectId);
  assertNotTemplateLocked(proj);
  const cur = Number(idx) || 0;
  const delta = direction === 'up' ? -1 : (direction === 'down' ? 1 : 0);
  if (!delta) throw new Error('无效的移动方向');
  const target = cur + delta;
  if (cur < 1 || cur > proj.sections.length || target < 1 || target > proj.sections.length) {
    return { ok: true, idx: cur, moved: false };
  }
  const stamp = Date.now();
  transaction(() => {
    run(`UPDATE doc_sections SET idx=? WHERE project_id=? AND idx=?`, SWAP_TEMP, proj.id, cur);
    run(`UPDATE doc_sections SET idx=? WHERE project_id=? AND idx=?`, cur, proj.id, target);
    run(`UPDATE doc_sections SET idx=? WHERE project_id=? AND idx=?`, target, proj.id, SWAP_TEMP);

    run(`UPDATE doc_section_versions SET idx=? WHERE project_id=? AND idx=?`, SWAP_TEMP, proj.id, cur);
    run(`UPDATE doc_section_versions SET idx=? WHERE project_id=? AND idx=?`, cur, proj.id, target);
    run(`UPDATE doc_section_versions SET idx=? WHERE project_id=? AND idx=?`, target, proj.id, SWAP_TEMP);

    run(`UPDATE doc_projects SET updated_at=? WHERE id=?`, stamp, proj.id);
  });
  return { ok: true, idx: target, moved: true };
}

function removeSection({ projectId, idx }) {
  const proj = requireProject(projectId);
  assertNotTemplateLocked(proj);
  if (proj.sections.length <= 1) throw new Error('至少保留一个小节，不能删除最后一节');
  const target = Number(idx) || 0;
  if (target < 1 || target > proj.sections.length) throw new Error('小节不存在');
  const stamp = Date.now();

  transaction(() => {
    run(`DELETE FROM doc_sections WHERE project_id=? AND idx=?`, proj.id, target);
    run(`DELETE FROM doc_section_versions WHERE project_id=? AND idx=?`, proj.id, target);
    if (target < proj.sections.length) {
      run(`UPDATE doc_sections SET idx = idx + ? WHERE project_id=? AND idx > ?`,
        SHIFT_OFFSET, proj.id, target);
      run(`UPDATE doc_sections SET idx = idx - ? WHERE project_id=? AND idx > ?`,
        SHIFT_OFFSET + 1, proj.id, target + SHIFT_OFFSET);
      run(`UPDATE doc_section_versions SET idx = idx - 1 WHERE project_id=? AND idx > ?`,
        proj.id, target);
    }
    run(`UPDATE doc_projects SET updated_at=? WHERE id=?`, stamp, proj.id);
  });
  return { ok: true, nextIdx: Math.min(target, proj.sections.length - 1) };
}

// 在线编辑已有素材：保留稳定的 seq（[M编号]），同时清掉旧的 doc_corpus 语料块以便下次自动增量重索引
function updateMaterial({ projectId, id, title, kind, content, authors, year, source }) {
  const proj = requireProject(projectId);
  const existing = one(`SELECT * FROM doc_materials WHERE id=? AND project_id=?`, String(id || ''), proj.id);
  if (!existing) throw new Error('素材不存在');
  const nextTitle = String(title != null ? title : existing.title).trim().slice(0, 120);
  const nextContent = String(content != null ? content : existing.content).trim().slice(0, 60000);
  if (!nextTitle) throw new Error('素材标题不能为空');
  if (!nextContent) throw new Error('素材内容不能为空');
  const nextKind = String(kind != null ? kind : existing.kind).trim() || 'note';
  const stamp = Date.now();

  transaction(() => {
    run(`UPDATE doc_materials SET title=?, kind=?, content=?, authors=?, year=?, source=?, updated_at=?
         WHERE id=? AND project_id=?`,
      nextTitle, nextKind, nextContent,
      String(authors != null ? authors : existing.authors || '').trim().slice(0, 200),
      String(year != null ? year : existing.year || '').trim().slice(0, 20),
      String(source != null ? source : existing.source || '').trim().slice(0, 200),
      stamp, existing.id, proj.id);
    run(`DELETE FROM doc_corpus WHERE project_id=? AND material_id=?`, proj.id, existing.id);
    run(`UPDATE doc_projects SET updated_at=? WHERE id=?`, stamp, proj.id);
  });
  return { ok: true, id: existing.id, seq: Number(existing.seq || 0), title: nextTitle };
}

function getSectionVersion({ projectId, idx, versionId }) {
  const row = one(`SELECT id, project_id, idx, content, source, created_at FROM doc_section_versions
    WHERE id=? AND project_id=? AND idx=?`, Number(versionId) || 0, String(projectId || ''), Number(idx) || 0);
  if (!row) return null;
  return {
    id: Number(row.id),
    projectId: row.project_id,
    idx: Number(row.idx),
    content: String(row.content || ''),
    source: String(row.source || ''),
    createdAt: Number(row.created_at || 0),
  };
}

// 两阶段全托管第一步：一次性为全篇尚未规划的小节生成骨架方案（plan_json），不写正文。
// 作者审阅并微调骨架后再点「整篇生成」，避免整篇跑偏返工。
async function planAllSections({ projectId, force = false } = {}) {
  const proj = requireProject(projectId);
  const planned = [];
  const skipped = [];
  const failed = [];
  for (const section of proj.sections) {
    const hasPlan = !!(section.plan && Array.isArray(section.plan.paragraphs) && section.plan.paragraphs.length);
    if (!force && (hasPlan || (section.content && section.status === 'done'))) {
      skipped.push(section.idx);
      continue;
    }
    try {
      await docEngine.regeneratePlan(proj.id, section.idx);
      planned.push(section.idx);
    } catch (error) {
      failed.push({ idx: section.idx, title: section.title, error: String(error && error.message || error).slice(0, 120) });
    }
  }
  return { ok: failed.length === 0, planned, skipped, failed, total: proj.sections.length };
}

function updateSectionFigure({ projectId, idx, no, type, title, unit, categoriesText, seriesText }) {
  const proj = requireProject(projectId);
  const targetIdx = Number(idx) || 0;
  const section = proj.sections.find((s) => s.idx === targetIdx);
  if (!section) throw new Error('小节不存在');
  const figures = Array.isArray(section.figures) ? section.figures.map((f) => ({ ...f })) : [];
  const fig = figures.find((f) => Number(f.no) === Number(no));
  if (!fig) throw new Error('图表不存在');

  const allowedType = ['bar', 'line', 'pie'].includes(String(type)) ? String(type) : fig.type;
  const cleanTitle = String(title || '').trim().slice(0, 80) || fig.title;
  const categories = String(categoriesText || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
  const series = String(seriesText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const colon = line.search(/[:：]/);
    const name = colon >= 0 ? line.slice(0, colon).trim() : '数值';
    const vals = (colon >= 0 ? line.slice(colon + 1) : line)
      .split(/[,，\s]+/).map((v) => v.trim()).filter(Boolean).map(Number).filter((n) => Number.isFinite(n));
    return { name: name || '系列', values: vals };
  }).filter((s) => s.values.length > 0).slice(0, 5);

  if (!categories.length || !series.length) throw new Error('图表类目和系列数据不能为空');
  fig.type = allowedType;
  fig.title = cleanTitle;
  fig.unit = String(unit || '').trim().slice(0, 24);
  fig.categories = categories;
  fig.series = series;

  const stamp = Date.now();
  run(`UPDATE doc_sections SET figures_json=?, updated_at=? WHERE project_id=? AND idx=?`,
    JSON.stringify(figures), stamp, proj.id, targetIdx);
  run(`UPDATE doc_projects SET updated_at=? WHERE id=?`, stamp, proj.id);
  return { ok: true, figure: fig };
}

module.exports = {
  addSection,
  updateSectionMeta,
  moveSection,
  removeSection,
  updateMaterial,
  getSectionVersion,
  planAllSections,
  updateSectionFigure,
};

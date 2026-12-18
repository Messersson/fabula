'use strict';

// 文档管理扩展路由与轻量 UI 片段：
// - 小节增删改排（/docs/outline/*）
// - 素材在线编辑（/docs/material/edit）
// - 两阶段全托管：先出全篇骨架方案（/docs/plan-all）
// - 版本历史可视化高亮 Diff（/docs/version/diff）
const statusPage = require('./status-page');
const docEngine = require('./doc-engine');
const outlineOps = require('./doc-outline-ops');
const textDiff = require('./text-diff');
const docXlsx = require('./doc-xlsx');
const docPrint = require('./doc-print');

const { escapeHtml, sendHtml, readForm } = statusPage;

function renderSectionManageBox(project, section, csrf) {
  if (!project) return '';
  const locked = !!project.templateId;
  const cur = section || project.sections[0];
  const curIdx = cur ? cur.idx : 1;
  const editCurrent = cur ? `
 <form method="post" action="/docs/outline/update" style="margin-top:8px">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="projectId" value="${escapeHtml(project.id)}">
  <input type="hidden" name="idx" value="${curIdx}">
  <div style="font-size:11px;color:var(--sub);margin-bottom:3px">编辑第 ${curIdx} 节</div>
  <input type="text" name="title" value="${escapeHtml(cur.title)}" required placeholder="小节标题" style="width:100%;font-size:12px;padding:5px 7px;border:1px solid var(--line);border-radius:6px;margin-bottom:4px">
  <input type="text" name="brief" value="${escapeHtml(cur.brief || '')}" placeholder="写作要点（可空）" style="width:100%;font-size:12px;padding:5px 7px;border:1px solid var(--line);border-radius:6px;margin-bottom:4px">
  ${locked ? '' : `<div style="display:flex;gap:4px;margin-bottom:4px">
   <select name="level" style="flex:1;font-size:11.5px;padding:4px;border:1px solid var(--line);border-radius:6px">
    <option value="1"${Number(cur.level || 1) === 1 ? ' selected' : ''}>一级</option>
    <option value="2"${Number(cur.level) === 2 ? ' selected' : ''}>二级</option>
    <option value="3"${Number(cur.level) === 3 ? ' selected' : ''}>三级</option>
   </select>
   <input type="number" name="minChars" value="${Number(cur.minChars || 600)}" min="120" max="10000" title="篇幅下限" style="width:74px;font-size:11.5px;padding:4px 6px;border:1px solid var(--line);border-radius:6px">
  </div>`}
  <button class="btn btn--sm" type="submit" style="width:100%">保存小节设置</button>
 </form>
 ${locked ? '' : `<div style="display:flex;gap:4px;margin-top:6px">
  <form method="post" action="/docs/outline/move" style="flex:1">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="projectId" value="${escapeHtml(project.id)}"><input type="hidden" name="idx" value="${curIdx}"><input type="hidden" name="direction" value="up">
   <button class="btn btn--sm" type="submit" style="width:100%"${curIdx <= 1 ? ' disabled' : ''}>↑ 上移</button>
  </form>
  <form method="post" action="/docs/outline/move" style="flex:1">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="projectId" value="${escapeHtml(project.id)}"><input type="hidden" name="idx" value="${curIdx}"><input type="hidden" name="direction" value="down">
   <button class="btn btn--sm" type="submit" style="width:100%"${curIdx >= project.sections.length ? ' disabled' : ''}>↓ 下移</button>
  </form>
  <form method="post" action="/docs/outline/delete" style="flex:1" onsubmit="return confirm('删除第 ${curIdx} 节？该节正文与版本会一并移除')">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="projectId" value="${escapeHtml(project.id)}"><input type="hidden" name="idx" value="${curIdx}">
   <button class="btn btn--sm btn--danger" type="submit" style="width:100%"${project.sections.length <= 1 ? ' disabled' : ''}>删除</button>
  </form>
 </div>`}` : '';

  const addForm = locked
    ? '<div style="font-size:11px;color:var(--sub);margin-top:6px">模板已锁定目录结构；如需增删或调序，请先在准备材料中解除模板绑定。</div>'
    : `<form method="post" action="/docs/outline/add" style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--line)">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="projectId" value="${escapeHtml(project.id)}">
  <input type="hidden" name="afterIdx" value="${curIdx}">
  <div style="font-size:11px;color:var(--sub);margin-bottom:3px">在第 ${curIdx} 节后新增小节</div>
  <input type="text" name="title" required placeholder="新小节标题" style="width:100%;font-size:12px;padding:5px 7px;border:1px solid var(--line);border-radius:6px;margin-bottom:4px">
  <input type="text" name="brief" placeholder="本节要点（可空）" style="width:100%;font-size:12px;padding:5px 7px;border:1px solid var(--line);border-radius:6px;margin-bottom:4px">
  <button class="btn btn--sm btn--primary" type="submit" style="width:100%">＋ 插入新小节</button>
 </form>`;

  return `<details style="margin:8px 10px;padding:8px;border:1px solid var(--line);border-radius:8px;background:#fafbfc">
 <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--ink)">⚙ 管理小节</summary>
 ${editCurrent}${addForm}
</details>`;
}

function renderMaterialEditBox(projectId, idx, item, csrf) {
  return `<details style="margin-top:4px;width:100%">
 <summary style="cursor:pointer;font-size:11.5px;color:var(--sub)">编辑素材 [M${Number(item.seq || 0)}]</summary>
 <form method="post" action="/docs/material/edit" style="margin-top:6px;display:flex;flex-direction:column;gap:5px">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="projectId" value="${escapeHtml(projectId)}">
  <input type="hidden" name="s" value="${Number(idx) || 1}">
  <input type="hidden" name="materialId" value="${escapeHtml(item.id)}">
  <input type="text" name="title" value="${escapeHtml(item.title)}" required placeholder="标题">
  <div style="display:flex;gap:6px">
   <input type="text" name="authors" value="${escapeHtml(item.authors || '')}" placeholder="作者" style="flex:1">
   <input type="text" name="year" value="${escapeHtml(item.year || '')}" placeholder="年份" style="width:76px">
   <input type="text" name="source" value="${escapeHtml(item.source || '')}" placeholder="出处" style="flex:1">
  </div>
  <textarea name="content" rows="4" required>${escapeHtml(item.content || '')}</textarea>
  <div><button class="btn btn--sm btn--primary" type="submit">保存素材修改</button></div>
 </form>
</details>`;
}

function renderPlanAllButton(project, csrf, currentIdx, runLive) {
  return `<form method="post" action="/docs/plan-all" class="inline" data-busy="规划全篇骨架中…">
 <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
 <input type="hidden" name="projectId" value="${escapeHtml(project.id)}">
 <input type="hidden" name="s" value="${Number(currentIdx) || 1}">
 <button class="btn btn--sm" type="submit"${runLive ? ' disabled' : ''} title="两阶段全托管：先一次性生成全篇各节骨架方案（不写正文），确认后再整篇生成">🗺 先出全篇骨架</button>
</form>`;
}

function renderVersionDiffLink(projectId, idx, versionId) {
  return `<a class="btn btn--sm" href="/docs/version/diff?projectId=${encodeURIComponent(projectId)}&idx=${Number(idx) || 1}&versionId=${Number(versionId)}">对比改动</a>`;
}

function renderFigureEditBox(projectId, idx, figures, csrf) {
  if (!Array.isArray(figures) || !figures.length) return '';
  const items = figures.map((fig) => {
    const seriesText = (Array.isArray(fig.series) ? fig.series : [])
      .map((s) => `${s.name || '数值'}: ${(Array.isArray(s.values) ? s.values : []).join(', ')}`)
      .join('\n');
    return `<form method="post" action="/docs/figure/edit" style="border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin-top:6px;background:#fafbfc">
 <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
 <input type="hidden" name="projectId" value="${escapeHtml(projectId)}">
 <input type="hidden" name="s" value="${Number(idx) || 1}">
 <input type="hidden" name="no" value="${Number(fig.no)}">
 <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:5px">
  <strong style="font-size:12px">图 ${Number(fig.no)}</strong>
  <select name="type" style="font-size:12px;padding:2px 6px">
   <option value="bar"${fig.type === 'bar' ? ' selected' : ''}>柱状图</option>
   <option value="line"${fig.type === 'line' ? ' selected' : ''}>折线图</option>
   <option value="pie"${fig.type === 'pie' ? ' selected' : ''}>饼图</option>
  </select>
  <input type="text" name="title" value="${escapeHtml(fig.title || '')}" placeholder="图表标题" style="flex:1;font-size:12px;padding:3px 6px">
  <input type="text" name="unit" value="${escapeHtml(fig.unit || '')}" placeholder="单位" style="width:70px;font-size:12px;padding:3px 6px">
 </div>
 <input type="text" name="categories" value="${escapeHtml((fig.categories || []).join(', '))}" placeholder="类目（逗号分隔）" style="width:100%;font-size:12px;padding:3px 6px;margin-bottom:4px">
 <textarea name="series" rows="2" placeholder="每行一个系列，如：营收: 10, 15, 22" style="width:100%;font-size:12px;padding:4px 6px">${escapeHtml(seriesText)}</textarea>
 <div style="margin-top:4px"><button class="btn btn--sm" type="submit">保存图表数据</button></div>
</form>`;
  }).join('');
  return `<details style="margin:8px 0"><summary style="cursor:pointer;font-size:12px;color:var(--sub)">📊 编辑本节图表数据（${figures.length} 张）</summary>${items}</details>`;
}

function renderVersionDiffPage({ project, section, version, csrf }) {
  const before = String(version.content || '');
  const after = String(section.content || '');
  const diff = textDiff.renderDiffHtml(before, after, escapeHtml);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>版本对比 · ${escapeHtml(project.title)}</title>
<style>
 body{margin:0;padding:24px 20px 60px;background:#f6f7f9;color:#1c1f23;font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
 .wrap{max-width:960px;margin:0 auto}
 .bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
 .card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:18px;box-shadow:0 1px 3px rgba(16,24,40,.06)}
 .meta{color:#6b7280;font-size:12.5px}
 .diff{white-space:pre-wrap;line-height:1.8;background:#fafbfc;border:1px solid #e5e7eb;border-radius:8px;padding:14px;margin-top:12px}
 ins.diff-add{background:#dcfce7;color:#14532d;text-decoration:none;padding:0 2px;border-radius:3px}
 del.diff-del{background:#fee2e2;color:#7f1d1d;text-decoration:line-through;padding:0 2px;border-radius:3px}
 .btn{display:inline-block;padding:6px 12px;border-radius:8px;border:1px solid #d5d9df;background:#fff;color:#1c1f23;text-decoration:none;font:inherit;font-size:13px;cursor:pointer}
 .btn--primary{background:#1d4ed8;border-color:#1d4ed8;color:#fff}
</style></head><body><div class="wrap">
 <div class="bar">
  <div><h1 style="margin:0;font-size:18px">版本对比 · 第 ${section.idx} 节「${escapeHtml(section.title)}」</h1>
  <div class="meta">旧版（${escapeHtml(new Date(version.createdAt).toLocaleString('zh-CN'))}，${before.length} 字）→ 当前正文（${after.length} 字） · +${diff.stats.addedChars} / -${diff.stats.removedChars} 字</div></div>
  <div style="display:flex;gap:8px;align-items:center">
   <form method="post" action="/docs/section/restore" style="display:inline" onsubmit="return confirm('确认恢复到此旧版本？当前正文会先留存历史版本。')">
    <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
    <input type="hidden" name="projectId" value="${escapeHtml(project.id)}">
    <input type="hidden" name="idx" value="${section.idx}">
    <input type="hidden" name="versionId" value="${version.id}">
    <button class="btn btn--primary" type="submit">↩ 恢复到此版本</button>
   </form>
   <a class="btn" href="/docs?id=${encodeURIComponent(project.id)}&s=${section.idx}">← 返回工作台</a>
  </div>
 </div>
 <div class="card">
  <div class="meta">图例：<ins class="diff-add">当前新增</ins> <del class="diff-del">旧版删去</del></div>
  <div class="diff">${diff.html}</div>
 </div>
</div></body></html>`;
}

async function handleDocsManage(req, res, pathname, token, jobNotices) {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && /^\/docs\/project\/[^/]+\/print$/.test(pathname)) {
    const projectId = decodeURIComponent(pathname.split('/')[3] || '');
    const printed = docPrint.renderPrintHtml(projectId);
    if (!printed) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('项目不存在');
      return true;
    }
    sendHtml(res, printed.html);
    return true;
  }
  if (req.method === 'GET' && pathname === '/docs/version/diff') {
    const projectId = String(u.searchParams.get('projectId') || '');
    const idx = Number(u.searchParams.get('idx') || 1);
    const versionId = Number(u.searchParams.get('versionId') || 0);
    const project = docEngine.getProject(projectId);
    const section = project && project.sections[idx - 1];
    const version = outlineOps.getSectionVersion({ projectId, idx, versionId });
    if (!project || !section || !version) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('版本不存在');
      return true;
    }
    sendHtml(res, renderVersionDiffPage({ project, section, version, csrf: token }));
    return true;
  }
  const managedPosts = new Set([
    '/docs/outline/add',
    '/docs/outline/update',
    '/docs/outline/move',
    '/docs/outline/delete',
    '/docs/material/edit',
    '/docs/plan-all',
    '/docs/dataset/xlsx',
    '/docs/figure/edit',
  ]);
  if (req.method !== 'POST' || !managedPosts.has(pathname)) return false;

  let form;
  try { form = await readForm(req, pathname === '/docs/dataset/xlsx' ? 16 * 1024 * 1024 : 2 * 1024 * 1024); }
  catch (error) { res.writeHead(413); res.end('too large'); return true; }
  if (String(form.get('csrf') || '') !== String(token || '')) {
    res.writeHead(403); res.end('bad csrf'); return true;
  }
  const projectId = String(form.get('projectId') || '');
  let backIdx = Number(form.get('s') || form.get('idx') || form.get('afterIdx') || 1);
  try {
    if (pathname === '/docs/outline/add') {
      const r = outlineOps.addSection({
        projectId, title: form.get('title'), brief: form.get('brief'),
        level: form.get('level'), minChars: form.get('minChars'), afterIdx: Number(form.get('afterIdx') || 0),
      });
      backIdx = r.idx;
      jobNotices?.set(projectId, { at: Date.now(), ok: true, message: `已新增第 ${r.idx} 节「${r.title}」` });
    } else if (pathname === '/docs/outline/update') {
      const r = outlineOps.updateSectionMeta({
        projectId, idx: Number(form.get('idx')), title: form.get('title'),
        brief: form.get('brief'), level: form.get('level'), minChars: form.get('minChars'),
      });
      backIdx = r.idx;
      jobNotices?.set(projectId, { at: Date.now(), ok: true, message: `已更新第 ${r.idx} 节「${r.title}」` });
    } else if (pathname === '/docs/outline/move') {
      const r = outlineOps.moveSection({ projectId, idx: Number(form.get('idx')), direction: String(form.get('direction') || '') });
      backIdx = r.idx;
      jobNotices?.set(projectId, { at: Date.now(), ok: true, message: r.moved ? `已调整小节顺序至第 ${r.idx} 节` : '已在边界位置，无需移动' });
    } else if (pathname === '/docs/outline/delete') {
      const r = outlineOps.removeSection({ projectId, idx: Number(form.get('idx')) });
      backIdx = r.nextIdx;
      jobNotices?.set(projectId, { at: Date.now(), ok: true, message: '已删除小节并重新编号' });
    } else if (pathname === '/docs/material/edit') {
      const r = outlineOps.updateMaterial({
        projectId, id: form.get('materialId'), title: form.get('title'), kind: form.get('kind'),
        content: form.get('content'), authors: form.get('authors'), year: form.get('year'), source: form.get('source'),
      });
      jobNotices?.set(projectId, { at: Date.now(), ok: true, message: `已更新素材 [M${r.seq}]「${r.title}」（编号保持不变）` });
    } else if (pathname === '/docs/plan-all') {
      const r = await outlineOps.planAllSections({ projectId, force: String(form.get('force') || '') === '1' });
      jobNotices?.set(projectId, {
        at: Date.now(),
        ok: r.failed.length === 0,
        message: `全篇骨架方案生成完成：新规划 ${r.planned.length} 节，跳过 ${r.skipped.length} 节${r.failed.length ? `，失败 ${r.failed.length} 节` : ''}——可先逐节检查方案再点「整篇生成」`,
      });
    } else if (pathname === '/docs/dataset/xlsx') {
      const b64 = String(form.get('xlsxBase64') || '');
      if (!b64) throw new Error('请选择 .xlsx 文件');
      const csv = docXlsx.parseXlsxToCsv(Buffer.from(b64, 'base64'));
      const added = docEngine.addDataset({ projectId, name: form.get('name') || 'Excel 数据表', content: csv });
      jobNotices?.set(projectId, {
        at: Date.now(), ok: true,
        message: `已导入 Excel 数据表「${added.name}」（${added.rows} 行 × ${added.cols} 列）`,
      });
    } else if (pathname === '/docs/figure/edit') {
      const r = outlineOps.updateSectionFigure({
        projectId,
        idx: Number(form.get('s') || 1),
        no: Number(form.get('no')),
        type: form.get('type'),
        title: form.get('title'),
        unit: form.get('unit'),
        categoriesText: form.get('categories'),
        seriesText: form.get('series'),
      });
      jobNotices?.set(projectId, { at: Date.now(), ok: true, message: `已更新「图 ${r.figure.no}：${r.figure.title}」` });
    }
  } catch (error) {
    jobNotices?.set(projectId || '/', { at: Date.now(), ok: false, message: String(error && error.message || error).slice(0, 200) });
  }
  res.writeHead(303, { Location: projectId ? `/docs?id=${encodeURIComponent(projectId)}&s=${backIdx}` : '/docs' });
  res.end();
  return true;
}

module.exports = {
  handleDocsManage,
  renderSectionManageBox,
  renderMaterialEditBox,
  renderPlanAllButton,
  renderVersionDiffLink,
  renderVersionDiffPage,
  renderFigureEditBox,
};

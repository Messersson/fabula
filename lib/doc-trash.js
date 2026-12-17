'use strict';

// 文档项目回收站：软删除 / 恢复 / 彻底删除。
//
// 为什么单独成模块：doc-engine 与 docs-page 的行数额度都已经顶到棘轮上限，
// 而删除逻辑又必须和引擎共用同一套表结构。放在这里，doc-engine 只做转发，
// 页面层与测试都经由 doc-engine 的 facade 调用，行为仍然只有一份。
//
// 安全边界与书籍回收站一致：**只有已经在回收站里的项目才允许彻底删除**。
// 判断写在 purgeProject 内部而不是调用方——调用方只会越来越多，总有一处会忘。

const { q, one, run, transaction } = require('./db');
const log = require('./log');

const PROJECT_COLUMNS = `p.*, COUNT(s.idx) AS total,
  SUM(CASE WHEN s.status='done' THEN 1 ELSE 0 END) AS done`;

function rowProject(row) {
  return {
    id: row.id, title: row.title, docType: row.doc_type, mode: row.mode,
    status: row.status, brief: row.brief || '', lastError: row.last_error || '',
    total: Number(row.total || 0), done: Number(row.done || 0),
    updatedAt: Number(row.updated_at || 0),
    deletedAt: Number(row.deleted_at || 0) || null,
  };
}

// 软删除：只打 deleted_at。行、小节、版本、素材、评审记录全都保留，恢复后原样回来。
function softDelete(id) {
  const key = String(id || '');
  if (!key) throw new Error('缺少 projectId');
  const row = one(`SELECT id, deleted_at FROM doc_projects WHERE id=?`, key);
  if (!row) throw new Error('文档项目不存在');
  if (row.deleted_at) return { ok: true, already: true };
  const stamp = Date.now();
  run(`UPDATE doc_projects SET deleted_at=?, updated_at=? WHERE id=?`, stamp, stamp, key);
  return { ok: true };
}

// 回收站列表：只列软删除的文档项目。
function listTrashProjects() {
  return q(`SELECT ${PROJECT_COLUMNS}
    FROM doc_projects p LEFT JOIN doc_sections s ON s.project_id=p.id
    WHERE p.deleted_at IS NOT NULL
    GROUP BY p.id ORDER BY p.deleted_at DESC`).map(rowProject);
}

// 恢复：清空 deleted_at，项目重新出现在左侧列表里。
function restoreProject(id) {
  const key = String(id || '');
  if (!key) throw new Error('缺少 projectId');
  const row = one(`SELECT id FROM doc_projects WHERE id=? AND deleted_at IS NOT NULL`, key);
  if (!row) throw new Error('这份文档不在回收站里');
  run(`UPDATE doc_projects SET deleted_at=NULL, updated_at=? WHERE id=?`, Date.now(), key);
  return { ok: true };
}

// 彻底删除：清掉项目及其全部关联数据。只允许删回收站里的项目。
function purgeProject(id) {
  const key = String(id || '');
  if (!key) throw new Error('缺少 projectId');
  const row = one(`SELECT id FROM doc_projects WHERE id=? AND deleted_at IS NOT NULL`, key);
  if (!row) throw new Error('这份文档不在回收站里，不能彻底删除');

  transaction(() => {
    run(`DELETE FROM doc_sections WHERE project_id=?`, key);
    run(`DELETE FROM doc_section_versions WHERE project_id=?`, key);
    run(`DELETE FROM doc_corpus WHERE project_id=?`, key);
    // 素材与数据表也是按项目存的：不删就是永久孤儿（实测：删完项目，素材/数据表/评审全留着）
    run(`DELETE FROM doc_materials WHERE project_id=?`, key);
    run(`DELETE FROM doc_datasets WHERE project_id=?`, key);
    run(`DELETE FROM doc_projects WHERE id=?`, key);
    run(`DELETE FROM chapter_runs WHERE run_id IN (SELECT id FROM generation_runs WHERE book_id=?)`, key);
    run(`DELETE FROM generation_attempts WHERE run_id IN (SELECT id FROM generation_runs WHERE book_id=?)`, key);
    run(`DELETE FROM generation_runs WHERE book_id=?`, key);
  });
  // 评审数据按 work_id 挂在作品上，不随项目级联；放在事务外调用（它自己开事务）。
  try { require('./review-store').deleteWorkData({ workbench: 'doc', workId: key }); } catch (e) {
    log.warn('doc-trash', '清理评审数据失败', e);
  }
  // 语料检索缓存：不清的话，恢复另一个同 id 项目时会读到旧缓存。
  try { require('./doc-context').clearCache(key); } catch (e) {
    log.warn('doc-trash', '清理文档语料缓存失败', e);
  }
  return { ok: true };
}

module.exports = { softDelete, listTrashProjects, restoreProject, purgeProject };

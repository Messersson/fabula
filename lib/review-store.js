// 评审数据的清理：删除作品时同步清掉它的评审轮次/意见/裁决。
//
// 为什么单独成一个模块：
// 原本 deleteWorkData 长在 review-engine 里，doc-engine 删项目时要调它，
// 而 review-engine 读文档内容又要调 doc-engine——两个引擎互相 require 成了死结。
// 这段逻辑只操作数据库，是纯数据能力，放 L1 后两边都依赖它，循环自然消失。
'use strict';
const dbmod = require('./db');
const { q, run, transaction } = dbmod;

function deleteWorkData({ workbench = '', workId = '' } = {}) {
  const wb = String(workbench || '');
  const wid = String(workId || '');
  if (!wb || !wid) return { ok: false, rounds: 0 };
  const rounds = q(`SELECT id FROM review_rounds WHERE workbench=? AND work_id=?`, wb, wid)
    .map((row) => String(row.id));
  transaction(() => {
    for (const roundId of rounds) {
      run(`DELETE FROM review_opinions WHERE round_id=?`, roundId);
      run(`DELETE FROM review_decisions WHERE round_id=?`, roundId);
    }
    run(`DELETE FROM review_rounds WHERE workbench=? AND work_id=?`, wb, wid);
  });
  return { ok: true, rounds: rounds.length };
}

module.exports = { deleteWorkData };

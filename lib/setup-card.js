// 设定补全后同步更新对话里的设定卡片（result_json.bookSetup）：
// 否则自动补全写回了三份设定文件，刷新后聊天里的卡片还显示「（待补）」。
'use strict';
const { one, run } = require('./db');

function markBookSetupCompleted(bookId, files) {
  const list = (Array.isArray(files) ? files : []).filter((file) => file && file.name && String(file.content || '').trim());
  if (!bookId || !list.length) return false;
  const msg = one(
    `SELECT m.id, m.result_json FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE m.role='assistant' AND m.result_json LIKE '%bookSetup%' AND s.book_id=?
     ORDER BY m.created_at DESC LIMIT 1`,
    String(bookId),
  );
  if (!msg || !msg.result_json) return false;
  let result = null;
  try {
    result = JSON.parse(msg.result_json);
  } catch (error) {
    return false;
  }
  if (!result || !result.bookSetup) return false;
  result.bookSetup.files = list.map((file) => ({
    ...file,
    group: file.group || '设定',
    label: file.label || String(file.name).replace(/\.md$/i, ''),
    preview: String(file.content).replace(/\s+/g, ' ').slice(0, 120),
    draft: false,
  }));
  result.bookSetup.saved = true;
  run('UPDATE messages SET result_json=? WHERE id=?', JSON.stringify(result), msg.id);
  return true;
}

module.exports = { markBookSetupCompleted };

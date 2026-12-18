'use strict';

// 书籍回收站。
//
// 为什么需要这个页面：前端「删除书籍」是软删除——只把 deleted_at 打上时间戳，
// 行还留在 books 表里，列表查询带 WHERE deleted_at IS NULL 所以界面看不见。
// 这套机制本身没问题（删错了能恢复），但**前端没有入口能打开书籍级回收站**：
// 它调 list_trash / clear_trash 时永远带着 bookId，而服务端约定
// 「带 bookId = 文件回收站，不带 = 书籍回收站」，于是 books 里的软删除行
// 只能一直堆着，clearTrash() 那套清理 20 多张表的逻辑永远调不到。
//
// 所以这里补一个服务端直渲染的页面。和 /status 同理：web/ 下只有预构建产物，
// 没有前端源码，任何新能力都进不去，只能靠服务端出页面。
//
// 三条原则：
//   1. 彻底删除不可撤销，必须点两次（列表里点「彻底删除」→ 确认页再点一次）；
//   2. 只允许删回收站里的书，在用的书连按钮都不给；
//   3. 恢复是一步操作，不需要确认——它只会让数据回来，不会让数据消失。
const { q, one } = require('./db');
const { escapeHtml, sendHtml, readForm } = require('./status-page');
const { renderTeamFooter } = require('./team-footer');

const PAGE_CSS = `
  :root { color-scheme: light;
    --bg:#fafafa; --card:#fff; --line:#e6e6e8; --text:#1a1a1c; --sub:#6b6b73;
    --danger:#b3261e; --danger-bg:#fdf3f2; --ok:#0f6e56; --ok-bg:#eef8f3; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
    font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; }
  .wrap { max-width:860px; margin:0 auto; padding:32px 20px 60px; }
  h1 { font-size:20px; margin:0 0 6px; }
  .lead { color:var(--sub); font-size:13px; margin:0 0 22px; }
  .lead code { background:#f0f0f2; padding:1px 5px; border-radius:4px; font-size:12px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px 18px; margin-bottom:14px; }
  .row { display:flex; align-items:flex-start; gap:14px; }
  .row__main { flex:1; min-width:0; }
  .row__title { font-weight:600; font-size:15px; margin-bottom:3px; word-break:break-all; }
  .row__meta { color:var(--sub); font-size:12.5px; }
  .row__acts { display:flex; gap:8px; flex:none; }
  button, .btn { font:inherit; font-size:13px; padding:6px 14px; border-radius:999px;
    border:1px solid var(--line); background:#fff; cursor:pointer; color:var(--text); }
  button:hover { background:#f5f5f7; }
  .btn--danger { border-color:#e8c4c1; color:var(--danger); }
  .btn--danger:hover { background:var(--danger-bg); }
  .btn--ok { border-color:#bfe0d2; color:var(--ok); }
  .btn--ok:hover { background:var(--ok-bg); }
  .empty { color:var(--sub); text-align:center; padding:38px 0; }
  .note { font-size:12.5px; color:var(--sub); margin-top:10px; }
  .warn { background:var(--danger-bg); border:1px solid #f0cfcb; color:#7a1a14;
    border-radius:10px; padding:12px 14px; font-size:13px; margin-bottom:16px; }
  .bar { display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; }
  .bar__count { color:var(--sub); font-size:13px; }
  .back { color:var(--sub); text-decoration:none; font-size:13px; }
  .back:hover { color:var(--text); }
  .confirm { background:#fff; border:1px solid #f0cfcb; border-radius:12px; padding:20px; }
  .confirm h2 { font-size:16px; margin:0 0 8px; color:var(--danger); }
  .confirm p { margin:0 0 14px; font-size:13.5px; }
  .confirm ul { margin:0 0 16px; padding-left:20px; font-size:13px; color:var(--sub); }
  .confirm__acts { display:flex; gap:10px; }
`;

function shell(title, body) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Fabula</title>
<style>${PAGE_CSS}</style></head>
<body><div class="wrap">${body}${renderTeamFooter()}</div></body></html>`;
}

function formatTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 列表：只列软删除的书。标题为空时给个占位，不然一行空白看不出是哪本。
// 文档项目也在这里一并列出（第二段）：两套回收站同一个入口，
// 作者不需要记住「书在 /trash、文档在另一个页面」。
function renderTrash({ csrf = '', notice = '', error = '' } = {}) {
  const rows = q(`SELECT id,title,genre,word_count,chapter_count,deleted_at,deleted_reason
                  FROM books WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`);
  const docRows = q(`SELECT p.id, p.title, p.doc_type, p.mode, p.deleted_at,
                      COUNT(s.idx) AS total,
                      SUM(CASE WHEN s.status='done' THEN 1 ELSE 0 END) AS done
                    FROM doc_projects p LEFT JOIN doc_sections s ON s.project_id=p.id
                    WHERE p.deleted_at IS NOT NULL
                    GROUP BY p.id ORDER BY p.deleted_at DESC`);
  const banner = error
    ? `<div class="warn">${escapeHtml(error)}</div>`
    : (notice ? `<div class="card" style="border-color:#bfe0d2;background:var(--ok-bg)">${escapeHtml(notice)}</div>` : '');

  const items = rows.map((r) => {
    const title = String(r.title || '').trim() || '（无标题）';
    const meta = [
      formatTime(r.deleted_at) ? `删除于 ${formatTime(r.deleted_at)}` : '',
      r.genre ? escapeHtml(String(r.genre)) : '',
      Number(r.chapter_count) ? `${Number(r.chapter_count)} 章` : '',
      Number(r.word_count) ? `${Number(r.word_count).toLocaleString('zh-CN')} 字` : '',
    ].filter(Boolean).join(' · ');
    return `<div class="card"><div class="row">
 <div class="row__main">
  <div class="row__title">${escapeHtml(title)}</div>
  <div class="row__meta">${meta}</div>
 </div>
 <div class="row__acts">
  <form method="post" action="/trash/restore">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <input type="hidden" name="id" value="${escapeHtml(r.id)}">
   <button class="btn--ok" type="submit">恢复</button>
  </form>
  <form method="post" action="/trash/confirm">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <input type="hidden" name="id" value="${escapeHtml(r.id)}">
   <button class="btn--danger" type="submit">彻底删除</button>
  </form>
 </div>
</div></div>`;
  }).join('');

  const docItems = docRows.map((r) => {
    const title = String(r.title || '').trim() || '（无标题）';
    const meta = [
      formatTime(r.deleted_at) ? `删除于 ${formatTime(r.deleted_at)}` : '',
      Number(r.total) ? `${Number(r.done || 0)}/${Number(r.total)} 节` : '',
      r.mode === 'auto' ? '全托管' : '共创',
    ].filter(Boolean).join(' · ');
    return `<div class="card"><div class="row">
 <div class="row__main">
  <div class="row__title">${escapeHtml(title)}</div>
  <div class="row__meta">${meta}</div>
 </div>
 <div class="row__acts">
  <form method="post" action="/trash/doc/restore">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <input type="hidden" name="id" value="${escapeHtml(r.id)}">
   <button class="btn--ok" type="submit">恢复</button>
  </form>
  <form method="post" action="/trash/doc/confirm">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <input type="hidden" name="id" value="${escapeHtml(r.id)}">
   <button class="btn--danger" type="submit">彻底删除</button>
  </form>
 </div>
</div></div>`;
  }).join('');

  const hasAny = rows.length + docRows.length > 0;
  const emptyAllForm = hasAny
    ? `<form method="post" action="/trash/empty" style="display:inline" onsubmit="return confirm('确认清空整个回收站（共 ${rows.length} 本书、${docRows.length} 份文档）？此操作不可撤销！')">
 <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
 <button class="btn--danger" type="submit">🗑 一键清空回收站</button>
</form>`
    : '';
  const body = `<div class="bar">
 <div><h1>回收站</h1></div>
 <div style="display:flex;gap:10px;align-items:center">${emptyAllForm}<a class="back" href="/">← 回到书架</a></div>
</div>
<p class="lead">删除书籍或文档时只是把它移到这里，数据还在。恢复会原样回到工作台；
彻底删除会连带清掉正文、章节计划、设定、评审记录与向量索引，<b>不可撤销</b>。</p>
${banner}
<div class="bar__count">书籍 · 共 ${rows.length} 本在回收站</div>
<div style="margin-top:10px">${items || '<div class="card empty">回收站里没有书。</div>'}</div>
<div class="bar__count" style="margin-top:26px">文档 · 共 ${docRows.length} 份在回收站</div>
<div style="margin-top:10px">${docItems || '<div class="card empty">回收站里没有文档。</div>'}</div>`;
  return shell('回收站', body);
}

// 彻底删除的二次确认页。
// 不做成「点一下就删」：这个操作会带走整本书的全部数据，误点一次就是不可逆的损失。
function renderConfirm({ csrf = '', bookId = '', error = '' } = {}) {
  const row = one(`SELECT id,title,chapter_count,word_count,deleted_at FROM books
                   WHERE id=? AND deleted_at IS NOT NULL`, String(bookId || ''));
  if (!row) {
    return shell('找不到这本书', `<div class="bar"><h1>找不到这本书</h1><a class="back" href="/trash">← 返回回收站</a></div>
<div class="card">它可能已经被彻底删除了，或者本来就不在回收站里。</div>`);
  }
  const title = String(row.title || '').trim() || '（无标题）';
  const body = `<div class="bar"><h1>彻底删除</h1><a class="back" href="/trash">← 返回回收站</a></div>
${error ? `<div class="warn">${escapeHtml(error)}</div>` : ''}
<div class="confirm">
 <h2>「${escapeHtml(title)}」将被永久删除</h2>
 <p>这会从数据库和磁盘上清掉这本书的全部内容，包括：</p>
 <ul>
  <li>正文、细纲与版本历史</li>
  <li>章节计划、章节摘要、设定规则、正典事件</li>
  <li>生成记录、正文向量索引</li>
  <li>这本书的评审记录</li>
 </ul>
 <p><b>删除后无法恢复。</b>如果只是想让它回到书架，请点「返回回收站」再选「恢复」。</p>
 <div class="confirm__acts">
  <form method="post" action="/trash/purge">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <input type="hidden" name="id" value="${escapeHtml(row.id)}">
   <button class="btn--danger" type="submit">确认彻底删除</button>
  </form>
  <form method="get" action="/trash"><button type="submit">返回回收站</button></form>
 </div>
</div>`;
  return shell('彻底删除', body);
}

// 文档彻底删除的二次确认页。
function renderDocConfirm({ csrf = '', projectId = '', error = '' } = {}) {
  const row = one(`SELECT p.id, p.title, p.doc_type, p.deleted_at,
      (SELECT COUNT(*) FROM doc_sections s WHERE s.project_id=p.id) AS total,
      (SELECT COUNT(*) FROM doc_section_versions v WHERE v.project_id=p.id) AS versions,
      (SELECT COUNT(*) FROM doc_materials m WHERE m.project_id=p.id) AS materials,
      (SELECT COUNT(*) FROM doc_datasets d WHERE d.project_id=p.id) AS datasets
    FROM doc_projects p WHERE p.id=? AND p.deleted_at IS NOT NULL`, String(projectId || ''));
  if (!row) {
    return shell('找不到这份文档', `<div class="bar"><h1>找不到这份文档</h1><a class="back" href="/trash">← 返回回收站</a></div>
<div class="card">它可能已经被彻底删除了，或者本来就不在回收站里。</div>`);
  }
  const title = String(row.title || '').trim() || '（无标题）';
  const body = `<div class="bar"><h1>彻底删除文档</h1><a class="back" href="/trash">← 返回回收站</a></div>
${error ? `<div class="warn">${escapeHtml(error)}</div>` : ''}
<div class="confirm">
 <h2>「${escapeHtml(title)}」将被永久删除</h2>
 <p>这会从数据库里清掉这份文档的全部内容，包括：</p>
 <ul>
  <li>全部小节正文（${Number(row.total || 0)} 节）与版本历史（${Number(row.versions || 0)} 版）</li>
  <li>素材（${Number(row.materials || 0)} 条）、数据表（${Number(row.datasets || 0)} 份）与语料索引</li>
  <li>生成任务记录与这篇文档的评审记录</li>
 </ul>
 <p><b>删除后无法恢复。</b>如果只是想让它回到工作台，请点「返回回收站」再选「恢复」。</p>
 <div class="confirm__acts">
  <form method="post" action="/trash/doc/purge">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <input type="hidden" name="id" value="${escapeHtml(row.id)}">
   <button class="btn--danger" type="submit">确认彻底删除</button>
  </form>
  <form method="get" action="/trash"><button type="submit">返回回收站</button></form>
 </div>
</div>`;
  return shell('彻底删除文档', body);
}

// 路由入口。返回 true 表示已处理，false 让上层继续找静态资源。
async function handleTrash(req, res, pathname, token) {
  const u = new URL(req.url, 'http://localhost');
  const csrf = u.searchParams.get('csrf') || '';

  if (req.method === 'GET' && pathname === '/trash') {
    const ok = u.searchParams.get('ok') || '';
    const notice = ok === 'restored' ? '已恢复到书架。'
      : ok === 'purged' ? '已彻底删除，数据不可再恢复。'
        : ok === 'doc-restored' ? '已恢复到文档工作台。'
          : ok === 'doc-purged' ? '文档已彻底删除，数据不可再恢复。'
            : ok === 'emptied' ? `已清空回收站：共彻底删除 ${Number(u.searchParams.get('b') || 0)} 本书、${Number(u.searchParams.get('d') || 0)} 份文档。`
              : ok === 'purged-all' ? `已彻底删除 ${Number(u.searchParams.get('n') || 0)} 本书。` : '';
    sendHtml(res, renderTrash({ csrf: token, notice }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/trash/empty') {
    const form = await readForm(req);
    assertCsrf(form, token);
    const core = require('./handlers-core');
    const docEngine = require('./doc-engine');
    const trashedBooks = q(`SELECT id FROM books WHERE deleted_at IS NOT NULL`);
    const trashedDocs = q(`SELECT id FROM doc_projects WHERE deleted_at IS NOT NULL`);
    let b = 0;
    let d = 0;
    for (const row of trashedBooks) {
      try { core.purgeBook(row.id); b += 1; } catch { /* 跳过无法清理的异常项 */ }
    }
    for (const row of trashedDocs) {
      try { docEngine.purgeProject(row.id); d += 1; } catch { /* 跳过无法清理的异常项 */ }
    }
    res.writeHead(303, { Location: `/trash?ok=emptied&b=${b}&d=${d}` });
    res.end();
    return true;
  }

  if (req.method === 'POST' && pathname === '/trash/confirm') {
    const form = await readForm(req);
    assertCsrf(form, token);
    sendHtml(res, renderConfirm({ csrf: token, bookId: form.get('id') }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/trash/restore') {
    const form = await readForm(req);
    assertCsrf(form, token);
    const id = String(form.get('id') || '');
    require('./handlers-core').restoreTrash({ id });
    res.writeHead(303, { Location: '/trash?ok=restored' });
    res.end();
    return true;
  }

  if (req.method === 'POST' && pathname === '/trash/purge') {
    const form = await readForm(req);
    assertCsrf(form, token);
    const id = String(form.get('id') || '');
    try {
      require('./handlers-core').purgeBook(id);
    } catch (error) {
      // 失败要把原因显示在页面上，不能静默跳回列表——
      // 作者会以为删掉了，实际还在，下次进来又看见同一本。
      sendHtml(res, renderConfirm({ csrf: token, bookId: id, error: error.message || '删除失败' }), 400);
      return true;
    }
    res.writeHead(303, { Location: '/trash?ok=purged' });
    res.end();
    return true;
  }

  if (req.method === 'POST' && pathname === '/trash/doc/confirm') {
    const form = await readForm(req);
    assertCsrf(form, token);
    sendHtml(res, renderDocConfirm({ csrf: token, projectId: form.get('id') }));
    return true;
  }

  if (req.method === 'POST' && pathname === '/trash/doc/restore') {
    const form = await readForm(req);
    assertCsrf(form, token);
    const id = String(form.get('id') || '');
    try {
      require('./doc-engine').restoreProject(id);
    } catch (error) {
      sendHtml(res, renderTrash({ csrf: token, error: error.message || '恢复失败' }), 400);
      return true;
    }
    res.writeHead(303, { Location: '/trash?ok=doc-restored' });
    res.end();
    return true;
  }

  if (req.method === 'POST' && pathname === '/trash/doc/purge') {
    const form = await readForm(req);
    assertCsrf(form, token);
    const id = String(form.get('id') || '');
    try {
      require('./doc-engine').purgeProject(id);
    } catch (error) {
      sendHtml(res, renderDocConfirm({ csrf: token, projectId: id, error: error.message || '删除失败' }), 400);
      return true;
    }
    res.writeHead(303, { Location: '/trash?ok=doc-purged' });
    res.end();
    return true;
  }

  return false;
}

// CSRF：页面内嵌令牌，跨站读不到这个页面也就拿不到令牌。
// 校验失败必须抛错而不是放行——这是唯一一道防线。
function assertCsrf(form, token) {
  const got = String(form.get('csrf') || '');
  if (!got || got !== String(token || '')) throw new Error('CSRF 校验失败');
}

module.exports = { handleTrash, renderTrash, renderConfirm, renderDocConfirm };

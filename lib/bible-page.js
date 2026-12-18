'use strict';

// 小说档案（长篇记忆与导出看板）：/bible
// 把沉淀在 SQLite 里的结构化长篇记忆（人物状态、伏笔台账、世界规则、正典事件、一致性审计、卷摘要）
// 显性化为可查看、可手工修正的看板，并提供一键导出 Word (.docx) 与 电子书 (.epub)。
const { q, one, run } = require('./db');
const { readJsonObject, readJsonArray } = require('./json-safe');
const statusPage = require('./status-page');
const canon = require('./novel-canon');
const novelExport = require('./novel-export');
const { renderTeamFooter } = require('./team-footer');
const hybridRelay = require('./hybrid-relay');

const { escapeHtml, sendHtml, readForm } = statusPage;

const CSS = `
:root{color-scheme:light;--bg:#f6f7f9;--card:#fff;--ink:#1c1f23;--sub:#6b7280;--line:#e5e7eb;--brand:#1d4ed8;--warn:#b42318;--ok:#0f6e56}
*{box-sizing:border-box}
body{margin:0;padding:24px 20px 64px;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:1080px;margin:0 auto}
.nav{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px;font-size:13px}
.nav a{color:var(--brand);text-decoration:none;padding:4px 10px;border-radius:999px;background:#eaf1f7}
.nav a:hover{background:#dbeafe}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px}
.head h1{font-size:20px;margin:0}
.bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:14px;box-shadow:0 1px 2px rgba(16,24,40,.05)}
.card h2{font-size:15px;margin:0 0 10px;display:flex;align-items:center;gap:8px}
.meta{color:var(--sub);font-size:12.5px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
.item{border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:#fafbfc}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11.5px;background:#eef0f3;color:var(--ink)}
.pill--ok{background:#e9f7ee;color:var(--ok)}
.pill--warn{background:#fdecec;color:var(--warn)}
.btn{font:inherit;font-size:12.5px;padding:5px 11px;border-radius:8px;border:1px solid #d5d9df;background:#fff;color:var(--ink);cursor:pointer;text-decoration:none;display:inline-block}
.btn:hover{background:#f2f4f7}
.btn--primary{background:var(--brand);border-color:var(--brand);color:#fff}
.btn--danger{color:var(--warn);border-color:#f1c6c4}
.row{display:flex;gap:8px;flex-wrap:wrap}
.row>*{flex:1;min-width:140px}
input[type=text],input[type=number],select,textarea{width:100%;font:inherit;font-size:13px;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:#fff}
.banner{padding:10px 12px;border-radius:8px;margin-bottom:12px;font-size:13px}
.banner--ok{background:#e9f7ee;color:var(--ok)}
.banner--bad{background:#fdecec;color:var(--warn)}
form.inline{display:inline}
ul.list{margin:0;padding-left:18px}
ul.list li{margin:4px 0}
`;

function contentDisposition(name, fallback) {
  const encoded = encodeURIComponent(String(name || fallback))
    .replace(/['()!*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${String(fallback || 'novel').replace(/"/g, '')}"; filename*=UTF-8''${encoded}`;
}

function listActiveBooks() {
  return q(`SELECT id, title, genre, word_count, chapter_count, updated_at
    FROM books WHERE deleted_at IS NULL ORDER BY updated_at DESC`);
}

function collectBibleData(bookId) {
  const book = one(`SELECT * FROM books WHERE id=? AND deleted_at IS NULL`, String(bookId || ''));
  if (!book) return null;
  const latestChapter = Number((one(`SELECT MAX(chapter_num) AS m FROM chapter_summaries WHERE book_id=?`, book.id) || {}).m)
    || Number(book.chapter_count || 0);

  const mentionMap = new Map(
    q(`SELECT state_key, COUNT(*) AS cnt, MAX(chapter_num) AS last_ch FROM character_mentions WHERE book_id=? GROUP BY state_key`, book.id)
      .map((r) => [r.state_key, { count: Number(r.cnt || 0), lastChapter: Number(r.last_ch || 0) }]),
  );

  const characters = q(`SELECT state_key, value, chapter_num FROM story_states WHERE book_id=? AND kind='character' ORDER BY chapter_num DESC`, book.id)
    .map((r) => {
      const val = readJsonObject(r.value, {});
      const m = mentionMap.get(r.state_key) || { count: 0, lastChapter: Number(r.chapter_num || 0) };
      return {
        name: r.state_key,
        status: String(val.status || val.summary || '').trim(),
        location: String(val.location || '').trim(),
        chapter: Number(r.chapter_num || 0),
        mentions: m.count,
        lastChapter: m.lastChapter,
      };
    });

  const threads = q(`SELECT state_key, value, chapter_num FROM story_states WHERE book_id=? AND kind='thread' ORDER BY chapter_num ASC`, book.id)
    .map((r) => {
      const val = readJsonObject(r.value, {});
      const status = String(val.status || 'open');
      const planted = Number(r.chapter_num || 0);
      return {
        key: r.state_key,
        text: String(val.text || r.state_key).trim(),
        status,
        chapter: planted,
        gap: status !== 'resolved' && latestChapter > planted ? latestChapter - planted : 0,
      };
    });

  const rules = canon.getWorldRules({ bookId: book.id }).rules || [];
  const events = canon.getCanonEvents({ bookId: book.id }).events || [];
  const relay = hybridRelay.getRelayConfig(book.id);
  const audits = q(`SELECT scope, from_chapter, to_chapter, verdict, issues_json, created_at
    FROM consistency_audits WHERE book_id=? ORDER BY created_at DESC LIMIT 8`, book.id)
    .map((r) => ({
      scope: r.scope,
      fromChapter: Number(r.from_chapter || 0),
      toChapter: Number(r.to_chapter || 0),
      verdict: r.verdict,
      issues: readJsonArray(r.issues_json, []),
      createdAt: Number(r.created_at || 0),
    }));
  const volumes = q(`SELECT volume_num, start_chapter, end_chapter, content FROM volume_summaries WHERE book_id=? ORDER BY volume_num`, book.id);

  return { book, latestChapter, characters, threads, rules, events, relay, audits, volumes };
}

function renderBiblePage({ csrf, bookId = '', notice = '', error = '' }) {
  const books = listActiveBooks();
  const activeId = bookId || (books[0] && books[0].id) || '';
  const data = activeId ? collectBibleData(activeId) : null;

  const bookOptions = books.map((b) => `<option value="${escapeHtml(b.id)}"${b.id === activeId ? ' selected' : ''}>${escapeHtml(b.title)}${b.genre ? ` · ${escapeHtml(b.genre)}` : ''}（${Number(b.chapter_count || 0)}章）</option>`).join('');

  const banner = error
    ? `<div class="banner banner--bad">${escapeHtml(error)}</div>`
    : (notice ? `<div class="banner banner--ok">${escapeHtml(notice)}</div>` : '');

  let content = '<div class="card meta">还没有小说作品。先去小说工作台创建一本书，这里会自动汇总人物状态、伏笔、世界规则、正典事件与审计记录。</div>';

  if (data) {
    const openThreads = data.threads.filter((t) => t.status !== 'resolved');
    const resolvedThreads = data.threads.filter((t) => t.status === 'resolved');

    const charCards = data.characters.map((c) => `<div class="item">
 <div style="display:flex;justify-content:space-between;align-items:baseline;gap:6px">
  <b>${escapeHtml(c.name)}</b>
  <span class="meta">出场 ${c.mentions} 次 · 最近第 ${c.lastChapter || c.chapter} 章</span>
 </div>
 <div class="meta" style="margin:4px 0">${escapeHtml(c.status || '暂无状态记录')}${c.location ? ` · 位置：${escapeHtml(c.location)}` : ''}</div>
 <details style="margin-top:6px"><summary class="meta" style="cursor:pointer">修正人物状态</summary>
  <form method="post" action="/bible/character/save" style="margin-top:6px;display:flex;flex-direction:column;gap:5px">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
   <input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
   <input type="hidden" name="name" value="${escapeHtml(c.name)}">
   <input type="text" name="status" value="${escapeHtml(c.status)}" placeholder="当前状态（如：受伤潜伏/已死亡/突破金丹）">
   <input type="text" name="location" value="${escapeHtml(c.location)}" placeholder="当前位置（可选）">
   <div><button class="btn btn--primary" type="submit">保存状态</button></div>
  </form>
 </details>
</div>`).join('');

    const threadItem = (t) => `<div class="item" style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
 <div>
  <span class="pill ${t.status === 'resolved' ? 'pill--ok' : (t.gap >= 15 ? 'pill--warn' : '')}">${t.status === 'resolved' ? '已回收' : (t.gap >= 15 ? `悬空 ${t.gap} 章` : '未回收')}</span>
  <b style="margin-left:4px">${escapeHtml(t.text)}</b>
  <div class="meta">第 ${t.chapter} 章埋设</div>
 </div>
 <form method="post" action="/bible/thread/toggle" class="inline">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
  <input type="hidden" name="threadKey" value="${escapeHtml(t.key)}">
  <input type="hidden" name="nextStatus" value="${t.status === 'resolved' ? 'open' : 'resolved'}">
  <button class="btn" type="submit">${t.status === 'resolved' ? '重新打开' : '标记已回收'}</button>
 </form>
</div>`;

    const ruleRows = data.rules.map((r) => `<div class="item" style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start">
 <div>
  <b>${escapeHtml(r.ruleKey)}</b> <span class="pill">优先级 ${Number(r.priority || 1)}</span>
  <div>${escapeHtml(r.content)}</div>
  ${(r.banTerms || []).length ? `<div class="meta">禁词：${escapeHtml(r.banTerms.join('、'))}</div>` : ''}
 </div>
 <form method="post" action="/bible/rule/delete" class="inline" onsubmit="return confirm('删除这条世界规则？')">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
  <input type="hidden" name="ruleKey" value="${escapeHtml(r.ruleKey)}">
  <button class="btn btn--danger" type="submit">删除</button>
 </form>
</div>`).join('');

    const eventRows = data.events.map((e) => `<div class="item" style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start">
 <div>
  <span class="pill">第 ${Number(e.chapterNum || 0)} 章</span> <b>${escapeHtml(e.title || e.eventKey)}</b>
  <div>${escapeHtml(e.detail)}</div>
  ${(e.keywords || []).length ? `<div class="meta">防复现关键词：${escapeHtml(e.keywords.join('、'))}</div>` : ''}
 </div>
 <form method="post" action="/bible/canon/delete" class="inline" onsubmit="return confirm('删除这条正典事件？')">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
  <input type="hidden" name="eventKey" value="${escapeHtml(e.eventKey)}">
  <button class="btn btn--danger" type="submit">删除</button>
 </form>
</div>`).join('');

    const auditRows = data.audits.map((a) => `<div class="item">
 <div><b>${a.scope === 'volume' ? '卷级审计' : '窗口审计'}</b> · 第 ${a.fromChapter}-${a.toChapter} 章
  <span class="pill ${a.issues.length ? 'pill--warn' : 'pill--ok'}">${a.issues.length ? `${a.issues.length} 条告警` : '通过'}</span></div>
 ${a.issues.length ? `<ul class="list">${a.issues.map((it) => `<li>${escapeHtml(it.message || '')}</li>`).join('')}</ul>` : '<div class="meta">未发现一致性异常</div>'}
</div>`).join('');

    content = `
<div class="card">
 <div class="bar" style="justify-content:space-between">
  <div><b>${escapeHtml(data.book.title)}</b> <span class="meta">${escapeHtml(data.book.genre || '未设题材')} · ${Number(data.book.chapter_count || 0)} 章 · ${Number(data.book.word_count || 0).toLocaleString('zh-CN')} 字</span></div>
  <div class="bar">
   <a class="btn btn--primary" href="/bible/export/docx?bookId=${encodeURIComponent(data.book.id)}">⬇ 导出 Word (.docx)</a>
   <a class="btn btn--primary" href="/bible/export/epub?bookId=${encodeURIComponent(data.book.id)}">⬇ 导出电子书 (.epub)</a>
   <a class="btn" href="/review?workbench=novel&workId=${encodeURIComponent(data.book.id)}">🧑‍⚖️ 去评审团</a>
  </div>
 </div>
</div>

<div class="card">
 <h2>伏笔追踪看板 <span class="meta">未回收 ${openThreads.length} · 已回收 ${resolvedThreads.length}（超 15 章未回收自动回流提示词）</span></h2>
 <div class="grid">${openThreads.map(threadItem).join('') || '<div class="meta">暂无未回收伏笔</div>'}</div>
 ${resolvedThreads.length ? `<details style="margin-top:10px"><summary class="meta" style="cursor:pointer">查看已回收伏笔（${resolvedThreads.length}）</summary><div class="grid" style="margin-top:8px">${resolvedThreads.map(threadItem).join('')}</div></details>` : ''}
 <details style="margin-top:10px"><summary class="meta" style="cursor:pointer">＋ 手动登记伏笔</summary>
  <form method="post" action="/bible/thread/save" class="row" style="margin-top:8px;align-items:flex-end">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
   <div><input type="text" name="text" required placeholder="伏笔内容（如：黑匣子里的半张血书）"></div>
   <div style="flex:0 0 110px"><input type="number" name="chapter" min="1" value="${Math.max(1, data.latestChapter)}" placeholder="埋设章号"></div>
   <div style="flex:0 0 auto"><button class="btn btn--primary" type="submit">登记伏笔</button></div>
  </form>
 </details>
</div>

<div class="card">
 <h2>人物状态档案 <span class="meta">${data.characters.length} 位已追踪人物（状态直接参与死人复活拦截与续写上下文）</span></h2>
 <div class="grid">${charCards || '<div class="meta">尚无结构化人物状态记录，写正文后自动沉淀，也可在下面手工添加</div>'}</div>
 <details style="margin-top:10px"><summary class="meta" style="cursor:pointer">＋ 手工登记/更新人物状态</summary>
  <form method="post" action="/bible/character/save" class="row" style="margin-top:8px">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
   <div><input type="text" name="name" required placeholder="人物名"></div>
   <div><input type="text" name="status" required placeholder="当前状态"></div>
   <div><input type="text" name="location" placeholder="当前位置（可选）"></div>
   <div style="flex:0 0 auto"><button class="btn btn--primary" type="submit">保存</button></div>
  </form>
 </details>
</div>

<div class="card">
 <h2>世界规则与正典事件 <span class="meta">规则 ${data.rules.length} 条 · 正典 ${data.events.length} 条（全托管与共创均自动注入）</span></h2>
 <div class="grid">${ruleRows || '<div class="meta">暂无世界规则</div>'}</div>
 <details style="margin-top:8px"><summary class="meta" style="cursor:pointer">＋ 新增世界规则</summary>
  <form method="post" action="/bible/rule/save" style="margin-top:8px;display:flex;flex-direction:column;gap:6px">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
   <div class="row">
    <div><input type="text" name="ruleKey" required placeholder="规则名（如：灵力不可逆转死亡）"></div>
    <div><input type="text" name="banTerms" placeholder="禁词（逗号分隔，可选）"></div>
    <div style="flex:0 0 90px"><input type="number" name="priority" value="5" min="1" max="10" title="优先级"></div>
   </div>
   <input type="text" name="content" required placeholder="规则内容说明">
   <div><button class="btn btn--primary" type="submit">保存世界规则</button></div>
  </form>
 </details>
 <div style="height:10px"></div>
 <div class="grid">${eventRows || '<div class="meta">暂无正典事件</div>'}</div>
 <details style="margin-top:8px"><summary class="meta" style="cursor:pointer">＋ 新增正典事件</summary>
  <form method="post" action="/bible/canon/save" style="margin-top:8px;display:flex;flex-direction:column;gap:6px">
   <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
   <div class="row">
    <div style="flex:0 0 110px"><input type="number" name="chapterNum" min="1" value="${Math.max(1, data.latestChapter)}" required placeholder="章号"></div>
    <div><input type="text" name="title" required placeholder="事件标题（如：青云门灭门）"></div>
    <div><input type="text" name="keywords" placeholder="防复现关键词（逗号分隔，可选）"></div>
   </div>
   <input type="text" name="detail" required placeholder="已确立的不可逆事实描述">
   <div><button class="btn btn--primary" type="submit">保存正典事件</button></div>
  </form>
 </details>
</div>

<div class="card">
 <h2>全托管检查点与混合接力设置 <span class="meta">让 AI 批量与人工共创顺滑交接</span></h2>
 <form method="post" action="/bible/relay/save" class="row" style="align-items:flex-end">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="bookId" value="${escapeHtml(data.book.id)}">
  <div><label style="display:block;font-size:12px;color:var(--sub);margin-bottom:4px">试跑检查点（写满几章自动暂停，0=不暂停）</label>
   <input type="number" name="checkpointAfter" min="0" value="${Number(data.relay.checkpointAfter || 0)}"></div>
  <div><label style="display:block;font-size:12px;color:var(--sub);margin-bottom:4px">定调样稿章号（逗号分隔，如 1,2）</label>
   <input type="text" name="styleAnchorChapters" value="${escapeHtml((data.relay.styleAnchorChapters || []).join(', '))}" placeholder="如：1, 2"></div>
  <div><label style="display:block;font-size:12px;color:var(--sub);margin-bottom:4px">人工交棒章号（跑到前暂停切共创，如 10,30）</label>
   <input type="text" name="handoffChapters" value="${escapeHtml((data.relay.handoffChapters || []).join(', '))}" placeholder="如：10, 30"></div>
  <div style="flex:0 0 auto"><button class="btn btn--primary" type="submit">保存接力设置</button></div>
 </form>
</div>

<div class="card">
 <h2>一致性审计与卷摘要 <span class="meta">最近 ${data.audits.length} 次审计 · ${data.volumes.length} 卷摘要</span></h2>
 <div class="grid">${auditRows || '<div class="meta">尚未触发一致性审计（每 10 章 / 每 50 章自动执行）</div>'}</div>
 ${data.volumes.length ? `<div style="margin-top:10px">${data.volumes.map((v) => `<div class="item" style="margin-top:6px"><b>第 ${v.volume_num} 卷（第 ${v.start_chapter}-${v.end_chapter} 章）</b><div class="meta" style="white-space:pre-wrap">${escapeHtml(String(v.content || '').slice(0, 400))}</div></div>`).join('')}</div>` : ''}
</div>`;
  }

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>小说档案 · Fabula</title><style>${CSS}</style></head>
<body><div class="wrap">
 <nav class="nav">
  <a href="/">📖 小说工作台</a>
  <a href="/docs">📄 文档工作台</a>
  <a href="/review">🧑‍⚖️ AI 评审团</a>
  <a href="/skills">✦ 技能广场</a>
  <a href="/gateway">🌐 模型与费用</a>
  <a href="/status">📊 任务状态</a>
  <a href="/backup">💾 备份与恢复</a>
  <a href="/update">🔄 检查更新</a>
  <a href="https://github.com/Messersson/fabula" target="_blank" rel="noopener noreferrer">🐙 GitHub 仓库</a>
 </nav>
 <div class="head">
  <h1>小说档案 · 长篇记忆与导出</h1>
  ${books.length ? `<form method="get" action="/bible" class="bar">
   <select name="bookId" onchange="this.form.submit()" style="width:auto;min-width:240px">${bookOptions}</select>
  </form>` : ''}
 </div>
 ${banner}
 ${content}
 ${renderTeamFooter()}
</div></body></html>`;
}

const _notice = { at: 0, ok: true, message: '' };
function setNotice(ok, message) {
  _notice.at = Date.now();
  _notice.ok = !!ok;
  _notice.message = String(message || '');
}
function popNotice() {
  if (!_notice.at || Date.now() - _notice.at > 5 * 60 * 1000) return {};
  const out = _notice.ok ? { notice: _notice.message } : { error: _notice.message };
  _notice.at = 0;
  return out;
}

async function handleBible(req, res, pathname, token) {
  if (pathname !== '/bible' && !pathname.startsWith('/bible/')) return false;
  const u = new URL(req.url, 'http://localhost');

  if (req.method === 'GET') {
    if (pathname === '/bible') {
      const bookId = String(u.searchParams.get('bookId') || '');
      sendHtml(res, renderBiblePage({ csrf: token, bookId, ...popNotice() }));
      return true;
    }
    if (pathname === '/bible/export/docx' || pathname === '/bible/export/epub') {
      const bookId = String(u.searchParams.get('bookId') || '');
      try {
        const isEpub = pathname.endsWith('/epub');
        const out = isEpub ? novelExport.exportNovelEpub(bookId) : novelExport.exportNovelDocx(bookId);
        res.writeHead(200, {
          'Content-Type': isEpub
            ? 'application/epub+zip'
            : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'Content-Disposition': contentDisposition(out.filename, isEpub ? 'novel.epub' : 'novel.docx'),
          'Content-Length': out.buffer.length,
          'Cache-Control': 'no-store',
        });
        res.end(out.buffer);
      } catch (error) {
        setNotice(false, String(error && error.message || error));
        res.writeHead(303, { Location: `/bible?bookId=${encodeURIComponent(bookId)}` });
        res.end();
      }
      return true;
    }
    return false;
  }

  if (req.method !== 'POST') return false;
  let form;
  try { form = await readForm(req, 512 * 1024); }
  catch (error) { res.writeHead(413); res.end('too large'); return true; }
  if (String(form.get('csrf') || '') !== String(token || '')) {
    res.writeHead(403); res.end('bad csrf'); return true;
  }
  const bookId = String(form.get('bookId') || '');
  const back = `/bible?bookId=${encodeURIComponent(bookId)}`;

  try {
    if (pathname === '/bible/character/save') {
      const name = String(form.get('name') || '').trim().slice(0, 60);
      if (!name) throw new Error('人物名不能为空');
      const prev = one(`SELECT value, chapter_num FROM story_states WHERE book_id=? AND kind='character' AND state_key=?`, bookId, name);
      const val = readJsonObject(prev && prev.value, {});
      val.status = String(form.get('status') || '').trim().slice(0, 200);
      val.location = String(form.get('location') || '').trim().slice(0, 120);
      const ch = Number(prev && prev.chapter_num) || 1;
      run(`INSERT INTO story_states(book_id, kind, state_key, value, chapter_num, updated_at)
           VALUES(?,'character',?,?,?,?)
           ON CONFLICT(book_id, kind, state_key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        bookId, name, JSON.stringify(val), ch, Date.now());
      setNotice(true, `已更新人物「${name}」状态`);
    } else if (pathname === '/bible/thread/save') {
      const text = String(form.get('text') || '').trim().slice(0, 200);
      if (!text) throw new Error('伏笔内容不能为空');
      const chapter = Math.max(1, Number(form.get('chapter') || 1));
      const key = text.slice(0, 40);
      run(`INSERT INTO story_states(book_id, kind, state_key, value, chapter_num, updated_at)
           VALUES(?,'thread',?,?,?,?)
           ON CONFLICT(book_id, kind, state_key) DO UPDATE SET value=excluded.value, chapter_num=excluded.chapter_num, updated_at=excluded.updated_at`,
        bookId, key, JSON.stringify({ text, status: 'open' }), chapter, Date.now());
      setNotice(true, `已登记伏笔「${key}」`);
    } else if (pathname === '/bible/thread/toggle') {
      const key = String(form.get('threadKey') || '').trim();
      const nextStatus = String(form.get('nextStatus') || 'resolved') === 'resolved' ? 'resolved' : 'open';
      const prev = one(`SELECT value FROM story_states WHERE book_id=? AND kind='thread' AND state_key=?`, bookId, key);
      if (prev) {
        const val = readJsonObject(prev.value, { text: key });
        val.status = nextStatus;
        run(`UPDATE story_states SET value=?, updated_at=? WHERE book_id=? AND kind='thread' AND state_key=?`,
          JSON.stringify(val), Date.now(), bookId, key);
        setNotice(true, `伏笔已标记为「${nextStatus === 'resolved' ? '已回收' : '未回收'}」`);
      }
    } else if (pathname === '/bible/rule/save') {
      const banTerms = String(form.get('banTerms') || '').split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean);
      canon.saveWorldRule({
        bookId,
        ruleKey: form.get('ruleKey'),
        content: form.get('content'),
        banTerms,
        priority: Number(form.get('priority') || 5),
        enabled: true,
      });
      setNotice(true, '已保存世界规则并同步到 设定/世界规则.md');
    } else if (pathname === '/bible/rule/delete') {
      canon.deleteWorldRule({ bookId, ruleKey: form.get('ruleKey') });
      setNotice(true, '已删除世界规则');
    } else if (pathname === '/bible/canon/save') {
      const keywords = String(form.get('keywords') || '').split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean);
      const title = String(form.get('title') || '').trim();
      const chapterNum = Math.max(1, Number(form.get('chapterNum') || 1));
      canon.saveCanonEvent({
        bookId,
        eventKey: `ch${chapterNum}_${title.slice(0, 32)}`,
        chapterNum,
        title,
        detail: form.get('detail'),
        keywords,
      });
      setNotice(true, '已保存正典事件并同步到 设定/正典事件.md');
    } else if (pathname === '/bible/canon/delete') {
      canon.deleteCanonEvent({ bookId, eventKey: form.get('eventKey') });
      setNotice(true, '已删除正典事件');
    } else if (pathname === '/bible/relay/save') {
      hybridRelay.saveRelayConfig(bookId, {
        checkpointAfter: Number(form.get('checkpointAfter') || 0),
        styleAnchorChapters: form.get('styleAnchorChapters'),
        handoffChapters: form.get('handoffChapters'),
      });
      setNotice(true, '已保存全托管检查点与混合接力设置');
    } else {
      return false;
    }
  } catch (error) {
    setNotice(false, String(error && error.message || error).slice(0, 200));
  }
  res.writeHead(303, { Location: back });
  res.end();
  return true;
}

module.exports = { renderBiblePage, handleBible, collectBibleData };

'use strict';

// 文档工作台的样式表。
//
// 为什么单独成模块：这是纯文本——没有一个变量、没有一次分支判断，
// 却占了 docs-page 的四分之一。混在页面逻辑里，改一行样式要在三千行
// JS 里翻找；改色要确认没有别处硬编码同一个颜色。
//
// 设计令牌与小说工作台保持同一套（--c-app-bg / --c-border / --r-card …），
// 两个工作台并排开着时底色与圆角必须一致，否则一眼就看得出是两套东西。

const DOCS_CSS = `
  /* ============ 设计令牌：与小说工作台同一套（web/assets/index-*.css 的 :root） ============ */
  :root {
    color-scheme: light;
    /* 底色与面板 */
    --c-app-bg:#fafafa; --c-topbar-bg:#ffffff; --c-left-bg:#ffffff; --c-center-bg:#ffffff;
    --c-card-light:#fafafa; --c-card-light-2:#f7f7f8; --c-card-light-3:#f8f8f8;
    /* 强调色 */
    --c-accent:#2563eb; --c-accent-hover:#1d4ed8; --c-accent-bg:#eff6ff; --c-accent-border:#bfdbfe;
    --c-accent-row-sel:#f5f9ff; --c-on-accent:#ffffff;
    /* 文字 */
    --c-text-main:#1a1a1a; --c-text-2:#3f3f46; --c-text-secondary:#52525b; --c-text-3:#6a6a71;
    --c-text-muted:#a1a1aa; --c-text-placeholder:#a4a4ab; --c-prose:#303036;
    /* 描边 */
    --c-border:#e5e5e5; --c-border-2:#e8e8e8; --c-border-3:#ededed; --c-border-soft:#efeff0;
    --c-border-input:#dcdcdf; --c-border-btn:#dcdcdf; --c-divider:#e8e8e8;
    /* 交互态 */
    --c-row-hover:#f4f4f5; --c-row-hover-2:#f6f6f7; --c-row-active-bg:#ececee;
    --c-icon-btn-hover:#efeff0; --c-tab-container:#f0f0f1; --c-badge-bg:#f0f0f1;
    /* 语义色 */
    --c-success-text:#16a34a; --c-success-bg:#f0fdf4; --c-success-border:#bbf7d0;
    --c-warn-text:#b45309; --c-warn-bg:#fffbeb; --c-warn-border:#fde68a;
    --c-danger-text:#dc2626; --c-danger-bg:#fef2f2; --c-danger-border:#fecaca;
    --c-dot-ok:#2fbf83; --c-dot-warn:#d9a406; --c-dot-idle:#d4d4d8;
    /* 圆角 */
    --r-btn-sm:6px; --r-btn:8px; --r-card-sm:10px; --r-card:12px; --r-dock:16px; --r-pill:999px;
    /* 阴影 */
    --sh-card:0 1px 2px rgba(17,17,19,.05); --sh-card-soft:0 1px 2px rgba(17,17,19,.04);
    --sh-card-hover:0 4px 16px rgba(17,17,19,.08); --sh-dock:0 4px 20px rgba(17,17,19,.08);
    --sh-modal:0 18px 50px rgba(17,17,19,.2); --sh-btn:0 1px 2px rgba(37,99,235,.28);
    /* 动效 */
    --t-fast:.12s; --t-med:.2s; --t-slow:.32s; --ease-out:cubic-bezier(.22,.61,.36,1);
    /* 字体与字号 */
    --font-ui:"Segoe UI Variable Text","Segoe UI","Noto Sans SC","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;
    --font-mono:"Cascadia Mono","SFMono-Regular",Consolas,"Liberation Mono",monospace;
    --fs-body:14px; --fs-ui-title:16px; --fs-ui-body:14px; --fs-ui-label:13px; --fs-ui-caption:12px;
    /* 尺寸 */
    --h-header:50px; --w-left:284px; --w-right:264px; --content-max:960px;
    --c-scrollbar:rgba(24,24,27,.16); --c-scrollbar-hover:rgba(24,24,27,.3);

    /* 兼容旧类名的别名（旧样式大量引用这些变量，映射到新令牌即可整体换肤） */
    --line:var(--c-border); --ink:var(--c-text-main); --sub:var(--c-text-secondary);
    --bg:var(--c-app-bg); --panel:var(--c-center-bg); --brand:var(--c-accent); --brand-weak:var(--c-accent-bg);
  }
  * { box-sizing:border-box; }
  html, body { height:100%; }
  body { margin:0; background:var(--c-app-bg); color:var(--c-text-main);
    font:var(--fs-ui-body)/1.7 var(--font-ui); -webkit-font-smoothing:antialiased; }
  button { font:inherit; cursor:pointer; }
  a { color:var(--c-accent); text-decoration:none; }
  a:hover { color:var(--c-accent-hover); }
  ::selection { background:var(--c-accent-bg); }
  :focus-visible { outline:2px solid var(--c-accent); outline-offset:1px; border-radius:var(--r-btn-sm); }
  ::-webkit-scrollbar { width:10px; height:10px; }
  ::-webkit-scrollbar-thumb { background:var(--c-scrollbar); border-radius:var(--r-pill);
    border:2px solid transparent; background-clip:content-box; }
  ::-webkit-scrollbar-thumb:hover { background:var(--c-scrollbar-hover); background-clip:content-box; }
  ::-webkit-scrollbar-track { background:transparent; }

  .app { display:flex; height:100vh; overflow:hidden; background:var(--c-app-bg); }

  /* ---------- 左栏：项目列表 ---------- */
  .rail { width:var(--w-left); flex:none; background:var(--c-left-bg); border-right:1px solid var(--c-border);
    display:flex; flex-direction:column; }
  .rail__brand { padding:16px 16px 10px; font-size:var(--fs-ui-title); font-weight:600;
    letter-spacing:-.01em; color:var(--c-text-main); }
  .pcard-wrap { position:relative; }
  .pcard__del { position:absolute; right:8px; bottom:6px; margin:0; opacity:0; transition:opacity .15s; }
  .pcard-wrap:hover .pcard__del, .pcard__del:focus-within { opacity:1; }
  .pcard__del button { font:inherit; font-size:11.5px; padding:1px 7px; border-radius:6px;
    border:1px solid #f0d5d2; background:#fff; color:#b42318; cursor:pointer; }
  .pcard__del button:hover { background:#fdf3f2; }
  @media (hover:none) { .pcard__del { opacity:1; } }
  .rail__brand .sub { display:block; font-weight:400; font-size:var(--fs-ui-caption);
    color:var(--c-text-muted); margin-top:2px; letter-spacing:0; }
  /* 与小说侧标题栏的「文档工作台」胶囊对称：来回切换只点一下 */
  .rail__switch { display:inline-flex; align-items:center; gap:5px; margin-top:9px;
    padding:4px 12px; border-radius:999px; background:#eef3ff; border:1px solid #cdd9f5;
    color:#1d4ed8; font-size:12.5px; font-weight:500; text-decoration:none; }
  .rail__switch:hover { filter:brightness(.96); }
  .rail__new { margin:4px 12px 10px; display:flex; align-items:center; justify-content:center; gap:6px;
    padding:9px 0; border-radius:var(--r-btn); background:var(--c-accent); color:var(--c-on-accent);
    font-weight:600; font-size:var(--fs-ui-label); box-shadow:var(--sh-btn);
    transition:background var(--t-fast) var(--ease-out); }
  .rail__new:hover { background:var(--c-accent-hover); color:var(--c-on-accent); }
  .rail__sect { padding:10px 16px 4px; font-size:11px; font-weight:600; color:var(--c-text-muted);
    letter-spacing:.06em; text-transform:uppercase; }
  .rail__list { flex:1; overflow-y:auto; padding:0 8px 10px; }
  .pcard { display:block; width:100%; text-align:left; border:0; background:none;
    padding:8px 10px; border-radius:var(--r-btn); margin-bottom:2px; color:inherit;
    transition:background var(--t-fast) var(--ease-out); }
  .pcard:hover { background:var(--c-row-hover); }
  .pcard.is-active { background:var(--c-accent-bg); box-shadow:inset 0 0 0 1px var(--c-accent-border); }
  .pcard__top { display:flex; align-items:center; gap:7px; }
  .pcard__name { font-weight:600; font-size:var(--fs-ui-label); white-space:nowrap; overflow:hidden;
    text-overflow:ellipsis; flex:1; color:var(--c-text-main); }
  .pcard__sub { font-size:var(--fs-ui-caption); color:var(--c-text-muted); margin-top:2px; }
  .dot { width:7px; height:7px; border-radius:50%; flex:none; }
  .dot.ok { background:var(--c-dot-ok); } .dot.bad { background:var(--c-danger-text); }
  .dot.warn { background:var(--c-dot-warn); } .dot.mute { background:var(--c-dot-idle); }
  .rail__foot { border-top:1px solid var(--c-border); padding:10px 14px; display:flex;
    flex-direction:column; gap:2px; }
  .rail__foot a { color:var(--c-text-secondary); font-size:var(--fs-ui-caption); padding:4px 0;
    border-radius:var(--r-btn-sm); transition:color var(--t-fast) var(--ease-out); }
  .rail__foot a:hover { color:var(--c-text-main); }

  /* ---------- 中栏：工作区 ---------- */
  .work { flex:1; min-width:0; display:flex; flex-direction:column; background:var(--c-center-bg); }
  .work__head { flex:none; min-height:var(--h-header); display:flex; align-items:center; gap:10px;
    flex-wrap:wrap; padding:8px 20px; background:var(--c-topbar-bg);
    border-bottom:1px solid var(--c-border); position:sticky; top:0; z-index:20; }
  .work__title { font-size:var(--fs-ui-title); font-weight:600; letter-spacing:-.01em; }
  .work__meta { font-size:var(--fs-ui-caption); color:var(--c-text-muted); }
  .work__acts { margin-left:auto; display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  .btn { border:1px solid var(--c-border-btn); background:var(--c-center-bg); border-radius:var(--r-btn);
    padding:5px 12px; font-size:var(--fs-ui-label); color:var(--c-text-2);
    transition:background var(--t-fast) var(--ease-out), border-color var(--t-fast) var(--ease-out); }
  .btn:hover { background:var(--c-row-hover); border-color:var(--c-border-input); }
  .btn--primary { background:var(--c-accent); border-color:var(--c-accent); color:var(--c-on-accent);
    font-weight:600; box-shadow:var(--sh-btn); }
  .btn--primary:hover { background:var(--c-accent-hover); border-color:var(--c-accent-hover); }
  .btn--danger { color:var(--c-danger-text); border-color:var(--c-danger-border); }
  .btn--danger:hover { background:var(--c-danger-bg); }
  .btn--sm { padding:3px 9px; font-size:var(--fs-ui-caption); border-radius:var(--r-btn-sm); }

  .banner { margin:10px 20px 0; padding:9px 12px; border-radius:var(--r-btn);
    font-size:var(--fs-ui-caption); border:1px solid transparent; }
  .banner.ok { background:var(--c-success-bg); color:var(--c-success-text); border-color:var(--c-success-border); }
  .banner.bad { background:var(--c-danger-bg); color:var(--c-danger-text); border-color:var(--c-danger-border); }

  .docbody { flex:1; overflow-y:auto; padding:28px 36px 56px; }
  .docbody__inner { max-width:var(--content-max); margin:0 auto; }
  .sec__brief { color:var(--c-text-secondary); font-size:var(--fs-ui-caption);
    background:var(--c-card-light-2); border:1px solid var(--c-border-3);
    border-radius:var(--r-card-sm); padding:9px 12px; margin:0 0 14px; }
  /* 正文预览用项目自己的版式变量（字体/字号/行距来自蒸馏或手改的规格）——
     不接变量的话，页面上永远是 15px 无衬线，作者看不出「蒸馏出的字体」到底生效没有。 */
  .sec__text { white-space:pre-wrap; word-break:break-word; color:var(--c-prose);
    font-family:var(--doc-body-font, inherit); font-size:var(--doc-body-size, 15px);
    line-height:var(--doc-line-height, 1.95); }
  .sec__text.is-empty { color:var(--c-text-placeholder); }
  .sec__text textarea { width:100%; min-height:320px; border:1px solid var(--c-border-input);
    border-radius:var(--r-card-sm); padding:14px; font:13px/1.9 var(--font-mono);
    background:var(--c-center-bg); color:var(--c-text-main); }
  .sec__nav { display:flex; justify-content:space-between; margin-top:26px; }
  .mdtable { width:100%; border-collapse:collapse; margin:12px 0; font-size:13px; }
  .mdtable th { background:var(--c-card-light-2); text-align:left; padding:7px 10px;
    border:1px solid var(--c-border); font-weight:600; }
  .mdtable td { padding:7px 10px; border:1px solid var(--c-border); }
  .mdh { margin:18px 0 8px; font-size:16px; font-weight:600; letter-spacing:-.01em; }
  .mdpre { background:#1f2430; color:#dce3ed; padding:12px 14px; border-radius:var(--r-card-sm);
    overflow-x:auto; font:12px/1.7 var(--font-mono); }
  .mdpre code { background:none; color:inherit; padding:0; }
  .mdc { background:var(--c-tab-container); border-radius:4px; padding:1px 5px;
    font-family:var(--font-mono); font-size:12px; }
  .mdlist { padding-left:22px; }
  .mdquote { border-left:3px solid var(--c-accent-border); margin:10px 0; padding:4px 12px;
    color:var(--c-text-secondary); background:var(--c-card-light-2); border-radius:0 var(--r-btn-sm) var(--r-btn-sm) 0; }
  .mdhr { border:0; border-top:1px solid var(--c-border); margin:16px 0; }

  /* ---------- AI 共创：对话线程 ---------- */
  .chatthread { display:flex; flex-direction:column; gap:10px; margin:0 0 10px; }
  .chatmsg { display:flex; }
  .chatmsg--me { justify-content:flex-end; }
  .chatmsg--ai { justify-content:flex-start; }
  .chatmsg__bubble { max-width:82%; padding:9px 13px; border-radius:var(--r-card);
    font-size:var(--fs-ui-body); white-space:pre-wrap; word-break:break-word; }
  .chatmsg--ai .chatmsg__bubble { background:var(--c-card-light-2); border:1px solid var(--c-border-3);
    border-top-left-radius:4px; }
  .chatmsg--me .chatmsg__bubble { background:var(--c-accent-bg); border:1px solid var(--c-accent-border);
    border-top-right-radius:4px; }
  .chatmsg__note { margin-top:7px; padding-top:6px; border-top:1px dashed var(--c-border-3);
    font-size:12px; color:#a1231f; }
  .chatmsg__opts { display:flex; flex-wrap:wrap; gap:6px; margin-top:9px; }
  .chatmsg__opts form { display:contents; }
  .dirbtn { font:inherit; font-size:13px; padding:5px 11px; border-radius:999px; cursor:pointer;
    background:var(--c-card-light-2); border:1px solid var(--c-accent-border); color:var(--c-text-main); }
  .dirbtn:hover { background:var(--c-accent-bg); }
  .dirbtn::before { content:''; color:var(--c-accent); }
  /* 推荐项：作者不表态时最该点的那个，必须一眼看得出来 */
  .dirbtn--primary { background:var(--c-accent); border-color:var(--c-accent); color:#fff; font-weight:600; }
  .dirbtn--primary:hover { filter:brightness(.94); background:var(--c-accent); }
  .dirbtn--primary::before { content:''; }
  .chatmsg__next { font-size:12px; color:var(--c-sub); margin-top:9px; }
  /* 追问：AI 反过来问作者。与「下一步」视觉上必须分开——
     一个是「我建议你这么做」，一个是「我需要你告诉我」，混在一起作者会以为是同一件事。 */
  .chatmsg__ask { margin-top:10px; padding-top:9px; border-top:1px dashed var(--c-border-3); }
  .askq { margin-top:8px; }
  .askq:first-child { margin-top:0; }
  .askq__text { font-size:13px; font-weight:600; color:#1d4ed8; line-height:1.6; }
  .askq__opts { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
  .askq__opts form { display:contents; }
  /* 问句下的选项用虚线框，和「下一步」的实线圆角按钮区分开：
     前者是回答问题，后者是发起动作，按错了观感完全不同。 */
  .askq__opts .dirbtn { border-style:dashed; border-color:#bcd0f5; }
  .plancard { background:#fbfcfe; border:1px solid var(--c-accent-border); border-radius:12px; padding:12px 14px; }
  .plancard__head { font-size:13px; font-weight:600; margin-bottom:6px; }
  .plancard__body { white-space:pre-wrap; font-size:13px; line-height:1.75; }
  .plancard__acts { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; align-items:center; }

  /* ---------- 底部输入条（仿主界面对话坞） ---------- */
  .composer { flex:none; margin:0 auto 16px; width:min(760px, calc(100% - 40px));
    background:var(--c-center-bg); border:1px solid var(--c-border); border-radius:var(--r-dock);
    padding:12px 14px 8px; box-shadow:var(--sh-dock); }
  .composer textarea { width:100%; border:0; outline:none; resize:none; font:inherit;
    min-height:44px; max-height:160px; background:none; color:var(--c-text-main); }
  .composer textarea::placeholder { color:var(--c-text-placeholder); }
  .composer input[type=text] { width:100%; border:0; outline:none; font:inherit; font-weight:600;
    background:none; color:var(--c-text-main); }
  .composer input[type=text]::placeholder { font-weight:400; color:var(--c-text-placeholder); }
  .composer__acts { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:4px; }
  .composer__hint { color:var(--c-text-muted); font-size:var(--fs-ui-caption); }
  .composer__send { margin-left:auto; display:flex; align-items:center; gap:8px; }
  .sendbtn { width:32px; height:32px; border-radius:50%; background:var(--c-accent);
    color:var(--c-on-accent); border:0; font-size:15px; line-height:1; flex:none;
    display:inline-flex; align-items:center; justify-content:center; box-shadow:var(--sh-btn);
    transition:background var(--t-fast) var(--ease-out); }
  .sendbtn:hover { background:var(--c-accent-hover); }

  /* 模式胶囊（仿主界面分段控件：灰底 + 白色选中块） */
  .pillgroup { display:inline-flex; background:var(--c-tab-container); border-radius:var(--r-pill);
    padding:3px; gap:2px; }
  .pill { border:0; background:none; border-radius:var(--r-pill); padding:4px 12px;
    font-size:var(--fs-ui-caption); color:var(--c-text-secondary); white-space:nowrap;
    transition:background var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out); }
  .pill:hover { color:var(--c-text-main); }
  .pill.is-on { background:var(--c-center-bg); color:var(--c-text-main); font-weight:600;
    box-shadow:0 1px 3px rgba(17,17,19,.12); }
  .pillgroup--static .pill { cursor:default; }
  form.inline { display:inline; }

  /* 下拉菜单（技能勾选 / 模板 / 更多操作） */
  .menu { position:relative; }
  .menu__btn { border:1px solid var(--c-border); background:var(--c-center-bg);
    border-radius:var(--r-pill); padding:4px 10px; font-size:var(--fs-ui-caption);
    color:var(--c-text-secondary); list-style:none; transition:background var(--t-fast) var(--ease-out); }
  .menu__btn:hover { background:var(--c-row-hover); }
  .menu__btn::-webkit-details-marker { display:none; }
  .menu[open] .menu__btn { background:var(--c-row-hover); }
  .menu--left .menu__panel { left:0; right:auto; }
  .menu__panel { position:absolute; bottom:calc(100% + 8px); right:0; background:var(--c-center-bg);
    border:1px solid var(--c-border); border-radius:var(--r-card); min-width:200px; padding:6px;
    box-shadow:var(--sh-card-hover); z-index:30; }
  .menu__panel--wide { min-width:360px; }
  .menu__panel--scroll { max-height:320px; overflow-y:auto; }
  .menu__panel textarea { min-height:90px; margin-bottom:8px; }
  .menu__panel button, .menu__panel a { display:block; width:100%; text-align:left; border:0;
    background:none; padding:8px 10px; border-radius:var(--r-btn); font-size:var(--fs-ui-caption);
    color:var(--c-text-main); transition:background var(--t-fast) var(--ease-out); }
  .menu__panel button:hover, .menu__panel a:hover { background:var(--c-row-hover); }
  .menu__panel .danger { color:var(--c-danger-text); }
  .menu__panel hr { border:0; border-top:1px solid var(--c-border); margin:4px 0; }
  .menu__group { padding:6px 8px 2px; font-size:10.5px; font-weight:600; color:var(--c-text-muted);
    letter-spacing:.06em; text-transform:uppercase; }
  .menu__item { display:flex; align-items:center; gap:7px; padding:6px 8px; border-radius:var(--r-btn-sm);
    font-size:var(--fs-ui-caption); cursor:pointer; transition:background var(--t-fast) var(--ease-out); }
  .menu__item:hover { background:var(--c-row-hover); }
  .menu__item input { accent-color:var(--c-accent); }
  .menu__item.is-disabled span { color:var(--c-text-muted); }
  /* 模型胶囊：显示当前渠道模型，点开切换 */
  .modelchip { display:inline-flex; align-items:center; gap:6px; border:1px solid var(--c-border);
    background:var(--c-center-bg); border-radius:var(--r-pill); padding:4px 10px;
    font-size:var(--fs-ui-caption); color:var(--c-text-2); cursor:pointer; list-style:none;
    max-width:220px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
    transition:background var(--t-fast) var(--ease-out), border-color var(--t-fast) var(--ease-out); }
  .modelchip::-webkit-details-marker { display:none; }
  .modelchip:hover { background:var(--c-row-hover); border-color:var(--c-border-input); }
  .modelchip__dot { width:6px; height:6px; border-radius:50%; background:var(--c-dot-ok); flex:none; }
  .modelchip--empty { color:var(--c-danger-text); border-color:var(--c-danger-border);
    background:var(--c-danger-bg); }
  .modelchip--empty .modelchip__dot { background:var(--c-danger-text); }
  .modelchip__panel { min-width:260px; padding:6px; }
  .modelitem { display:flex; flex-direction:column; align-items:flex-start; gap:1px;
    width:100%; text-align:left; border:0; background:none; padding:7px 10px;
    border-radius:var(--r-btn); cursor:pointer; }
  .modelitem:hover { background:var(--c-row-hover); }
  .modelitem.is-on { background:var(--c-accent-bg); }
  .modelitem__name { font-size:var(--fs-ui-label); font-weight:600; color:var(--c-text-main);
    max-width:230px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .modelitem.is-on .modelitem__name { color:var(--c-accent); }
  .modelitem__meta { font-size:11px; color:var(--c-text-muted); }
  .modelchip__note { padding:6px 10px 2px; font-size:11px; color:var(--c-text-muted); }
  .pill-select { border:1px solid var(--c-border); border-radius:var(--r-pill); padding:4px 9px;
    font-size:var(--fs-ui-caption); background:var(--c-center-bg); color:var(--c-text-main);
    max-width:150px; }

  /* ---------- 「新建文档」弹窗 ---------- */
  .cmodal { position:fixed; inset:0; z-index:2147482000; display:flex; align-items:center;
    justify-content:center; }
  .cmodal__backdrop { position:absolute; inset:0; background:rgba(24,24,27,.32); }
  .cmodal__card { position:relative; width:min(580px, calc(100% - 32px));
    max-height:calc(100vh - 60px); overflow-y:auto; background:var(--c-center-bg);
    border-radius:var(--r-dock); box-shadow:var(--sh-modal); }
  .cmodal__head { display:flex; align-items:center; gap:10px; padding:18px 20px 10px; }
  .cmodal__icon { width:30px; height:30px; border-radius:var(--r-btn); background:var(--c-accent-bg);
    color:var(--c-accent); display:inline-flex; align-items:center; justify-content:center; }
  .cmodal__head b { font-size:var(--fs-ui-title); font-weight:600; flex:1; }
  .cmodal__x { border:0; background:none; font-size:18px; color:var(--c-text-muted); padding:2px 6px;
    border-radius:var(--r-btn-sm); }
  .cmodal__x:hover { background:var(--c-row-hover); color:var(--c-text-main); }
  .cmodal__tabs { display:flex; margin:4px 20px 0; background:var(--c-tab-container);
    border-radius:var(--r-card-sm); padding:3px; gap:3px; }
  .cmodal__tab { flex:1; border:0; background:none; border-radius:var(--r-btn); padding:7px 0;
    font-size:var(--fs-ui-caption); color:var(--c-text-secondary);
    transition:background var(--t-fast) var(--ease-out), color var(--t-fast) var(--ease-out); }
  .cmodal__tab:hover { color:var(--c-text-main); }
  .cmodal__tab.is-on { background:var(--c-center-bg); color:var(--c-text-main); font-weight:600;
    box-shadow:0 1px 3px rgba(17,17,19,.12); }
  .cmodal__body { padding:6px 20px 0; }
  .cmodal__label { font-weight:600; font-size:var(--fs-ui-label); margin:14px 0 5px;
    color:var(--c-text-main); }
  .cmodal__label .cmodal__opt, .cmodal__opt { font-weight:400; color:var(--c-text-muted);
    font-size:var(--fs-ui-caption); }
  .cmodal__body textarea, .cmodal__body input[type=text], .cmodal__body select {
    width:100%; font:inherit; padding:9px 11px; border:1px solid var(--c-border-input);
    border-radius:var(--r-card-sm); background:var(--c-center-bg); color:var(--c-text-main);
    transition:border-color var(--t-fast) var(--ease-out), box-shadow var(--t-fast) var(--ease-out); }
  .cmodal__body textarea:focus, .cmodal__body input[type=text]:focus, .cmodal__body select:focus {
    outline:none; border-color:var(--c-accent); box-shadow:0 0 0 3px var(--c-accent-bg); }
  .cmodal__body textarea { min-height:88px; resize:vertical; }
  .cmodal__body textarea.code { font-family:var(--font-mono); font-size:12px; }
  .cmodal__hint { color:var(--c-text-muted); font-size:var(--fs-ui-caption); margin:5px 0 8px; }
  .cmodal__uprow { font-size:var(--fs-ui-caption); color:var(--c-text-secondary); margin:8px 0 4px;
    display:flex; align-items:center; gap:8px; }
  .cmodal__uprow input[type=file] { font-size:var(--fs-ui-caption); }
  .cmodal__fold summary { cursor:pointer; font-size:var(--fs-ui-caption); padding:9px 12px;
    border:1px solid var(--c-border); border-radius:var(--r-card-sm); list-style:none;
    color:var(--c-text-main); display:flex; justify-content:space-between; align-items:center;
    transition:background var(--t-fast) var(--ease-out); }
  .cmodal__fold summary:hover { background:var(--c-row-hover); }
  .cmodal__fold summary::-webkit-details-marker { display:none; }
  .cmodal__fold[open] summary { margin-bottom:4px; }
  .cmodal__fold label { font-weight:400; font-size:var(--fs-ui-caption);
    color:var(--c-text-muted); margin:6px 0 3px; }
  .cmodal__check { display:flex; align-items:center; gap:8px; font-size:var(--fs-ui-caption);
    border:1px solid var(--c-border); border-radius:var(--r-card-sm); padding:9px 12px;
    margin:12px 0 4px; cursor:pointer; transition:background var(--t-fast) var(--ease-out); }
  .cmodal__check:hover { background:var(--c-row-hover); }
  .cmodal__check input { accent-color:var(--c-accent); }
  .cmodal__foot { display:flex; align-items:center; justify-content:space-between;
    padding:14px 20px 18px; }
  .cmodal__foot .btn { padding:7px 18px; }

  /* ---------- 右栏：目录树 ---------- */
  .tree { width:var(--w-right); flex:none; background:var(--c-left-bg);
    border-left:1px solid var(--c-border); display:flex; flex-direction:column; }
  .tree__sect { padding:14px 16px 4px; font-size:11px; font-weight:600; color:var(--c-text-muted);
    letter-spacing:.06em; text-transform:uppercase; }
  .tree__list { flex:1; overflow-y:auto; padding:0 8px 10px; }
  .trow { display:flex; align-items:center; gap:7px; width:100%; text-align:left; border:0;
    background:none; padding:6px 9px; border-radius:var(--r-btn); font-size:var(--fs-ui-caption);
    color:var(--c-text-secondary); transition:background var(--t-fast) var(--ease-out); }
  .trow:hover { background:var(--c-row-hover); color:var(--c-text-main); }
  .trow.is-active { background:var(--c-accent-bg); color:var(--c-accent); font-weight:600;
    box-shadow:inset 0 0 0 1px var(--c-accent-border); }
  .trow__no { color:var(--c-text-muted); font-variant-numeric:tabular-nums; flex:none; }
  .trow.is-active .trow__no { color:var(--c-accent); }
  .trow__name { flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  /* 目录层级：二级/三级小节缩进 + 降一档字号，结构一眼可见 */
  .trow--l2 { margin-left:14px; width:calc(100% - 14px); font-size:calc(var(--fs-ui-caption) - 0.5px); }
  .trow--l3 { margin-left:28px; width:calc(100% - 28px); font-size:calc(var(--fs-ui-caption) - 1px); }
  .trow--l2 .trow__name, .trow--l3 .trow__name { color:var(--c-text-3); }
  /* 版式卡：一行一项，读起来像「规格表」而不是表单 */
  .layoutspec { display:flex; flex-direction:column; gap:6px; margin:10px 0 12px; }
  .layoutspec__row { display:flex; gap:8px; align-items:baseline; font-size:var(--fs-ui-caption);
    color:var(--c-text-secondary); }
  .layoutspec__k { flex:none; width:56px; color:var(--c-text-muted); }
  .layoutspec__v { flex:1; color:var(--c-text-main); }
  .layoutgrid { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:8px; }
  .layoutgrid label { display:block; font-weight:600; font-size:11px; margin-bottom:3px; color:var(--c-text-3); }
  .layoutgrid input, .layoutgrid select { width:100%; font:inherit; font-size:12px; padding:5px 8px;
    border:1px solid var(--c-border-input); border-radius:var(--r-btn-sm); background:#fff; }
  .tree__info { border-top:1px solid var(--c-border); padding:12px 16px;
    font-size:var(--fs-ui-caption); color:var(--c-text-secondary); max-height:180px;
    overflow-y:auto; white-space:pre-wrap; }

  /* ---------- 空态 hero ---------- */
  .hero { text-align:center; margin-top:14vh; margin-bottom:22px; }
  .hero__icon-unused { width:72px; height:72px; border-radius:20px; margin:0 auto 16px;
    background:linear-gradient(135deg, #3b82f6, #1d4ed8); color:#fff; font-size:32px;
    display:flex; align-items:center; justify-content:center;
    box-shadow:0 10px 24px rgba(37,99,235,.28); }
  .hero__title { font-size:19px; font-weight:600; letter-spacing:-.01em; }
  .hero__sub { color:var(--c-text-secondary); font-size:var(--fs-ui-caption); margin-top:6px; }
  .herozone { flex:1 1 auto; display:flex; flex-direction:column; justify-content:center;
    align-items:center; overflow-y:auto; }

  /* ---------- 折叠卡片（模板蒸馏 / 大纲 / 各类工具卡） ---------- */
  .distillcard, .outlinecard { background:var(--c-center-bg); border:1px solid var(--c-border);
    border-radius:var(--r-card); padding:12px 14px; box-shadow:var(--sh-card-soft); }
  .distillcard { margin-top:14px; }
  .outlinecard { margin-bottom:14px; }
  /* 下一步：共创每走完一步都要把「接下来做什么」摆在眼前，别让作者自己找按钮 */
  .nextstepbar { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin:0 0 12px;
    padding:10px 12px; border:1px solid var(--c-accent-border); background:#f7f9ff; border-radius:10px; }
  .nextstepbar .lead { font-size:13px; }
  .nextstepbar .lead b { font-weight:600; }
  .nextstepbar .acts { margin-left:auto; display:flex; gap:8px; flex-wrap:wrap; }
  /* 一步一屏：顶部进度条 */
  .stepbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin:0 0 14px; }
  .stepbar__item { display:inline-flex; align-items:center; gap:6px; font-size:12.5px; color:var(--c-sub);
    padding:4px 11px; border-radius:999px; border:1px solid var(--c-line); background:var(--c-card-light-2); }
  .stepbar__item b { display:inline-grid; place-items:center; width:17px; height:17px; border-radius:50%;
    background:var(--c-line); color:var(--c-sub); font-size:11px; font-weight:600; }
  .stepbar__item.is-done { color:var(--c-text-main); }
  .stepbar__item.is-done b { background:#d8f0e2; color:#0f6e56; }
  .stepbar__item.is-now { color:#1d4ed8; border-color:var(--c-accent-border); background:var(--c-accent-bg); font-weight:600; }
  .stepbar__item.is-now b { background:var(--c-accent); color:#fff; }
  .stepbar__sep { color:var(--c-sub); font-size:12px; }
  .prepcard, .checkcard { margin-bottom:14px; }
  .distillcard summary, .outlinecard summary { cursor:pointer; font-weight:600;
    font-size:var(--fs-ui-label); list-style:none; color:var(--c-text-main);
    display:flex; align-items:center; gap:8px; }
  .distillcard summary::-webkit-details-marker,
  .outlinecard summary::-webkit-details-marker { display:none; }
  .distillcard summary::after, .outlinecard summary::after {
    content:"›"; margin-left:auto; color:var(--c-text-muted); font-size:15px;
    transition:transform var(--t-med) var(--ease-out); }
  .distillcard[open] summary::after, .outlinecard[open] summary::after { transform:rotate(90deg); }
  .outlinecard[open] summary { margin-bottom:6px; }
  .distillcard .lead { color:var(--c-text-secondary); font-size:var(--fs-ui-caption);
    margin:4px 0 8px; }
  .distillcard label, .outlinecard label { display:block; font-weight:600; font-size:12px;
    margin:8px 0 3px; color:var(--c-text-2); }
  /* 卡片内的表单控件统一成同一套外观（输入框、下拉、数字框、文件框） */
  .distillcard input[type=text], .distillcard input[type=number], .distillcard select,
  .distillcard textarea, .outlinecard input[type=text], .outlinecard input[type=number],
  .outlinecard select, .outlinecard textarea, .dataset input[type=text],
  .dataset select, .preset input[type=number], .preset select { width:100%; font:inherit;
    font-size:var(--fs-ui-label); padding:7px 9px; border:1px solid var(--c-border-input);
    border-radius:var(--r-btn); background:var(--c-center-bg); color:var(--c-text-main);
    transition:border-color var(--t-fast) var(--ease-out), box-shadow var(--t-fast) var(--ease-out); }
  .distillcard input[type=text]:focus, .distillcard input[type=number]:focus, .distillcard select:focus,
  .distillcard textarea:focus, .outlinecard input[type=text]:focus,
  .outlinecard input[type=number]:focus, .outlinecard select:focus, .outlinecard textarea:focus,
  .dataset input[type=text]:focus, .dataset select:focus,
  .preset input[type=number]:focus, .preset select:focus { outline:none;
    border-color:var(--c-accent); box-shadow:0 0 0 3px var(--c-accent-bg); }
  .outlinecard input[type=file], .distillcard input[type=file] { font-size:var(--fs-ui-caption);
    color:var(--c-text-secondary); }
  .outlinecard select[multiple] { padding:4px; min-height:64px; }
  .outlinecard input::placeholder, .distillcard input::placeholder,
  .outlinecard textarea::placeholder { color:var(--c-text-placeholder); }
  .distillcard textarea, .outlinecard textarea { min-height:90px; resize:vertical; }
  .distillcard textarea.code, .outlinecard textarea.code { font-family:var(--font-mono); font-size:12px; }
  .distillcard input[type=file] { font-size:var(--fs-ui-caption); }
  .tplrow { display:flex; align-items:center; gap:8px; padding:6px 8px; border-radius:var(--r-btn);
    font-size:var(--fs-ui-caption); transition:background var(--t-fast) var(--ease-out); }
  .tplrow:hover { background:var(--c-row-hover); }
  .tplrow__name { flex:1; font-weight:600; }
  .tplrow__meta { color:var(--c-text-muted); font-size:var(--fs-ui-caption); }
  .distillresult { background:var(--c-card-light-2); border:1px solid var(--c-border-3);
    border-radius:var(--r-btn); padding:10px 12px; font-size:var(--fs-ui-caption);
    white-space:pre-wrap; margin:8px 0; color:var(--c-text-2); }
  .outlinecard .actions { margin-top:8px; }

  /* 通用行布局与清单（写作要点 / 素材 / 体检卡共用） */
  .row { display:flex; gap:10px; flex-wrap:wrap; }
  .row > * { flex:1 1 160px; min-width:0; }
  .actions { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-top:10px; }
  ul.q { margin:6px 0 0; padding-left:18px; font-size:var(--fs-ui-caption);
    color:var(--c-text-secondary); }
  ul.q li { margin:3px 0; }
  ul.q li.warn { color:var(--c-warn-text); }
  .matrow { display:flex; align-items:center; gap:8px; padding:5px 8px;
    border-radius:var(--r-btn); font-size:var(--fs-ui-caption);
    transition:background var(--t-fast) var(--ease-out); }
  .matrow:hover { background:var(--c-row-hover); }
  .matrow__name { flex:1; font-weight:600; overflow:hidden; text-overflow:ellipsis;
    white-space:nowrap; color:var(--c-text-main); }
  .matrow__key { color:var(--c-accent); font-weight:700; font-size:11px; flex:none;
    font-variant-numeric:tabular-nums; }
  .matrow__meta { color:var(--c-text-muted); font-size:11px; flex:none; }
  .matempty { color:var(--c-text-secondary); font-size:var(--fs-ui-caption); margin:6px 0 2px; }
  .matpreview { color:var(--c-text-muted); font-size:11px; }
  /* 空态卡片（未选中文档时） */
  .formcard { background:var(--c-center-bg); border:1px solid var(--c-border);
    border-radius:var(--r-card); padding:26px 22px; text-align:center;
    box-shadow:var(--sh-card-soft); color:var(--c-text-secondary); }
  .formcard h2 { margin:0; font-size:var(--fs-ui-title); font-weight:600; color:var(--c-text-main); }

  /* 质量工具条（评审 / 提问 / 计划 / 润色）与结果卡 */
  .qbar { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin:0 0 14px; }
  .qbar .inline { display:inline-flex; }
  .score { display:inline-block; min-width:34px; text-align:center; padding:1px 8px;
    border-radius:var(--r-pill); font-size:11px; font-weight:700; border:1px solid transparent; }
  .score--good { background:var(--c-success-bg); color:var(--c-success-text);
    border-color:var(--c-success-border); }
  .score--ok { background:var(--c-warn-bg); color:var(--c-warn-text); border-color:var(--c-warn-border); }
  .score--bad { background:var(--c-danger-bg); color:var(--c-danger-text);
    border-color:var(--c-danger-border); }
  .notice { margin:0 0 12px; padding:9px 12px; border-radius:var(--r-btn);
    font-size:var(--fs-ui-caption); background:var(--c-accent-bg); color:var(--c-accent-hover);
    border:1px solid var(--c-accent-border); }
  .notice--bad { background:var(--c-danger-bg); color:var(--c-danger-text);
    border-color:var(--c-danger-border); }
  .planlist, .planq { margin:6px 0 0; padding-left:18px; font-size:var(--fs-ui-caption);
    color:var(--c-text-2); }
  .planlist li, .planq li { margin:3px 0; }
  .planlist .work__meta { margin-left:4px; }

  /* ---------- 图表：内联 SVG + 题注 + 资料来源 ---------- */
  .fig { margin:20px 0 22px; }
  .fig__canvas { border:1px solid var(--c-border); border-radius:var(--r-card-sm);
    background:var(--c-center-bg); padding:10px 8px 6px; }
  .fig figcaption { margin-top:8px; text-align:center; font-size:var(--fs-ui-caption);
    font-weight:600; color:var(--c-text-main); }
  .fig__unit { font-weight:400; color:var(--c-text-muted); }
  .fig__note { margin-top:2px; text-align:center; font-size:11px; color:var(--c-text-muted); }
  .figs--warn { margin-top:6px; font-size:var(--fs-ui-caption); color:var(--c-warn-text); }

  /* ---------- 三线表：顶线、表头线、底线，无竖线 ---------- */
  .tbl3wrap { margin:18px 0 20px; }
  .tbl3__cap { text-align:center; font-size:var(--fs-ui-caption); font-weight:600;
    color:var(--c-text-main); margin-bottom:6px; }
  .tbl3 { width:100%; border-collapse:collapse; font-size:var(--fs-ui-caption); }
  .tbl3 th, .tbl3 td { padding:5px 8px; border:none; }
  .tbl3 thead th { border-top:1.5px solid var(--c-text-main);
    border-bottom:.75px solid var(--c-text-main); font-weight:600; }
  .tbl3 tbody tr:last-child td { border-bottom:1.5px solid var(--c-text-main); }
  .tbl3 tbody tr:hover td { background:var(--c-card-light); }
  .tbl3__note { margin-top:6px; font-size:11px; color:var(--c-text-secondary); line-height:1.6; }

  /* ---------- 数据表卡 ---------- */
  .dataset { border:1px solid var(--c-border); border-radius:var(--r-card-sm);
    padding:10px 12px; margin-top:10px; background:var(--c-card-light); }
  .dataset__head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .dataset__cols { margin:6px 0 8px; line-height:2; }
  .lit__finding { color:var(--c-text-2); font-size:var(--fs-ui-caption); margin:2px 0 6px 0; }
  .topic__thesis { margin:8px 0 10px; padding:9px 12px; border-radius:var(--r-btn);
    background:var(--c-card-light-2); border:1px solid var(--c-border-3);
    font-size:var(--fs-ui-label); color:var(--c-text-main); line-height:1.7; }
  .topic__thesis .work__meta { display:block; margin-bottom:2px; }
  .topic__thesis--empty { color:var(--c-warn-text); background:var(--c-warn-bg);
    border-color:var(--c-warn-border); font-size:var(--fs-ui-caption); }
  .diag { margin-top:10px; padding:10px 12px; border-radius:var(--r-card-sm);
    border:1px solid var(--c-border); background:var(--c-center-bg); }
  .diag--empty { border-style:dashed; background:transparent; }
  .diag__head { font-size:var(--fs-ui-label); font-weight:600; margin-bottom:4px; }
  .diag__redo { margin-top:8px; }
  .diag__redo summary { font-size:var(--fs-ui-caption); color:var(--c-text-secondary); cursor:pointer; }
  .preset { margin-top:10px; border-top:1px dashed var(--c-border); padding-top:8px; }
  .preset summary { font-size:var(--fs-ui-caption); cursor:pointer; color:var(--c-text-secondary); }

  /* ---------- 公式：MathML 原生渲染，编号右对齐 ---------- */
  .eq { display:flex; align-items:center; gap:10px; margin:14px 0 16px; }
  .eq__body { flex:1; text-align:center; overflow-x:auto; overflow-y:hidden; }
  .eq__body math { font-size:1.06em; }
  .eq__no { flex:none; color:var(--c-text-secondary); font-size:var(--fs-ui-caption);
    white-space:nowrap; }
  .sec__text math { font-size:1.04em; }
  .chk-inline { display:inline-flex; align-items:center; gap:4px; font-size:11px;
    color:var(--c-text-secondary); }
  .chk-inline input { margin:0; accent-color:var(--c-accent); }
  .qlist { margin:6px 0 0; padding:0; list-style:none; }
  .qlist li { margin:6px 0; font-size:var(--fs-ui-caption); }
  .qlist .need { color:var(--c-text-muted); font-size:11px; display:block; }

  @media (max-width:1100px) {
    .tree { display:none; }
    .docbody { padding:24px 28px 48px; }
  }
  @media (max-width:820px) {
    .rail { display:none; }
    .docbody { padding:20px 16px 40px; }
    .composer { width:calc(100% - 24px); }
  }
`;

module.exports = { DOCS_CSS };

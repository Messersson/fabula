'use strict';

// 导入已有稿件为文档项目。
//
// 为什么需要：文档工作台原来只能从零新建（写 brief 或套模板），
// 手上已经写了一半的 .md/.txt/.docx 草稿没有任何入口进来继续改——
// 而 docx-probe 明明已经能解析 .docx 的标题层级与正文。
//
// 规则：
//   - .md/.txt 按标题切分小节，正文进各节 content（直接标 done）；
//   - .docx 走 docx-probe 还原标题层级与文本（probeDocx 输出自带 # 标题）；
//   - 识别不出标题就整份作为一节「正文」，不丢内容；
//   - 导入后直接进工作台，可继续共创/评审/生成/导出 Word。

const statusPage = require('./status-page');
const docEngine = require('./doc-engine');
const docxProbe = require('./docx-probe');

const { escapeHtml, sendHtml, readForm } = statusPage;

const MAX_IMPORT_CHARS = 2_000_000;
const MAX_FORM_BYTES = 24 * 1024 * 1024; // docx base64 膨胀 4/3，留足余量

const MD_HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const CN_HEADING = /^(?:第[一二三四五六七八九十百千\d]+[章节部分篇]|[一二三四五六七八九十]+、)\s*(.+)$/;

function headingOf(line) {
  const raw = line.trim();
  const md = raw.match(MD_HEADING);
  if (md) return { level: Math.min(3, md[1].length), title: md[2].trim().slice(0, 120) };
  // 「（一）」按二级标题处理
  if (/^[（(][一二三四五六七八九十]+[）)]\s*\S/.test(raw) && raw.length <= 60) {
    return { level: 2, title: raw.replace(/^[（(][一二三四五六七八九十]+[）)]\s*/, '').trim().slice(0, 120) };
  }
  const cn = raw.match(CN_HEADING);
  if (cn && raw.length <= 60) return { level: 1, title: (cn[1] || raw).trim().slice(0, 120) };
  return null;
}

// 把整份文本切成小节：[{ title, level, content }]。
// 仅在确实存在多个标题时才按标题切——否则一份全是编号列表的稿件会被切得七零八落。
function splitManuscript(rawText) {
  const text = String(rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return [];
  const lines = text.split('\n');
  const marks = [];
  lines.forEach((line, index) => {
    const heading = headingOf(line);
    if (heading) marks.push({ index, ...heading });
  });
  // 中文序号误伤检查：只有 1 个标题且不是 markdown 标题时，不当结构切分。
  const mdCount = marks.filter((m) => /^#{1,3}\s/.test(lines[m.index].trim())).length;
  const useHeadings = mdCount > 0 || marks.length >= 2;
  if (!useHeadings) {
    return [{ title: '正文', level: 1, content: text }];
  }
  const sections = [];
  const preamble = lines.slice(0, marks[0].index).join('\n').trim();
  if (preamble) {
    sections.push({ title: '前言', level: 1, content: preamble });
  }
  marks.forEach((mark, position) => {
    const start = mark.index + 1;
    const end = position + 1 < marks.length ? marks[position + 1].index : lines.length;
    const content = lines.slice(start, end).join('\n').trim();
    sections.push({ title: mark.title, level: mark.level, content });
  });
  return sections;
}

// 从表单/文本导入。返回值：项目对象 + 导入统计。
function importManuscript({ title, docType = 'custom', mode = 'co', text = '', docxBase64 = '', fileName = '' }) {
  let sourceText = String(text || '');
  let fromDocx = false;
  if (!sourceText.trim() && docxBase64) {
    const buffer = Buffer.from(String(docxBase64), 'base64');
    const probed = docxProbe.probeDocx(buffer);
    sourceText = probed.text || '';
    fromDocx = true;
  }
  sourceText = sourceText.trim();
  if (!sourceText) throw new Error('没有可导入的内容：请粘贴正文或上传 .md / .txt / .docx 文件');
  if (sourceText.length > MAX_IMPORT_CHARS) {
    throw new Error(`稿件太长（${sourceText.length.toLocaleString('zh-CN')} 字），超过单次导入上限 ${MAX_IMPORT_CHARS.toLocaleString('zh-CN')} 字，请分卷导入`);
  }
  const sections = splitManuscript(sourceText);
  if (!sections.length) throw new Error('没有解析出任何内容');

  const baseTitle = String(title || '').trim()
    || String(fileName || '').replace(/\.[^.]+$/, '').trim()
    || sections[0].title
    || '导入的文档';
  // 用类型默认值校验 docType；不认识的回退到 custom
  const type = docEngine.docTypeOf(docType).key;
  const brief = sourceText.replace(/\s+/g, ' ').slice(0, 600);

  const project = docEngine.createProject({
    title: baseTitle.slice(0, 120),
    docType: type,
    mode: mode === 'auto' ? 'auto' : 'co',
    brief,
    sections: sections.map((section) => ({
      title: section.title,
      brief: '',
      level: section.level,
      // 导入稿的篇幅下限按实际字数给，避免后续生成/评审把它当成空节
      minChars: Math.max(120, Math.min(4000, section.content.length)),
    })),
  });

  let importedChars = 0;
  sections.forEach((section, index) => {
    if (!section.content) return;
    docEngine.saveSectionContent(project.id, index + 1, section.content, 'import');
    importedChars += section.content.length;
  });

  return {
    project: docEngine.getProject(project.id) || project,
    id: project.id,
    sections: sections.length,
    chars: importedChars,
    fromDocx,
  };
}

function renderImportPage({ csrf = '', notice = '', error = '', values = {} } = {}) {
  const types = Object.values(docEngine.DOC_TYPES)
    .map((type) => `<option value="${escapeHtml(type.key)}"${values.docType === type.key ? ' selected' : ''}>${escapeHtml(type.name)}</option>`)
    .join('');
  const banner = error
    ? `<div class="banner banner--bad">${escapeHtml(error)}</div>`
    : (notice ? `<div class="banner banner--ok">${escapeHtml(notice)}</div>` : '');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>导入已有稿件 · Fabula</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin:0; background:#fafafa; color:#1a1a1a;
    font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; }
  .wrap { max-width:820px; margin:0 auto; padding:32px 20px 60px; }
  .bar { display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; }
  h1 { font-size:20px; margin:0; }
  .back { color:#6b6b73; text-decoration:none; font-size:13px; }
  .back:hover { color:#1a1a1a; }
  .lead { color:#6b6b73; font-size:13px; margin:0 0 18px; }
  .card { background:#fff; border:1px solid #e6e6e8; border-radius:12px; padding:18px; }
  label { display:block; font-size:12.5px; color:#52525b; margin:10px 0 4px; }
  input[type="text"], select, textarea { width:100%; font:inherit; padding:8px 10px;
    border:1px solid #dcdcdf; border-radius:8px; background:#fff; }
  textarea { min-height:220px; resize:vertical; line-height:1.7; }
  .row { display:flex; gap:12px; flex-wrap:wrap; }
  .row > div { flex:1; min-width:160px; }
  .hint { font-size:12px; color:#6b6b73; margin-top:6px; }
  .banner { border-radius:10px; padding:10px 14px; font-size:13px; margin-bottom:14px; }
  .banner--bad { background:#fdf3f2; border:1px solid #f0cfcb; color:#7a1a14; }
  .banner--ok { background:#eef8f3; border:1px solid #bfe0d2; color:#0f6e56; }
  .actions { display:flex; align-items:center; gap:12px; margin-top:16px; }
  button { font:inherit; font-size:13px; padding:8px 18px; border-radius:999px; border:0;
    background:#2563eb; color:#fff; cursor:pointer; }
  button:hover { background:#1d4ed8; }
  #fileInfo { font-size:12px; color:#6b6b73; }
</style></head>
<body><div class="wrap">
<div class="bar"><h1>导入已有稿件</h1><a class="back" href="/docs">← 回到文档工作台</a></div>
<p class="lead">把已经写好的 .md / .txt / .docx 稿件导进来，按标题切成小节，直接接着写、评审、导出 Word。识别不出标题时整份作为一节「正文」保留，不丢内容。</p>
${banner}
<div class="card">
<form method="post" action="/docs/import" id="impForm" onsubmit="return impSubmit(this)">
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
  <input type="hidden" name="docxFile" id="impDocx" value="">
  <div class="row">
    <div><label>文档标题（留空用文件名/首标题）</label>
      <input type="text" name="title" value="${escapeHtml(values.title || '')}" placeholder="如：数字化转型调研报告"></div>
    <div><label>文档类型</label><select name="docType">${types}</select></div>
    <div><label>写作模式</label><select name="mode">
      <option value="co"${values.mode !== 'auto' ? ' selected' : ''}>AI 共创</option>
      <option value="auto"${values.mode === 'auto' ? ' selected' : ''}>AI 全托管</option>
    </select></div>
  </div>
  <label>上传文件（.md / .txt / .markdown / .docx，最大 15MB）</label>
  <input type="file" id="impFile" accept=".md,.txt,.markdown,.docx" onchange="impPick(this)">
  <div class="hint" id="fileInfo"></div>
  <label>或者直接粘贴正文（按标题如 <code># 一、背景</code> 切分小节）</label>
  <textarea name="text" id="impText" placeholder="# 一、项目背景&#10;正文内容……&#10;&#10;# 二、建设内容&#10;正文内容……">${escapeHtml(values.text || '')}</textarea>
  <div class="actions">
    <button type="submit">导入并进入工作台</button>
    <span class="hint">导入后的文档可以继续生成、评审、润色与导出 Word</span>
  </div>
</form>
</div>
</div>
<script>
  function impPick(input) {
    const file = input.files && input.files[0];
    const info = document.getElementById('fileInfo');
    const docxField = document.getElementById('impDocx');
    const textArea = document.getElementById('impText');
    docxField.value = '';
    if (!file) { info.textContent = ''; return; }
    const isDocx = /\\.docx$/i.test(file.name || '');
    if (isDocx) {
      if (file.size > 15 * 1024 * 1024) { alert('文件太大（上限 15MB）'); input.value = ''; return; }
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result || '');
        docxField.value = text.slice(text.indexOf(',') + 1);
        info.textContent = '已读取 ' + file.name + '（将解析标题层级与正文）';
      };
      reader.onerror = () => { alert('读取文件失败'); input.value = ''; };
      reader.readAsDataURL(file);
    } else {
      file.text().then((text) => {
        textArea.value = text;
        info.textContent = '已读取 ' + file.name + '（' + text.length.toLocaleString('zh-CN') + ' 字）';
      }).catch(() => alert('读取文件失败'));
    }
  }
  function impSubmit(form) {
    const text = document.getElementById('impText');
    const docx = document.getElementById('impDocx');
    if (!(docx && docx.value) && !(text && text.value.trim())) {
      alert('请粘贴正文或上传 .md / .txt / .docx 文件');
      return false;
    }
    const btn = form.querySelector('button[type="submit"]');
    if (btn) { btn.disabled = true; btn.textContent = '导入中…'; }
    return true;
  }
</script>
</body></html>`;
}

// 路由入口：/docs/import（GET 显示表单，POST 执行导入）。
async function handleImport(req, res, pathname, token) {
  if (pathname !== '/docs/import') return false;
  if (req.method === 'GET') {
    sendHtml(res, renderImportPage({ csrf: token }));
    return true;
  }
  if (req.method !== 'POST') return false;
  let form;
  try {
    form = await readForm(req, MAX_FORM_BYTES);
  } catch (error) {
    sendHtml(res, renderImportPage({ csrf: token, error: '请求体过大（上限 24MB）' }), 413);
    return true;
  }
  if (String(form.get('csrf') || '') !== String(token || '')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('bad csrf');
    return true;
  }
  try {
    const result = importManuscript({
      title: form.get('title'),
      docType: form.get('docType') || 'custom',
      mode: form.get('mode') || 'co',
      text: form.get('text') || '',
      docxBase64: form.get('docxFile') || '',
      fileName: form.get('fileName') || '',
    });
    res.writeHead(303, { Location: `/docs?id=${encodeURIComponent(result.id)}` });
    res.end();
    return true;
  } catch (error) {
    sendHtml(res, renderImportPage({
      csrf: token,
      error: error.message || '导入失败',
      values: { title: form.get('title') || '', docType: form.get('docType') || 'custom', text: form.get('text') || '' },
    }), 400);
    return true;
  }
}

module.exports = { splitManuscript, importManuscript, renderImportPage, handleImport };

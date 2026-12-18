'use strict';

// 小说多格式导出：Word (.docx) 与 电子书 (.epub)，零第三方依赖。
// Word 复用 lib/docx-export.js，EPUB 复用 lib/zip.js（STORE 模式天然满足 EPUB mimetype 不压缩规范）。
const { one } = require('./db');
const manuscript = require('./manuscript-store');
const { chapterNumberFromName } = require('./chapter-names');
const { buildDocx } = require('./docx-export');
const { makeZip } = require('./zip');

function escapeXml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeBaseName(title, fallback = 'novel') {
  const cleaned = String(title || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 80);
  return cleaned || fallback;
}

function collectNovelChapters(bookId) {
  const book = one(`SELECT * FROM books WHERE id=?`, String(bookId || ''));
  if (!book) throw new Error('作品不存在');
  const tree = manuscript.scanTree({ bookId: book.id });
  const group = tree.find((item) => item.groupDir === '正文') || { files: [] };
  const chapters = [];
  for (const file of group.files) {
    const raw = String(manuscript.readFileFrom({ bookId: book.id, group: '正文', name: file.name }) || '').trim();
    if (!raw) continue;
    const num = chapterNumberFromName(file.name);
    const lines = raw.split(/\r?\n/);
    const first = lines[0] ? lines[0].trim() : '';
    let title = file.name.replace(/\.md$/i, '');
    let body = raw;
    if (/^#{1,3}\s+/.test(first)) {
      title = first.replace(/^#{1,3}\s+/, '').trim() || title;
      body = lines.slice(1).join('\n').trim();
    }
    chapters.push({ num: num || 999999, name: file.name, title, body });
  }
  chapters.sort((a, b) => (a.num - b.num) || a.name.localeCompare(b.name, 'zh-CN'));
  const chars = chapters.reduce((sum, ch) => sum + ch.body.replace(/\s/g, '').length, 0);
  const synopsis = String(manuscript.readFileFrom({ bookId: book.id, group: '设定', name: '剧情大纲.md' }) || '').trim();
  return { book, chapters, chars, synopsis };
}

function exportNovelDocx(bookId) {
  const { book, chapters, chars, synopsis } = collectNovelChapters(bookId);
  if (!chapters.length) throw new Error('该作品还没有可导出的正文内容');
  const buffer = buildDocx({
    title: book.title || '未命名小说',
    subtitle: [book.genre || '', `共 ${chapters.length} 章`, `${chars.toLocaleString('zh-CN')} 字`].filter(Boolean).join(' · '),
    brief: synopsis ? synopsis.slice(0, 600) : '',
    toc: true,
    sections: chapters.map((ch) => ({
      title: ch.title,
      level: 1,
      content: ch.body,
    })),
    footer: `由 Fabula 导出 · ${book.title || ''}`,
  });
  return {
    filename: `${safeBaseName(book.title)}.docx`,
    buffer,
    chapters: chapters.length,
    chars,
  };
}

function bodyToXhtmlParagraphs(body) {
  return String(body || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeXml(block).replace(/\n/g, '<br/>')}</p>`)
    .join('\n');
}

function exportNovelEpub(bookId) {
  const { book, chapters, chars } = collectNovelChapters(bookId);
  if (!chapters.length) throw new Error('该作品还没有可导出的正文内容');
  const bookTitle = book.title || '未命名小说';
  const uid = `urn:fabula:book:${book.id}`;
  const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const files = [];
  // EPUB 规范：mimetype 必须是压缩包第一个条目且无压缩
  files.push({ name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii') });
  files.push({
    name: 'META-INF/container.xml',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  });
  files.push({
    name: 'OEBPS/style.css',
    data: `body { font-family: "Songti SC", "SimSun", serif; line-height: 1.85; margin: 1.2em; color: #1f2328; }
h1 { font-size: 1.35em; margin: 0 0 1em; border-bottom: 1px solid #e5e7eb; padding-bottom: 0.4em; }
p { text-indent: 2em; margin: 0.6em 0; }`,
  });

  const manifestItems = [
    '<item id="style" href="style.css" media-type="text/css"/>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
  ];
  const spineItems = [];
  const navLinks = [];
  const ncxPoints = [];

  chapters.forEach((ch, index) => {
    const id = `ch_${String(index + 1).padStart(4, '0')}`;
    const href = `${id}.xhtml`;
    manifestItems.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`<itemref idref="${id}"/>`);
    navLinks.push(`<li><a href="${href}">${escapeXml(ch.title)}</a></li>`);
    ncxPoints.push(`<navPoint id="navPoint-${index + 1}" playOrder="${index + 1}"><navLabel><text>${escapeXml(ch.title)}</text></navLabel><content src="${href}"/></navPoint>`);
    files.push({
      name: `OEBPS/${href}`,
      data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><meta charset="utf-8"/><title>${escapeXml(ch.title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
<h1>${escapeXml(ch.title)}</h1>
${bodyToXhtmlParagraphs(ch.body)}
</body>
</html>`,
    });
  });

  files.push({
    name: 'OEBPS/nav.xhtml',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head><meta charset="utf-8"/><title>目录 · ${escapeXml(bookTitle)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
<nav epub:type="toc" id="toc">
<h1>目录</h1>
<ol>
${navLinks.join('\n')}
</ol>
</nav>
</body>
</html>`,
  });

  files.push({
    name: 'OEBPS/toc.ncx',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(uid)}"/>
    <meta name="dtb:depth" content="1"/>
  </head>
  <docTitle><text>${escapeXml(bookTitle)}</text></docTitle>
  <navMap>
    ${ncxPoints.join('\n    ')}
  </navMap>
</ncx>`,
  });

  files.push({
    name: 'OEBPS/content.opf',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">${escapeXml(uid)}</dc:identifier>
    <dc:title>${escapeXml(bookTitle)}</dc:title>
    <dc:language>zh-CN</dc:language>
    <dc:creator>Fabula</dc:creator>
    ${book.genre ? `<dc:subject>${escapeXml(book.genre)}</dc:subject>` : ''}
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    ${manifestItems.join('\n    ')}
  </manifest>
  <spine toc="ncx">
    ${spineItems.join('\n    ')}
  </spine>
</package>`,
  });

  return {
    filename: `${safeBaseName(bookTitle)}.epub`,
    buffer: makeZip(files),
    chapters: chapters.length,
    chars,
  };
}

module.exports = { collectNovelChapters, exportNovelDocx, exportNovelEpub };

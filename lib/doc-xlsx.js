'use strict';

// 零依赖 .xlsx 解析器：复用 lib/zip.js 的 parseZip，把第一个工作表转成标准 CSV，
// 直接喂给 doc_datasets 进行描述性统计、相关矩阵、OLS 回归与 t 检验。
const { parseZip } = require('./zip');

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseSharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  for (const m of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const parts = [];
    for (const t of m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      parts.push(decodeXmlEntities(t[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

function colIndexFromRef(ref) {
  const m = String(ref || '').match(/^([A-Z]+)/i);
  if (!m) return -1;
  let col = 0;
  const letters = m[1].toUpperCase();
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function csvCell(val) {
  const s = String(val == null ? '' : val);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function parseXlsxToCsv(buffer) {
  const entries = parseZip(buffer);
  const byName = new Map(entries.map((e) => [e.name, e.data.toString('utf-8')]));
  const sheetKey = byName.has('xl/worksheets/sheet1.xml')
    ? 'xl/worksheets/sheet1.xml'
    : [...byName.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
  if (!sheetKey) throw new Error('无效的 .xlsx 文件：找不到工作表 XML');

  const sst = parseSharedStrings(byName.get('xl/sharedStrings.xml') || '');
  const sheetXml = byName.get(sheetKey);
  const rows = [];

  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    let fallbackCol = 0;
    for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cellMatch[1];
      const inner = cellMatch[2];
      const refMatch = attrs.match(/\br="([^"]+)"/);
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const colIdx = refMatch ? colIndexFromRef(refMatch[1]) : fallbackCol;
      const targetCol = colIdx >= 0 ? colIdx : fallbackCol;
      fallbackCol = targetCol + 1;

      const cellType = typeMatch ? typeMatch[1] : '';
      let value = '';
      if (cellType === 'inlineStr') {
        const parts = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]));
        value = parts.join('');
      } else {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const raw = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const idx = Number.parseInt(raw, 10);
          value = Number.isFinite(idx) && sst[idx] != null ? sst[idx] : '';
        } else if (cellType === 'b') {
          value = raw === '1' ? 'TRUE' : 'FALSE';
        } else {
          value = raw;
        }
      }
      while (cells.length <= targetCol) cells.push('');
      cells[targetCol] = value;
    }
    if (cells.some((c) => String(c).trim() !== '')) rows.push(cells);
  }
  if (!rows.length) throw new Error('工作表为空，没有可导入的数据行');
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}

module.exports = { parseXlsxToCsv };

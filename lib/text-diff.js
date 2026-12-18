'use strict';

// 零依赖中文/中英混排可视化 Diff（句段 + 词片两级 LCS）。
// 用于评审落改前后对比与文档版本对比，不引入外部包，超长文本自动降级防卡顿。

const MAX_TOKENS = 900;

function splitSentences(text) {
  const s = String(text || '').replace(/\r\n?/g, '\n');
  if (!s) return [];
  // 按换行与中文/英文句读切分，保留分隔符本身以便还原原文。
  return s.match(/[^\n。！？；.!?;]+[。！？；.!?;]*\n?|\n+/g) || [s];
}

function splitFine(text) {
  const s = String(text || '');
  if (!s) return [];
  // 英文单词/数字按词、中文按 1~2 字片段、标点/空白独立成片
  return s.match(/[A-Za-z0-9_.-]+|[\u4e00-\u9fa5]|[^\sA-Za-z0-9_\u4e00-\u9fa5]+|\s+/g) || [s];
}

function lcsDiff(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n && !m) return [];
  if (!n) return [{ type: 'add', text: b.join('') }];
  if (!m) return [{ type: 'del', text: a.join('') }];

  // 裁掉共同前缀与共同后缀，大幅缩减 DP 矩阵规模
  let start = 0;
  while (start < n && start < m && a[start] === b[start]) start += 1;
  let endA = n;
  let endB = m;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const out = [];
  if (start > 0) out.push({ type: 'same', text: a.slice(0, start).join('') });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const la = midA.length;
  const lb = midB.length;

  if (!la && !lb) {
    // 只有相同前后缀
  } else if (!la) {
    out.push({ type: 'add', text: midB.join('') });
  } else if (!lb) {
    out.push({ type: 'del', text: midA.join('') });
  } else if (la * lb > MAX_TOKENS * MAX_TOKENS) {
    // 极端超长改动降级：避免大矩阵阻塞单线程事件循环
    out.push({ type: 'del', text: midA.join('') });
    out.push({ type: 'add', text: midB.join('') });
  } else {
    const dp = new Int32Array((la + 1) * (lb + 1));
    const stride = lb + 1;
    for (let i = la - 1; i >= 0; i -= 1) {
      for (let j = lb - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < la && j < lb) {
      if (midA[i] === midB[j]) {
        out.push({ type: 'same', text: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        out.push({ type: 'del', text: midA[i] });
        i += 1;
      } else {
        out.push({ type: 'add', text: midB[j] });
        j += 1;
      }
    }
    while (i < la) { out.push({ type: 'del', text: midA[i] }); i += 1; }
    while (j < lb) { out.push({ type: 'add', text: midB[j] }); j += 1; }
  }

  if (endA < n) out.push({ type: 'same', text: a.slice(endA).join('') });
  return mergeSegments(out);
}

function mergeSegments(segments) {
  const merged = [];
  for (const seg of segments) {
    if (!seg || !seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === seg.type) prev.text += seg.text;
    else merged.push({ type: seg.type, text: seg.text });
  }
  return merged;
}

// 两级对比：先句段级对齐，再对相邻 del+add（单块不太长时）做细粒度字词级对齐
function diffSegments(before, after) {
  const coarse = lcsDiff(splitSentences(before), splitSentences(after));
  const refined = [];
  for (let i = 0; i < coarse.length; i += 1) {
    const cur = coarse[i];
    const next = coarse[i + 1];
    if (cur.type === 'del' && next && next.type === 'add'
      && cur.text.length <= 600 && next.text.length <= 600) {
      const fine = lcsDiff(splitFine(cur.text), splitFine(next.text));
      refined.push(...fine);
      i += 1;
    } else {
      refined.push(cur);
    }
  }
  return mergeSegments(refined);
}

function diffStats(segments) {
  let addedChars = 0;
  let removedChars = 0;
  for (const seg of segments || []) {
    if (seg.type === 'add') addedChars += seg.text.replace(/\s/g, '').length;
    else if (seg.type === 'del') removedChars += seg.text.replace(/\s/g, '').length;
  }
  return { addedChars, removedChars, changed: addedChars > 0 || removedChars > 0 };
}

function renderDiffHtml(before, after, escapeHtml) {
  const esc = typeof escapeHtml === 'function'
    ? escapeHtml
    : (v) => String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const segments = diffSegments(before, after);
  const stats = diffStats(segments);
  const html = segments.map((seg) => {
    if (seg.type === 'add') return `<ins class="diff-add">${esc(seg.text)}</ins>`;
    if (seg.type === 'del') return `<del class="diff-del">${esc(seg.text)}</del>`;
    return esc(seg.text);
  }).join('');
  return { html, stats, segments };
}

module.exports = { diffSegments, diffStats, renderDiffHtml };

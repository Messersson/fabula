'use strict';

// 作品适配器：把「文档项目」和「小说」统一成一个 work 对象。
//
// 评审引擎本身不认识工作台——它只处理 {workbench, workId, sectionIdx, text}。
// 两个工作台各自提供「读正文」「写回」两个动作，评审流程、交叉验证、Skill 体系、
// 轮次记录全部复用。加第三个工作台时只加适配器，不动引擎。
//
// 为什么单独成模块：这段约 250 行，是「工作台差异」的唯一知晓者。
// 它和「怎么评审」是两件事——把它们放在同一个文件里，改小说取文逻辑时
// 必须跳过上千行评审提示词，很容易改错位置。

const { one } = require('./db');
const llm = require('./llm');
const { chapterNumberFromName } = require('./chapter-names');
const { APPLY_INPUT_MAX_CHARS, APPLY_MIN_KEEP_RATIO } = require('./review-limits');

// ---------- 作品适配器 ----------

// 创作意图：评审的可行性评估必须对照它。
//
// 规范第六条要求「与用户明确表达的创作目标冲突的意见标记为不采纳」。
// 没有这份意图，评审员会按自己的审美标准要求作者改——一篇 800 字的短评会被要求补数据，
// 一份内部通知会被要求「增加文献综述」。这不是评审，是跑偏。
function intentOfDoc(project, section) {
  const parts = [];
  if (project.brief) parts.push(`项目说明：${String(project.brief).slice(0, 400)}`);
  if (project.thesis) parts.push(`核心论题：${String(project.thesis).slice(0, 300)}`);
  if (Array.isArray(project.points) && project.points.length) {
    parts.push(`必须覆盖的论据：${project.points.slice(0, 8).join('；')}`);
  }
  if (section && section.brief) parts.push(`本节要求：${String(section.brief).slice(0, 300)}`);
  parts.push(`文档类型：${project.docTypeName}${project.depthName ? `（深度：${project.depthName}）` : ''}`);
  return parts.join('\n');
}

function intentOfNovel(book, file) {
  const parts = [];
  if (book) {
    if (book.genre) parts.push(`题材：${book.genre}`);
    if (book.pov) parts.push(`叙事视角：${book.pov}`);
    if (book.title) parts.push(`作品名：${book.title}`);
  }
  parts.push(`当前章节：${file ? file.name : '未知'}`);
  return parts.join('\n');
}

// 文档：按小节评审（sectionIdx >= 1），或整篇评审（sectionIdx = 0）。
function docWork(workId, sectionIdx) {
  const docEngine = require('./engine-bridge').get('doc');
  const project = docEngine.getProject(workId);
  if (!project) throw new Error('文档项目不存在');
  const idx = Math.max(0, Number(sectionIdx) || 0);
  if (idx >= 1 && project.sections[idx - 1]) {
    const section = project.sections[idx - 1];
    return {
      workbench: 'doc', workId: project.id, sectionIdx: idx, target: 'section',
      type: `doc:${project.docType}`, typeName: `${project.docTypeName}·${section.title}`,
      title: `${project.title}／第${idx}节 ${section.title}`,
      text: String(section.content || ''),
      intent: intentOfDoc(project, section),
      apply: async (instruction) => docEngine.reviseSection(project.id, idx, instruction),
      // 恢复到落改前：走正常的保存路径，当前正文会先进版本历史，恢复本身也能再撤回。
      restore: async (text) => {
        docEngine.saveSectionContent(project.id, idx, text, 'review-restore');
        return { ok: true };
      },
    };
  }
  const assembled = docEngine.assembleMarkdown(project.id);
  return {
    workbench: 'doc', workId: project.id, sectionIdx: 0, target: 'section',
    type: `doc:${project.docType}`, typeName: `${project.docTypeName}（整篇）`,
    title: project.title, text: String(assembled.markdown || ''),
    intent: intentOfDoc(project, null),
    // 整篇不自动落改：跨节修改要逐节确认，这里只给意见，避免「一键改全文」把好段落改坏。
    apply: null,
    restore: null,
  };
}

// 小说评审对象：不只正文章节，设定/细纲/番外/全书都可以是「作品」。
// 需求把小说工作台的产出列为「章节、全文、世界观设定、人物设定、剧情大纲、番外等」，
// 如果只认正文章节，其余产出的质量就永远进不了评审闭环。
const NOVEL_TARGETS = {
  chapter: { dirs: ['正文', 'chapters'], label: '章节', typeName: '小说·章节' },
  setting: { dirs: ['设定'], label: '设定资料', typeName: '小说·设定资料' },
  outline: { dirs: ['细纲'], label: '章节细纲', typeName: '小说·细纲' },
  reference: { dirs: ['参考'], label: '参考拆解', typeName: '小说·参考拆解' },
  extra: { dirs: ['番外', '外传', 'extra'], label: '番外', typeName: '小说·番外' },
};

function normalizeTarget(workbench, target = '') {
  if (String(workbench) === 'doc') return 'section';
  const value = String(target || '');
  return ['chapter', 'whole', 'setting', 'outline', 'reference', 'extra'].includes(value) ? value : 'chapter';
}

// 文件名排序必须带数字感知：默认的 localeCompare 会把「第10章」排到「第1章」前面，
// 而评审页与自动评审都按「排序后的第 N 个」定位文件，排错就会评错章。
const NOVEL_NAME_COLLATOR = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' });

function sortedNovelFiles(group) {
  return (group && Array.isArray(group.files) ? group.files : [])
    .slice()
    .filter((file) => !/\.(png|jpe?g|webp|gif)$/i.test(String(file.name || '')))
    .sort((a, b) => NOVEL_NAME_COLLATOR.compare(String(a.name || ''), String(b.name || '')));
}

// 小说可评审对象清单：页面用它列出「章节 / 全文 / 设定 / 细纲 / 番外」。
// 返回的是目标 + 文件列表，页面不必自己理解目录结构。
function novelTargets(workId) {
  const core = require('./manuscript-store');
  const tree = core.scanTree({ bookId: String(workId) });
  const bodies = sortedNovelFiles(tree.find((item) => item.groupDir === '正文' || item.groupDir === 'chapters'));
  const out = [];
  if (bodies.length) {
    out.push({
      target: 'chapter', label: '章节', typeName: '小说·章节', groupDir: '正文',
      files: bodies.map((file, index) => ({ idx: index + 1, name: file.name })),
    });
    out.push({
      target: 'whole', label: '全文', typeName: '小说·全文', groupDir: '正文',
      files: [{ idx: 0, name: `全部正文（${bodies.length} 个文件）` }],
    });
  }
  for (const key of ['setting', 'outline', 'reference']) {
    const spec = NOVEL_TARGETS[key];
    const group = tree.find((item) => spec.dirs.includes(item.groupDir));
    const files = sortedNovelFiles(group);
    if (!files.length) continue;
    out.push({
      target: key, label: spec.label, typeName: spec.typeName, groupDir: group.groupDir,
      files: files.map((file, index) => ({ idx: index + 1, name: file.name })),
    });
  }
  // 番外可能放在独立目录，也可能只是正文里名字带「番外」的文件。
  const extraGroup = tree.find((item) => NOVEL_TARGETS.extra.dirs.includes(item.groupDir));
  const extraFiles = extraGroup ? sortedNovelFiles(extraGroup) : bodies.filter((file) => /番外|外传/.test(String(file.name)));
  if (extraFiles.length) {
    out.push({
      target: 'extra', label: '番外', typeName: '小说·番外',
      groupDir: extraGroup ? extraGroup.groupDir : '正文',
      files: extraFiles.map((file, index) => ({ idx: index + 1, name: file.name })),
    });
  }
  return out;
}

// 取某一类小说评审对象的文件集合。whole = 全部正文；其余按目录/文件名识别。
function novelFilesFor(workId, target) {
  const core = require('./manuscript-store');
  const tree = core.scanTree({ bookId: String(workId) });
  const norm = normalizeTarget('novel', target);
  if (norm === 'whole') {
    const group = tree.find((item) => item.groupDir === '正文' || item.groupDir === 'chapters');
    return { target: norm, typeName: '小说·全文', groupDir: '正文', files: sortedNovelFiles(group) };
  }
  const spec = NOVEL_TARGETS[norm];
  if (norm === 'extra') {
    const group = tree.find((item) => NOVEL_TARGETS.extra.dirs.includes(item.groupDir));
    const files = group
      ? sortedNovelFiles(group)
      : sortedNovelFiles(tree.find((item) => item.groupDir === '正文' || item.groupDir === 'chapters'))
        .filter((file) => /番外|外传/.test(String(file.name)));
    return { target: norm, typeName: spec.typeName, groupDir: group ? group.groupDir : '正文', files };
  }
  const group = tree.find((item) => spec.dirs.includes(item.groupDir));
  return { target: norm, typeName: spec.typeName, groupDir: group ? group.groupDir : spec.dirs[0], files: sortedNovelFiles(group) };
}

// 自动评审拿到的是章号，必须按文件名解析出的章号定位，不能把章号当排序序号。
// 章号缺失时返回 0（调用方报错），绝不退回「取第 N 个」——那正是之前串章的原因。
function novelChapterOrdinal(workId, chapterNum) {
  const n = Number(chapterNum) || 0;
  if (n <= 0) return 0;
  const bundle = novelFilesFor(workId, 'chapter');
  const matches = bundle.files
    .map((file, index) => ({ file, index: index + 1, number: chapterNumberFromName(file.name) }))
    .filter((item) => item.number === n);
  if (!matches.length) return 0;
  if (matches.length > 1) {
    throw new Error(`第${n}章对应多个正文文件（${matches.map((item) => item.file.name).join('、')}），无法确定评审对象`);
  }
  return matches[0].index;
}

// 小说：单个文件（章节/设定/细纲/番外）按文件名顺序取第 N 个；sectionIdx=0 或整本时拼接整组。
function novelWork(workId, sectionIdx, target = 'chapter') {
  const core = require('./manuscript-store');
  const book = core.listBooks().find((item) => item.id === String(workId)) || null;
  const norm = normalizeTarget('novel', target);
  const bundle = novelFilesFor(workId, norm);
  if (!bundle.files.length) {
    throw new Error(`这本小说还没有「${bundle.typeName.replace('小说·', '')}」文件，无法评审`);
  }
  const bookTitle = book ? book.title || book.name || workId : workId;
  const read = (file) => core.readFileFrom({ bookId: String(workId), group: bundle.groupDir, name: file.name }) || '';
  const idx = Number(sectionIdx) || 0;
  // 全文 / 整组：只给意见，不自动落改。跨文件重写会把多份设定或章节揉成一份，
  // 这与「一键改全文」是同一类风险；要改哪一份，就进那一份单独评审。
  if (norm === 'whole' || idx <= 0) {
    const text = bundle.files.map(read).filter(Boolean).join('\n\n');
    const label = norm === 'whole' ? '全文' : `${bundle.typeName.replace('小说·', '')}（整组）`;
    return {
      workbench: 'novel', workId: String(workId), sectionIdx: 0, target: norm,
      type: 'novel', typeName: bundle.typeName,
      title: `${bookTitle}／${label}`,
      text,
      intent: intentOfNovel(book, null),
      apply: null,
      restore: null,
    };
  }
  const index = Math.max(1, Math.min(bundle.files.length, idx));
  const file = bundle.files[index - 1];
  const text = read(file);
  return {
    workbench: 'novel', workId: String(workId), sectionIdx: index, target: norm,
    type: 'novel', typeName: bundle.typeName,
    title: `${bookTitle}／${file.name}`,
    text,
    intent: intentOfNovel(book, file),
    apply: async (instruction) => {
      const revised = await rewriteWork(text, instruction);
      if (!revised) return { ok: false, reason: '模型没有返回可用的修改稿' };
      core.writeFileTo({ bookId: String(workId), group: bundle.groupDir, name: file.name, content: revised });
      return { ok: true, chars: revised.length };
    },
    restore: async (content) => {
      core.writeFileTo({ bookId: String(workId), group: bundle.groupDir, name: file.name, content });
      return { ok: true };
    },
  };
}

function resolveWork({ workbench = 'doc', workId = '', sectionIdx = 0, target = '' } = {}) {
  if (!workId) throw new Error('缺少作品 ID');
  return String(workbench) === 'novel'
    ? novelWork(workId, sectionIdx, target)
    : docWork(workId, sectionIdx);
}

// 修改稿：只做「按意见改」，不允许扩写或新增事实。
async function rewriteWork(text, instruction) {
  const source = String(text || '');
  // 超过单次上限就明确拒绝：截掉后半段再让模型输出「完整正文」，
  // 等于让它在没见过后文的情况下重写，落改会把原文后半段直接抹掉。
  if (source.length > APPLY_INPUT_MAX_CHARS) {
    throw new Error(`这份稿子 ${source.length} 字，超过单次落改上限 ${APPLY_INPUT_MAX_CHARS} 字：为避免只送前半段导致后文丢失，请分段修改`);
  }
  const channel = llm.activeChannel();
  if (!channel || !channel.baseUrl) throw new Error('未配置模型渠道');
  const sys = [
    '你是这份作品的作者，正在按评审意见修改自己的稿子。',
    '硬约束：不得新增未在原文出现的事实、数据、文献或引用编号；不得改变作品的核心主张；',
    '不得删除原文中已有的引用标记（如 [M2]）；篇幅不得少于原文的 85%，不得多于 125%。',
    '直接输出修改后的完整正文，不要解释、不要写「以下是」。',
  ].join('\n');
  const user = [
    `【修改要求】\n${instruction}`,
    `【原文】\n${source}`,
  ].join('\n\n');
  let out = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: channel.baseUrl, apiKey: channel.key, model: channel.model || '',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.4, maxTokens: 8192,
  })) {
    if (ev.type === 'delta') out += ev.text;
  }
  const cleaned = out.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  // 与提示词里的「篇幅不得少于原文的 85%」一致：模型截断时宁可不落改。
  return cleaned.length >= Math.max(120, Math.ceil(source.length * APPLY_MIN_KEEP_RATIO)) ? cleaned : '';
}

module.exports = {
  intentOfDoc, intentOfNovel, docWork, novelWork,
  NOVEL_TARGETS, normalizeTarget, sortedNovelFiles, novelTargets,
  novelFilesFor, novelChapterOrdinal, resolveWork, rewriteWork,
};

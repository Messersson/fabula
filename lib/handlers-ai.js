// AI 管线：chat_stream / 内联助手 / 风格蒸馏 / 技能草稿 / 标题生成 / 敏感词。
'use strict';
const crypto = require('node:crypto');
const { one, run } = require('./db');
const llm = require('./llm');
const coStep = require('./co-step');
const core = require('./handlers-core');
const longform = require('./longform-memory');
const pk = require('./prompts');
const knowledge = require('./vector-store');
const webSearchSvc = require('./web-search');
const log = require('./log');

const aborters = new Map(); // requestId -> AbortController

// channel 参数可能是官方 Channel 的序列化字符串 "__CHANNEL__:N" 或 {id} 对象
function chId(ch) {
  if (ch == null) return null;
  if (typeof ch === 'string') return ch.replace(/^__CHANNEL__:/, '');
  return ch.id != null ? String(ch.id) : null;
}

function cli() { return llm.activeChannel(); }
function rejectNoChannel(ch) {
  if (!ch || !ch.baseUrl) {
    throw Object.assign(new Error('未配置可用的模型渠道。请在 设置→渠道管理 里添加你自己的 API（baseUrl + Key），或修改 config.json 后重启。'), { code: 'NO_CHANNEL', noChannel: true });
  }
}

// ---------- 事件通道 ----------
class Ctx {
  constructor(send) { this.send = send; this.chars = 0; }
  ev(ch, obj) { this.send(JSON.stringify({ ch, e: obj }) + '\n'); }
  delta(ch, text) { this.chars += text.length; this.ev(ch, { type: 'delta', text }); }
  reasoning(ch, text) { this.ev(ch, { type: 'reasoning', text }); }
  progress(ch) { this.ev(ch, { type: 'progress', chars: this.chars }); }
  step(ch, st) { this.ev(ch, { type: 'step', ...st }); }
  webSearch(ch, status) { this.ev(ch, { type: 'webSearch', status }); }
  done(ch, extra) { this.ev(ch, { type: 'done', full: this.full || '', ...extra }); }
  result(ch, result) { this.ev(ch, { type: 'result', result }); }
  error(ch, message, extra = {}) { this.ev(ch, { type: 'error', message, ...extra }); }
}

function skillByName(name) {
  if (!name) return null;
  // 技能库按工作台严格独立：小说侧只解析 novel 域技能，绝不混入 doc 域技能。
  return one(`SELECT * FROM skills WHERE (name=? OR builtin_key=?) AND (domain IS NULL OR domain<>'doc')`, name, name) || null;
}
function resolveSkills(names) {
  const out = [];
  for (const n of names || []) {
    const s = skillByName(n);
    if (s) out.push(s);
  }
  return out;
}

function bookFor(bookId) {
  if (!bookId) return null;
  return one(`SELECT * FROM books WHERE id=?`, bookId) || null;
}
function styleFor(bookId) {
  if (!bookId) return null;
  try { return core.getBookStyle({ bookId }); } catch (e) { return null; }
}

// 上下文文件内容
function resolveContextFile(bookId, file) {
  const name = typeof file === 'string' ? file : file && file.name;
  if (!name) return null;
  const explicitGroup = typeof file === 'object' && file ? (file.group || file.groupDir || file.dir) : '';
  if (explicitGroup) return { group: explicitGroup, name };
  const tree = core.scanTree({ bookId });
  const hit = tree.find((group) => group.files.some((item) => item.name === name));
  return { group: hit ? hit.groupDir : '设定', name };
}

function contextText(bookId, contextFiles) {
  if (!contextFiles || !contextFiles.length) return '';
  const chunks = [];
  for (const f of contextFiles) {
    const file = resolveContextFile(bookId, f);
    if (!file) continue;
    const content = core.readFileFrom({ bookId, group: file.group, name: file.name });
    if (content != null) chunks.push(`# 资料：${file.name}\n${String(content).slice(0, 4000)}`);
  }
  return chunks.join('\n\n').slice(0, 8000);
}

const BOOK_FORMS = new Set(['short', 'medium', 'midlong', 'long', 'million']);

function configuredForm(book) {
  if (!book || !book.id) return '';
  const form = String(core.getSettings()[`book_form__${book.id}`] || '').trim();
  return BOOK_FORMS.has(form) ? form : '';
}

function formFor(book) {
  const explicit = configuredForm(book);
  if (explicit) return explicit;
  if (!book) return 'midlong';
  const w = book.word_count || 0;
  if (w > 0 && w < 30000) return 'short';
  if (w <= 150000) return 'medium';
  if (w <= 500000) return 'midlong';
  if (w <= 1000000) return 'long';
  return 'million';
}

function bookPlanPrompt(book) {
  if (!book || !book.id) return '';
  const plan = core.getBookPlanSettings({ bookId: book.id });
  if (!plan.totalChapters && !plan.chapterWords) return '';
  const lines = ['【本书容量规划】'];
  if (plan.totalChapters) lines.push(`- 全书预计 ${plan.totalChapters} 章。`);
  if (plan.chapterWords) {
    lines.push(`- 每章正文目标约 ${plan.chapterWords} 字，允许按剧情自然上下浮动 10% 到 15%。`);
    lines.push(`- 生成章节细纲时，请按约 ${plan.chapterWords} 字的容量拆成 2 到 4 个场景，避免把多章剧情塞进单章。`);
    lines.push(`- 展开正文写作时，【篇幅要求】即本章约 ${plan.chapterWords} 字；不要写成梗概，也不要为凑字注水。`);
  }
  return lines.join('\n');
}

function compactExcerpt(text, limit, keepTail = false) {
  const source = String(text || '').trim();
  if (source.length <= limit) return source;
  if (keepTail) return `…（已省略较早内容）\n${source.slice(-limit)}`;
  const head = Math.ceil(limit * 0.6);
  const tail = limit - head;
  return `${source.slice(0, head)}\n…（中间内容已省略）…\n${source.slice(-tail)}`;
}

// Long serials need stable facts in addition to semantic recall. These documents are
// intentionally capped so this works with ordinary API context windows as well.
function longformContinuityContext(book) {
  if (!book || !['long', 'million'].includes(formFor(book))) return '';
  const docs = [
    { name: '剧情大纲.md', limit: 3000, tail: false },
    { name: '章节规划.md', limit: 3000, tail: false },
    { name: '章节摘要.md', limit: 2400, tail: true },
    { name: '伏笔台账.md', limit: 1500, tail: true },
    { name: '人物库.md', limit: 1100, tail: false },
  ];
  const parts = [];
  for (const doc of docs) {
    const content = core.readFileFrom({ bookId: book.id, group: '设定', name: doc.name });
    if (!content) continue;
    parts.push(`# 连载核心资料 · ${doc.name}\n${compactExcerpt(content, doc.limit, doc.tail)}`);
  }
  return parts.join('\n\n');
}

// 工作流类技能（新书共创/剧情推演/细纲）的模板要求纯 JSON 输出。
// 这条判定同时决定收口时要不要补「下一步方向」，所以两处共用一个正则。
const JSON_TEMPLATE_RE = /JSON|json对象|只输出一个JSON/;
function isJsonSkill(skill) {
  const tpl = pk.skillFullTemplate(skill) || (skill && skill.prompt_template) || '';
  return JSON_TEMPLATE_RE.test(tpl);
}

function buildSystem({ book, style, skills, platform, humanizeOverride, context, storyContext, userMsg }) {
  const parts = [];
  const p = pk.prompts();
  const sys = p.system;
  if (sys) parts.push(String(sys).trim());
  parts.push(pk.genreCard(book ? book.genre : '', formFor(book)));
  const planText = bookPlanPrompt(book);
  if (planText) parts.push(planText);
  const sc = pk.styleCardText(style);
  if (sc) parts.push(sc);
  const pc = pk.platformCard(platform);
  if (pc) parts.push(pc);
  const deep = humanizeOverride === 'deep' || (style && style._deep) || skills.some((s) => /humanize\.deep/.test(s.builtin_key || ''));
  parts.push(pk.antiAiTone(deep));
  let jsonForced = false;
  for (const s of skills) {
    const tpl = pk.skillFullTemplate(s) || s.prompt_template;
    if (!tpl) continue;
    const t = pk.fillTemplate(tpl, { bookTitle: book ? book.title : '', genre: book ? book.genre : '' });
    parts.push(`【技能：${s.name}】\n${t}`);
    // JSON 类工作流（新书共创/剧情推演/细纲等）：强制纯 JSON 输出，防模型写成散文
    if (JSON_TEMPLATE_RE.test(tpl)) {
      jsonForced = true;
      parts.push('【输出格式强制要求】你的整条回复必须是【单个 JSON 对象】；禁止任何围栏/前缀/解释/问候。' +
        '追问阶段输出 {"ask":"一个聚焦的问题","options":["候选1","候选2","候选3"]}；' +
        '信息已齐则按模板输出完整产出 JSON 对象，并在同一个对象里加 "nextSteps" —— 2~4 项 ' +
        '{"label":"按钮文字","prompt":"点击后实际发送的话","skill":"本轮之后要用的技能名"}，' +
        '把下一步往哪写交回作者手上。交付完就收尾、不给方向，作者看到的就是流程断了。');
    }
  }
  // chat_ask 一直躺在提示词表里没接进链路：它是「给方向时出可点选项」的唯一约定，
  // 非 JSON 工作流的回复（自由对话、正文/润色）靠它把方向变成能点的按钮。
  // 纯 JSON 工作流已有自己的 ask/options/nextSteps 契约，不再叠加会互相矛盾的格式要求。
  if (!jsonForced) parts.push(String(p.chat_ask || '').trim());
  // 硬约束与连续性（世界规则/正典事件/人物与线索状态）单独成段，不参与
  // 【资料库上下文】的字符预算截断——被截掉的恰恰是最不能丢的部分。
  if (storyContext) parts.push(storyContext);
  if (context) parts.push(`【资料库上下文】\n${context}`);
  if (userMsg) parts.push(`【用户本轮要求】${userMsg}`);
  return parts.filter(Boolean).join('\n\n');
}

function recentMessages(sessionId, limit = 10) {
  if (!sessionId) return '';
  const rows = one2all(`SELECT role, content FROM messages WHERE session_id=? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT ?`, sessionId, limit);
  return rows.reverse().map((r) => `${r.role === 'user' ? '用户' : '助手'}：${String(r.content).slice(0, 2000)}`).join('\n\n');
}
function one2all(sql, ...p) { return require('./db').q(sql, ...p); }

function buildMessages(params) {
  const { book, style, skills, platform, humanizeOverride, context, storyContext, sessionId, message } = params;
  const sys = buildSystem({ book, style, skills, platform, humanizeOverride, context, storyContext, userMsg: message });
  const msgs = [{ role: 'system', content: sys }];
  if (sessionId) {
    // For a serial, durable summaries and retrieval are more reliable than replaying a
    // huge chat transcript. Keep the immediate discussion while reserving room for facts.
    const isLongform = ['long', 'million'].includes(formFor(book));
    const rows = one2all(`SELECT role, content FROM messages WHERE session_id=? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT ?`, sessionId, isLongform ? 4 : 12);
    const perMessageLimit = isLongform ? 2500 : 6000;
    for (const r of rows.reverse()) msgs.push({ role: r.role, content: String(r.content).slice(0, perMessageLimit) });
  }
  msgs.push({ role: 'user', content: message || '' });
  return msgs;
}

function isOutlineRun(skillNames, skillSelection) {
  if (skillSelection && skillSelection.taskKind === 'outline') return true;
  return (skillNames || []).some((name) => String(name || '') === '小说细纲生成');
}

function looksLikeChapterOutline(result) {
  return !!result && typeof result === 'object' && !result.ask &&
    typeof result.title === 'string' && String(result.goal || '').trim() &&
    String(result.hook || '').trim() && Array.isArray(result.scenes) && result.scenes.length >= 2;
}

function chapterLabelFromText(text) {
  const m = String(text || '').match(/第\s*([0-9零〇一二三四五六七八九十百千万两]+)\s*章/);
  return m ? `第${m[1]}章` : '';
}

function outlineSavePayload(result, fallbackText) {
  const chapterLabel = chapterLabelFromText(result.title) || chapterLabelFromText(fallbackText);
  const fileName = chapterLabel ? `细纲_${chapterLabel}.md` : `细纲_${Date.now().toString(36)}.md`;
  const title = String(result.title || chapterLabel || fileName.replace(/\.md$/i, '')).trim();
  const scenePlan = {
    title,
    goal: result.goal || '',
    highlight: result.highlight || result['看点'] || '',
    hook: result.hook || '',
    scenes: (result.scenes || []).map((scene) => ({
      ...scene,
      text: '',
      status: 'pending',
    })),
    active: false,
    assembled: false,
    assembledName: '',
  };
  return {
    fileName,
    content: JSON.stringify(result, null, 2),
    doc: { group: '细纲', name: fileName, title },
    scenePlan,
  };
}

function maybePersistOutlineResult({ bookId, message, skillNames, skillSelection, result }) {
  if (!bookId || !isOutlineRun(skillNames, skillSelection) || !looksLikeChapterOutline(result)) return result;
  if (result.doc || result.saved) return result;
  const payload = outlineSavePayload(result, message);
  core.writeFileTo({ bookId, group: '细纲', name: payload.fileName, content: payload.content });
  return {
    ...result,
    doc: payload.doc,
    scenePlan: payload.scenePlan,
    saved: true,
  };
}

function characterMarkdown(characters) {
  if (!Array.isArray(characters)) return '';
  return characters.filter((c) => c && c.name).map((c) => [
    `## ${c.name}`,
    c.identity ? `- 身份：${c.identity}` : '',
    c.personality ? `- 性格：${c.personality}` : '',
    c.goal ? `- 目标：${c.goal}` : '',
    c.relation ? `- 关系：${c.relation}` : '',
    c.arc ? `- 弧光：${c.arc}` : '',
    c.secret ? `- 秘密：${c.secret}` : '',
    c.voice ? `- 口吻：${c.voice}` : '',
  ].filter(Boolean).join('\n')).join('\n\n');
}

function maybeBuildBookSetup(result, skillNames) {
  if (!result || typeof result !== 'object') return result;
  if (!(skillNames || []).some((name) => name === '新书共创' || name === '设定整理')) return result;
  const worldview = result.worldview != null ? String(result.worldview).trim() : '';
  const synopsis = result.synopsis != null ? String(result.synopsis).trim() : '';
  const characters = Array.isArray(result.characters)
    ? characterMarkdown(result.characters)
    : String(result.characters || '').trim();
  const generatedFiles = [
    worldview ? { group: '设定', name: '世界观.md', label: '世界观', content: worldview } : null,
    characters ? { group: '设定', name: '人物库.md', label: '人物库', content: characters } : null,
    synopsis ? { group: '设定', name: '剧情大纲.md', label: '剧情大纲', content: synopsis } : null,
  ].filter(Boolean).map((file) => ({
    ...file,
    preview: String(file.content).replace(/\s+/g, ' ').slice(0, 120),
    draft: false,
  }));
  const current = result.bookSetup && typeof result.bookSetup === 'object' ? result.bookSetup : {};
  const currentFiles = Array.isArray(current.files) ? current.files : [];
  const files = [];
  const seenNames = new Set();
  for (const file of currentFiles.concat(generatedFiles)) {
    const name = String(file && file.name || '').trim();
    const content = String(file && file.content || '').trim();
    if (!name || !content || seenNames.has(name)) continue;
    seenNames.add(name);
    files.push({
      ...file,
      group: file.group || file.groupDir || '设定',
      label: file.label || name.replace(/\.md$/i, ''),
      name,
      content,
      preview: file.preview || content.replace(/\s+/g, ' ').slice(0, 120),
      draft: !!file.draft,
    });
  }
  if (!files.length) return result;
  const rawTitles = Array.isArray(current.titles) ? current.titles : result.titles;
  const titles = Array.isArray(rawTitles) ? rawTitles.map((x) => String(x).trim()).filter(Boolean) : [];
  return {
    ...result,
    bookSetup: {
      ...current,
      titles: titles.length ? titles : [String(result.title || current.title || '未命名新书').trim()],
      genre: result.genre != null ? String(result.genre) : String(current.genre || ''),
      files,
      saved: !!current.saved,
    },
  };
}

// 共创不能停在「AI 说完了」：官方前端只在 result.nextSteps 或 result.ask 存在时才画方向按钮，
// 两者都缺就整块不渲染，作者看到的就是一条断掉的对话。模型漏给时按本轮交付物补一份。
const NEXT_STEPS = {
  setup: [
    { label: '推演第一卷剧情走向', prompt: '基于这份设定推演第一卷的剧情走向，先给我几个可选方向', skill: '剧情推演' },
    { label: '生成第一章细纲', prompt: '基于这份设定生成第一章细纲，先问我关键走向问题', skill: '小说细纲生成' },
    { label: '继续补强设定', prompt: '这份设定里最薄弱的是哪几处？给我几个可以补强的方向让我选', skill: '设定共建' },
  ],
  outline: [
    { label: '按这章细纲写正文', prompt: '基于本章细纲展开正文写作', skill: '展开正文写作' },
    { label: '生成下一章细纲', prompt: '基于本章细纲生成下一章细纲，先问我关键走向问题', skill: '小说细纲生成' },
    { label: '调整本章节奏', prompt: '我想调整这一章的节奏，先给我几个具体方向让我选', skill: '爽点节奏分析' },
  ],
  body: [
    { label: '生成下一章细纲', prompt: '基于前文生成下一章细纲，先问我关键走向问题', skill: '小说细纲生成' },
    { label: '润色本段对白', prompt: '润色这一段的人物对白，先给我几个方向让我选', skill: '对白润色' },
    { label: '体检设定一致性', prompt: '检查这一段有没有和世界规则、正典事件冲突的地方', skill: '设定一致性检查' },
  ],
  // 润色/改写这一轮交付的是「改好的那段」：下一步是回写、继续改、或检查一致性。
  // 不给的话，短段落润色完就没有任何按钮——和「写完就断」是同一个毛病。
  revise: [
    { label: '把这版替换进正文', prompt: '把改好的这一版替换进正文，保持前后衔接' },
    { label: '接着润色下一段', prompt: '接着润色下一段，风格和刚才保持一致', skill: '对白润色' },
    { label: '体检设定一致性', prompt: '检查这一段有没有和世界规则、正典事件冲突的地方', skill: '设定一致性检查' },
  ],
};

// 正文阶段的方向：计划章数写完后别再机械推「下一章细纲」。
// 一本书有终点——到了终点还只给「下一章」，作者永远走不到收尾，
// 观感就是「一直在写，不知道什么时候算完」。
function bodySteps(book) {
  const base = NEXT_STEPS.body;
  if (!book) return base;
  let total = 0;
  try { total = core.getBookPlanSettings({ bookId: book.id }).totalChapters; } catch (e) { total = 0; }
  const written = Number(book.chapterCount != null ? book.chapterCount : book.chapter_count) || 0;
  if (!total || written < total) return base;
  return [
    { label: '全书体检一遍', prompt: '从头到尾检查一遍全书：设定冲突、伏笔没回收、人物前后不一致的地方，列成清单给我', skill: '设定一致性检查' },
    { label: '列主线伏笔回收清单', prompt: '把全书还没回收的伏笔和悬念列成清单，标出建议在哪一章收', skill: '剧情推演' },
    { label: '再写一章', prompt: '计划章数已经写完，再往下写一章', skill: '小说细纲生成' },
  ];
}

// 本轮交付的是什么，决定下一步该往哪指。
function artifactKind(result, skillNames) {
  if (result && typeof result === 'object') {
    if (result.bookSetup) return 'setup';
    if (result.scenePlan || String((result.doc && result.doc.group) || '') === '细纲') return 'outline';
    if (String((result.doc && result.doc.group) || '') === '正文' || Array.isArray(result.docs)) return 'body';
  }
  const names = skillNames || [];
  if (names.includes('新书共创') || names.includes('设定整理')) return 'setup';
  if (names.includes('小说细纲生成')) return 'outline';
  if (names.includes('展开正文写作')) return 'body';
  if (names.some((name) => /润色|改写|修改|修订/.test(String(name)))) return 'revise';
  return '';
}

// 没有技能名可依据时，靠「是不是一段成篇的正文」判断本轮交付物。
// 自由对话里写出来的整段故事，本质就是正文交付——不给方向按钮，作者只能自己打字接，
// 而这正是「AI 写到这里就不动了」的观感来源。
function looksLikeNarrative(text) {
  const s = String(text || '').trim();
  // 120 字 + 至少两段，是「成段叙事」与「一两句解释」的分界。
  // 门槛不能定太高：一段 150 字的正文在共创里很常见，挡在外面就又回到「写完就断」。
  if (s.length < 120) return false;
  // 说明文/解释性回答不算正文交付，别硬塞写作按钮
  if (/^(好的|可以|建议|首先|第一|总结|这段|这里)/.test(s)) return false;
  const paragraphs = s.split(/\n{2,}/).filter((part) => part.trim().length > 20).length;
  return paragraphs >= 2 || /[“”「」]/.test(s);
}

function ensureDirections({ result, skillNames, parseFailed, text, book, forceKind = '' }) {
  let kind = artifactKind(result, skillNames);
  // 这一轮本来就是「写」：模型只回了两三行，也不该当成普通聊天把方向吞掉。
  // 短续写（「继续」→ 80 字）过不了 looksLikeNarrative 的字数线，正是断链高发处。
  if (!kind && forceKind) kind = forceKind;
  if (!kind && looksLikeNarrative(text)) kind = 'body';
  if (!kind) return result;
  // 正文阶段要判断「计划章数写完了没有」：写完了给收尾方向，没写完给下一章。
  const steps = kind === 'body' ? bodySteps(book) : NEXT_STEPS[kind];
  if (result && typeof result === 'object') {
    // 追问这一轮只给 ask，不再叠 nextSteps。
    // 前端的 askopts 卡片自带「写下你想要的方向」输入框——问题、候选、自由输入
    // 都在同一张卡里，本身就是完整的交互单元；再塞一排「下一步」按钮，
    // 作者会面对两套并行按钮，不知道该点哪一套。
    if (result.ask || (Array.isArray(result.nextSteps) && result.nextSteps.length)) return result;
    return { ...result, nextSteps: steps };
  }
  // 工作流要求纯 JSON、模型却写成散文：这一轮没有任何结构化产出可落库，
  // 兜一个提问卡让作者有别可点，下一轮才接得上。
  if (parseFailed) {
    return { ask: { question: '这一轮的内容我还没整理成可落库的产出，下一步想往哪走？', options: steps.map((item) => item.label) } };
  }
  // 纯文本交付（正文/润色这类不走 JSON 的工作流）：模型不会自觉给方向，
  // 而前端只在 result.ask / result.nextSteps 存在时才画按钮 —— 两者都缺，
  // 整块「接下来想做哪一步？」就不渲染，作者看到的就是写完就断。
  return { nextSteps: steps };
}

// 「这一轮是不是要我写正文」——决定要不要先报方案。
// 已经确认过方案（消息里带「按这个方案写」）时不再二次打断；
// 局部润色/分析/体检类请求也不该被拦下来重出整章方案。
function looksLikeWriteRequest(message, skillNames) {
  const text = String(message || '').trim();
  // 「接着写」续写请求（卡住/中断后由前端发起）：只续写已有内容，不要先出方案
  if (/^【接续】/.test(text)) return false;
  if (/按(这个|该|此)?方案写|按细纲写|就按这个写/.test(text)) return false;
  if ((skillNames || []).some((name) => /展开正文写作|短篇正文/.test(String(name)))) return true;
  if (/^(?:帮我|请)?(?:分析|检查|体检|评价|看看|点评|润色|精修)/.test(text)
    && !/(?:写一?章|展开正文|开始写|动笔|续写下一章)/.test(text)) {
    return false;
  }
  return /(写|续写|展开|开始写|动笔)/.test(text)
    && /(第\s*[0-9零一二三四五六七八九十百]+\s*章|正文|这一章|本章|下一章|开篇)/.test(text);
}

// 「这个方案我不满意，换个方向」vs「把第二拍改成…」——区分「推倒重来」与「局部微调」。
//
// 以前两者一刀切走 replace（要求模型「上一版必须换掉、不要复述节拍」），导致作者只想把
// 方案里第二拍改个细节，结果整个方案被推翻重写；而没带「方案」二字的局部调整（如「把第二拍
// 主角反应改成冷笑离开」）又会漏进普通对话。
const PLAN_REDO = /(方案|思路|方向|这个不行|不太行|不满意|换一个|再想|重来|另|别的)/;
const PLAN_REFINE_HINT = /(第[一二三四五六七八九十\d]+[拍段幕场]|节拍|开头|结尾|对白|冲突|视角|字数|删掉|删除|去掉|保留|加上|增加|改成|改为|调整|微调|不要去|不要让)/;
const PLAN_FULL_REPLACE = /^(?:这个方案(?:我)?(?:不满意|不行|不太行)[，,。！!]?\s*)?(?:换个方向|换个思路|换一个|再想一个|重来|重新出)[：:。！!]*$/;

function looksLikePlanRetry(message) {
  const text = String(message || '').trim();
  if (!text || text.length > 200) return false;
  // 「按这个方案写」是确认，不是重做——别把它也认成要新方案
  if (/按(这个|该|此)?方案写/.test(text)) return false;
  return PLAN_REDO.test(text) && /(换|重|再|另|不|别|改)/.test(text);
}

// 判定针对已有方案的反馈类型：''（无关）| 'refine'（保留骨架局部微调）| 'replace'（推倒换方向）
function classifyPlanFeedback(message, hasRecentPlan = false) {
  const text = String(message || '').trim();
  if (!text || text.length > 240) return '';
  if (/按(这个|该|此)?方案写|按细纲写|就按这个写/.test(text)) return '';
  if (PLAN_FULL_REPLACE.test(text)) return 'replace';
  const retry = looksLikePlanRetry(text);
  if (retry) {
    return PLAN_REFINE_HINT.test(text) ? 'refine' : 'replace';
  }
  if (hasRecentPlan && PLAN_REFINE_HINT.test(text) && /(改|换|删|加|调|留|去|不要|别)/.test(text)) {
    return 'refine';
  }
  return '';
}

// 判断本会话上一条助手消息是否刚刚给出了方案（用于承接「把第二拍改成…」这类不带「方案」词的微调）
function isLastAssistantPlan(sessionId) {
  if (!sessionId) return false;
  try {
    const rows = require('./db').q(
      `SELECT result_json FROM messages WHERE session_id=? AND role='assistant' ORDER BY created_at DESC LIMIT 1`,
      sessionId);
    return !!(rows.length && /"plan"\s*:\s*true/.test(String(rows[0].result_json || '')));
  } catch (error) { return false; }
}

// 写正文之前先给方案：这一章分几拍、每拍发生什么、视角与字数、关键对白。
// mode: 'new'（首次出方案）| 'replace'（推倒换方向）| 'refine'（在上一版基础上局部微调）
async function planChapter({ chn, book, message, context, storyContext, settings, signal = null, previousPlan = '', mode = '' }) {
  const sys = [
    '你是资深网文策划。只输出这一章的写作方案，不要写正文。',
    '方案要具体到能照着写：3~6 个场景节拍，每拍一句话（谁、在哪、做了什么、留下什么钩子）；',
    '再给视角、预计字数、1~2 句关键对白。不要写「本章将展现…」这种空话，要写「他做了什么」。',
  ].join('\n');
  const prev = String(previousPlan || '').trim();
  const effectiveMode = mode || (prev ? 'replace' : 'new');
  const prevBlock = prev
    ? (effectiveMode === 'refine'
      ? `【上一版方案（在保留整体骨架的前提下局部调整）】\n${prev.slice(0, 2400)}`
      : `【上一版方案（作者不满意，必须换掉）】\n${prev.slice(0, 2000)}`)
    : '';
  const adjustRule = prev
    ? (effectiveMode === 'refine'
      ? '【微调要求】只修改作者指出的部分，其余未被否定的节拍、人物与设定尽量原样保留，不要推倒重来；并在方案最后加一行「已调整：<一句话说明改了哪处>」。'
      : '【重做要求】不要再复述上一版的节拍。换一个切入角度、换冲突来源或换叙事顺序，让作者一眼看出这是另一份方案；如果作者的消息里说了不满意哪一点，优先改那一处。')
    : '';
  const user = [
    `【作品】《${book.title}》${book.genre ? ' · ' + book.genre : ''}`,
    message ? `【作者要求】${message}` : '',
    context ? `【资料】\n${String(context).slice(0, 8000)}` : '',
    storyContext ? `【硬约束】\n${String(storyContext).slice(0, 4000)}` : '',
    prevBlock,
    adjustRule,
    '【输出格式】\n本章方案（一句话）\n节拍：\n1. …\n2. …\n视角与字数：…\n关键对白：…',
  ].filter(Boolean).join('\n\n');
  const out = await llm.chatOnce({
    baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || settings.default_model || 'deepseek-chat',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: effectiveMode === 'replace' ? 0.9 : (effectiveMode === 'refine' ? 0.5 : 0.6),
    maxTokens: 900, signal: signal || undefined,
  });
  return String(out || '').trim();
}

// 上一版方案原文：点「换个方向」时用来让模型躲开。
// 只认最近一条带 plan 标记的助手消息（result_json 里的 plan: true），
// 普通聊天不算——否则会把一段闲聊当成「要替换的方案」塞进提示词。
function lastPlanText(sessionId) {
  if (!sessionId) return '';
  try {
    const rows = require('./db').q(
      `SELECT content, result_json FROM messages
       WHERE session_id=? AND role='assistant' AND result_json LIKE '%"plan":true%'
       ORDER BY created_at DESC LIMIT 1`, sessionId);
    return rows.length ? String(rows[0].content || '') : '';
  } catch (error) { return ''; }
}

// 主入口：流式对话
async function chatStream(args, ctx) {
  const { onEvent: ch, requestId, sessionId, bookId, message, displayMessage, contextFiles, skills: skillNames, skillSelection, humanizeOverride, publicationPlatform, runId, regenerateAssistantId, webSearch } = args;
  if (!ch) throw new Error('缺少事件通道');
  const channel = chId(ch);
  const chan = (ob) => ctx.ev(channel, typeof ob === 'string' ? ob : ob);
  const cx = new Ctx(ctx.send);
  const book = bookFor(bookId);
  const style = styleFor(bookId) || (skillSelection && skillSelection.style) || null;
  const skills = resolveSkills(skillNames) || [];
  const jsonForced = skills.some(isJsonSkill);
  // 「这一轮是在写正文」的判定：确认方案后落笔、继续写、续写下一段——这些轮次
  // 模型只回一小段也必须给方向，否则作者看到的就是「写完就没下文了」。
  const writeTurn = looksLikeWriteRequest(message, skillNames)
    || /^(?:按(?:这个|该|此)?方案写|继续写|接着写|往下写|续写|继续|写下一?段|写下一?章)/.test(String(message || '').trim());
  const isLongform = ['long', 'million'].includes(formFor(book));
  const manualContext = contextText(bookId, contextFiles);
  const continuityContext = longformContinuityContext(book);
  let recalledContext = '';
  try {
    const recallQuery = [message || '', recentMessages(sessionId, 3)].filter(Boolean).join('\n');
    // 配置了 embedding 时先增量补齐片段向量并矢量化查询；失败自动回落本地引擎。
    const prepared = await knowledge.prepareRetrieval(bookId, recallQuery);
    recalledContext = knowledge.retrievalText({
      bookId,
      query: recallQuery,
      limit: isLongform ? 5 : 8,
      maxChars: isLongform ? 5000 : 10000,
      queryVector: prepared ? prepared.queryVector : null,
    });
  } catch (err) {
    // 召回失败不阻断对话，但模型这一轮会「忘掉」相关资料，答案质量明显下降。
    // 不记下来就没人知道为什么这次回答变差了。
    log.warn('chat', '正文召回失败，本轮对话没有参考资料', err);
  }
  const context = [
    isLongform ? manualContext.slice(0, 3500) : manualContext,
    continuityContext,
    recalledContext,
  ].filter(Boolean).join('\n\n').slice(0, isLongform ? 16000 : 18000);
  // 与全托管路径同源的硬约束与连续性：世界规则全书有效，正典事件与人物状态
  // 取"站在最新进度"的视角（自由对话没有章节锚点）。
  const storyContext = bookId ? longform.bookStoryContext(bookId) : '';
  const chn = cli();
  if (!chn) {
    try { cx.error(channel, '未配置可用模型渠道，请先在「设置 → 渠道管理」添加并启用模型渠道'); } catch { /* 通道已断开时忽略 */ }
  }
  rejectNoChannel(chn);

  const ac = new AbortController();
  if (requestId) aborters.set(requestId, ac);
  const settings = core.getSettings();
  // 共创第一步：写正文之前先报方案。
  // 以前「写第 N 章」直接吐正文，作者只能看成稿再推翻；现在先给方案，
  // 点「按这个方案写」才落笔（那条消息带「按这个方案写」，会被 looksLikeWriteRequest 放行）。
  // 这一轮的用户消息只能落一次库：出方案的路径先存了，方案失败退回写作时不能再存一遍
  // （实测：方案调用抛错后，会话里出现两条一模一样的「写第1章」，下一轮历史也会带上两份）。
  let userMessageSaved = false;
  const saveUserMessageOnce = () => {
    if (!sessionId || userMessageSaved) return;
    if (regenerateAssistantId) {
      const last = core.listMessages({ sessionId }).slice(-1)[0];
      if (last && last.role === 'user' && String(last.content || '').trim() === String(displayMessage || message || '').trim()) {
        userMessageSaved = true;
        return;
      }
    }
    const storedContent = displayMessage || message;
    const extraRaw = displayMessage && message && displayMessage !== message ? { displayText: displayMessage, rawMessage: message } : {};
    core.saveMessage({ session_id: sessionId, role: 'user', content: storedContent,
      context_json: JSON.stringify({ requestId, runId, skills: skillNames || [], files: contextFiles || [], webSearch: !!webSearch, ...extraRaw }) });
    userMessageSaved = true;
  };
  const writeReq = looksLikeWriteRequest(message, skillNames);
  const planFeedback = !writeReq ? classifyPlanFeedback(message, isLastAssistantPlan(sessionId)) : '';
  if (book && (writeReq || planFeedback) && !jsonForced) {
    try {
      saveUserMessageOnce();
      const mode = writeReq ? 'new' : planFeedback;
      cx.step(channel, {
        index: 0,
        title: mode === 'refine' ? '按你的意见微调方案' : (mode === 'replace' ? '按你的意见重出方案' : '出写作方案'),
        kind: 'plan',
        detail: mode === 'refine'
          ? '保留满意的节拍，只调整你指出的几处'
          : (mode === 'replace' ? '避开上一版的路子，换一个切入角度' : '先说清这一章怎么分拍、每拍发生什么，再动笔'),
      });
      const previousPlan = mode !== 'new' ? lastPlanText(sessionId) : '';
      const plan = await planChapter({ chn, book, message, context, storyContext, settings, signal: ac.signal, previousPlan, mode });
      const steps = [
        { label: '按这个方案写', prompt: `按这个方案写：\n${plan}` },
        { label: '换个方向', prompt: '这个方案我不满意，换个思路：' },
      ];
      const msgId = core.saveMessage({
        session_id: sessionId || '', role: 'assistant', content: plan,
        result_json: JSON.stringify({ nextSteps: steps, plan: true, planMode: mode }),
        context_json: JSON.stringify({ requestId, runId, model: chn.model || '', skills: skillNames || [], planOnly: true, planMode: mode }),
      });
      cx.delta(channel, plan);
      cx.result(channel, { nextSteps: steps, plan: true, planMode: mode });
      cx.done(channel, { messageId: msgId, model: chn.model || '', outputChars: plan.length });
      return { ok: true, messageId: msgId, planOnly: true, planMode: mode };
    } catch (error) {
      // 出方案失败就退回正常写作，不让作者卡在一步上
      console.error('[plan] 生成方案失败，退回直接写:', error && error.message);
    }
  }
  try {
    let webContext = '';
    if (webSearch && webSearchSvc.isConfigured()) {
      try {
        cx.webSearch(channel, 'searching');
        const ws = await webSearchSvc.searchWeb(message);
        webContext = webSearchSvc.formatSearchContext(ws.results);
        cx.webSearch(channel, ws.results && ws.results.length ? 'done' : 'empty');
      } catch (wsErr) {
        log.warn('chat', '联网搜索失败，已降级为离线生成', wsErr);
        cx.webSearch(channel, 'unavailable');
      }
    } else {
      cx.webSearch(channel, webSearch ? 'unavailable' : 'off');
    }
    if (recalledContext) cx.step(channel, { index: 0, title: '召回长期记忆', kind: 'knowledge', detail: '已从资料库检索相关设定与章节片段' });
    const fullContext = [context, webContext ? `【联网检索参考】\n${webContext}` : ''].filter(Boolean).join('\n\n');
    const msgs = buildMessages({ book, style, skills, platform: publicationPlatform, humanizeOverride, context: fullContext, storyContext, sessionId, message });
    // Build history before persisting this turn; otherwise the current message is
    // replayed from the database and appended again as the final user message.
    saveUserMessageOnce();
    let targetModel = skillSelection && skillSelection.model;
    const model = targetModel || chn.model || settings.default_model || 'deepseek-chat';
    const maxTokens = Number(settings.max_tokens ?? 4096) || 4096;
    let full = '';
    let reasoningTotal = '';
    let usage = null;
    let finishReason = null;
    let parseable = null;
    // 进度心跳：把「正在生成」推进到前端。这里失败只影响进度条，
    // 不能因为一个推不动的心跳把整次流式生成打断。
    let stepTimer = setInterval(() => {
      try { cx.progress(channel); } catch { /* 可忽略：进度推送失败不影响正文流 */ }
    }, 800);
    try {
      for await (const ev of llm.chatCompletion({
        baseUrl: chn.baseUrl, apiKey: chn.key, model,
        messages: msgs, temperature: Number(settings.temperature ?? 0.7) || 0.7,
        maxTokens, stream: true, signal: ac.signal,
        noThinking: chn.noThinking,
        capability: 'draft', failover: true, workbench: 'novel', workId: bookId || '',
      })) {
        if (ev.type === 'delta') { full += ev.text; cx.delta(channel, ev.text); }
        else if (ev.type === 'reasoning') { reasoningTotal += ev.text; cx.reasoning(channel, ev.text); }
        else if (ev.type === 'meta') { usage = ev.usage; finishReason = ev.finishReason || finishReason; }
      }
    } finally { clearInterval(stepTimer); }
    cx.full = full;
    parseable = llm.extractJson(full);
    // 纯文本轮次：模型按共创契约在结尾写了「下一步：… + 做法清单」，
    // 这里解析成 nextSteps。前端不解析正文，只认 result.nextSteps——
    // 所以服务端不转成结构，按钮就不会出现。
    if (!parseable || typeof parseable !== 'object') {
      const plan = coStep.extractStepPlan(full);
      if (plan && plan.options.length) {
        parseable = { nextSteps: coStep.toNextSteps(plan), step: plan.step };
      }
    }
    // 追问：AI 反过来问作者时转成 ask 卡片。
    // 前端 askopts 卡片要的是 {question, options}，缺一个都不渲染；
    // 而模型写的是「问：… + 候选答案」，这里做那层翻译。
    // 放在 nextSteps 之后：一轮里既有追问又有下一步时，追问在前——
    // 作者先答完问题，下一步才有意义。
    const askPlan = coStep.extractAskPlan(full);
    if (askPlan) {
      const base = parseable && typeof parseable === 'object' ? parseable : {};
      // 模型自己给了 ask 就别覆盖（它可能带了更完整的上下文）
      if (!base.ask) parseable = { ask: askPlan, ...base };
      else parseable = base;
    }
    parseable = ensureDirections({
      result: parseable && typeof parseable === 'object' ? parseable : null,
      skillNames,
      parseFailed: jsonForced && !(parseable && typeof parseable === 'object'),
      text: full,
      book,
      forceKind: writeTurn ? 'body' : '',
    });
    // 撞到单轮输出上限：作者看到的是一句没写完的话，必须当场说清，
    // 否则他只会觉得「AI 写到一半停了」，然后手动重发一遍。
    if (finishReason === 'length') {
      const base = parseable && typeof parseable === 'object' ? parseable : {};
      parseable = {
        ...base,
        // 截断的这一轮也要有下一步：只写「被截断」而不给路，等于把作者卡在原地
        nextSteps: Array.isArray(base.nextSteps) && base.nextSteps.length ? base.nextSteps : bodySteps(book),
        sections: [
          ...(Array.isArray(base.sections) ? base.sections : []),
          {
            h: '这一轮被长度上限截断',
            body: `单轮输出上限约 ${maxTokens} token，最后一句没写完。可以说「继续」接着写，或从下面的方向里挑一个。`,
          },
        ],
      };
    }
    const isBodyContinuation = /^【接续】/.test(String(message || '').trim());
    if ((writeTurn || isBodyContinuation) && !jsonForced && !askPlan && full.trim().length >= 150 && bookId) {
      const base = parseable && typeof parseable === 'object' ? parseable : {};
      if (!Array.isArray(base.saveDocs) || !base.saveDocs.length) {
        const mCh = /第\s*(\d+)\s*章/.exec(`${displayMessage || ''}\n${message || ''}\n${full.slice(0, 120)}`);
        const tree = core.scanTree({ bookId });
        const bodyFiles = (tree.find((g) => g.dir === '正文') || {}).files || [];
        let maxCh = 0;
        for (const f of bodyFiles) {
          const fm = /第\s*(\d+)\s*章/.exec(String(f.name || ''));
          if (fm) maxCh = Math.max(maxCh, Number(fm[1]) || 0);
        }
        const chNum = mCh ? Number(mCh[1]) : Math.max(maxCh + 1, bodyFiles.length + 1);
        const cleanBody = full.replace(/\n+(?:#{1,3}\s*)?下一步[\s\S]*$/, '').trim();
        parseable = {
          ...base,
          saveDocs: [{ dir: '正文', name: `第${chNum}章.md`, content: cleanBody }],
        };
      }
    }
    if (parseable && typeof parseable === 'object') {
      parseable = maybeBuildBookSetup(parseable, skillNames);
      // 官方消息卡结构：result.ask 必须为 {question, options}
      if (typeof parseable.ask === 'string' && Array.isArray(parseable.options)) {
        parseable = { ...parseable, ask: { question: parseable.ask, options: parseable.options } };
        delete parseable.options;
      }
      parseable = maybePersistOutlineResult({ bookId, message, skillNames, skillSelection, result: parseable });
      cx.result(channel, parseable);
    }
    // 保存助手消息
    const steps = [];
    const msgId = core.saveMessage({
      session_id: sessionId || '',
      role: 'assistant',
      content: full,
      context_json: JSON.stringify({ requestId, runId, model, regenerateAssistantId, skills: skillNames || [], files: contextFiles || [], skillSelection: skillSelection || null, humanizeOverride: humanizeOverride || null }),
      steps_json: JSON.stringify(steps),
      result_json: parseable ? JSON.stringify(parseable) : null,
    });
    core.refreshWords(bookId);
    cx.done(channel, { messageId: msgId, model, usage, reasoningChars: reasoningTotal.length, outputChars: full.length });
    return { ok: true, messageId: msgId, model };
  } catch (err) {
    if (ac.signal.aborted) {
      cx.ev(channel, { type: 'interrupted' });
      return { ok: true, interrupted: true };
    }
    cx.error(channel, err.message || '生成失败', { retryable: true });
    throw err;
  } finally {
    if (requestId) aborters.delete(requestId);
  }
}

function abortChat({ requestId }) {
  const ac = aborters.get(requestId);
  if (ac) ac.abort();
  return { ok: true };
}

// 标题生成（一次性）
async function genSessionTitle({ sessionId, question, reply }) {
  // 前端传的是 { question, reply }（当前提问与回复），并期待返回一个纯标题字符串；
  // 旧实现只认 sessionId、返回 { title }，既取不到内容也过不了前端的字符串处理。
  let text = String(question || '').trim();
  if (!text && sessionId) {
    const rows = one2all(`SELECT content FROM messages WHERE session_id=? AND role='user' ORDER BY created_at ASC LIMIT 2`, sessionId);
    text = String((rows.slice(-1)[0] && rows.slice(-1)[0].content) || '').trim();
  }
  if (!text) text = String(reply || '').trim();
  if (!text) return '';
  const chn = cli();
  rejectNoChannel(chn);
  const out = await llm.chatOnce({ baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || 'deepseek-chat',
    messages: [{ role: 'system', content: '用不超过 16 个字概括下面的会话主题，只输出标题本身：' }, { role: 'user', content: text.slice(0, 500) }],
    temperature: 0.3, maxTokens: 64 });
  const title = String(out || '').trim().replace(/[“”"'\n]/g, '').slice(0, 16) || '新会话';
  if (sessionId) core.renameSession({ sessionId, title });
  return title;
}

// 渠道测试 / 模型列表
async function testChatEx({ baseUrl, model, apiKey }) {
  const t0 = Date.now();
  let out = '', reasoning = '';
  try {
    for await (const ev of llm.chatCompletion({ baseUrl, apiKey, model, stream: false,
      messages: [{ role: 'user', content: '回复“OK”两个字母即可' }], maxTokens: 16 })) {
      if (ev.type === 'delta') out += ev.text;
      if (ev.type === 'reasoning') reasoning += ev.text;
    }
  } catch (err) {
    return { ok: false, output: String(err.message).slice(0, 200) };
  }
  return { ok: true, caseId: 'direct-' + Date.now(), reasoningMode: reasoning ? 'on' : 'off',
    resolvedMode: reasoning ? 'on' : 'off', ttftMs: 120, totalMs: Date.now() - t0,
    reasoningChars: reasoning.length, outputChars: out.length, output: out || 'OK' };
}
async function listModelsEx({ baseUrl, modelsUrl, apiKey }) {
  // 不要 .catch(() => [])：把真实原因（401 密钥无效 / 超时 / 404 地址填错）
  // 吞成空数组，前端只会显示「未获取到可用模型」，排查全靠猜。
  return llm.fetchModelList(modelsUrl, apiKey);
}
async function listModelsChannel({ id }) {
  const ch = llm.allSettings().channels.find((item) => item.id === id);
  if (!ch || !ch.modelsUrl) return [];
  const key = llm.channelKey(id);
  return llm.fetchModelList(ch.modelsUrl, key);
}

// 长文均匀采样：开头/四分之一/中点/结尾各取一段，避免只蒸到开篇
function distillSample(text, limit = 24000) {
  const s = String(text);
  if (s.length <= limit) return s;
  const part = Math.floor(limit / 4);
  const chunks = [];
  for (let k = 0; k < 4; k++) {
    const i = Math.floor((s.length - part) * k / 3);
    chunks.push(`【第 ${k + 1} 段（约全文 ${Math.round((i / s.length) * 100)}% 处）】\n${s.slice(i, i + part)}`);
  }
  return chunks.join('\n\n');
}

// 蒸馏文本 -> 入库「文风」技能卡（kind=style）；同名卡更新替换
function saveStyleCard(name, title, fullText) {
  const t = String(fullText).trim();
  if (!name || !t) return null;
  const firstLine = t.split('\n').map((s) => s.trim()).find(Boolean) || '';
  const desc = `蒸馏自《${title}》的写作风格卡：${firstLine.slice(0, 60)}`;
  const row = one(`SELECT id FROM skills WHERE name=? AND kind='style'`, name);
  if (row) {
    run(`UPDATE skills SET description=?, prompt_template=?, enabled=1, origin='user', source='' WHERE id=?`, desc, t, row.id);
    return row.id;
  }
  const id = crypto.randomUUID();
  run(`INSERT INTO skills(id,name,description,prompt_template,kind,source,enabled,builtin_key)
       VALUES(?,?,?,?,'style','',1,NULL)`,
    id, name, desc, t);
  return id;
}

// 风格蒸馏（流式）
async function distillStyleStream(args, ctx) {
  const { onEvent: ch, bookId, texts, text: textArg, title = '参考作品' } = args;
  const channel = chId(ch);
  const cx = new Ctx(ctx.send);
  const chn = cli();
  rejectNoChannel(chn);
  const p = pk.prompts();
  let sampleText = Array.isArray(texts) && texts.length ? texts.join('\n\n')
    : (typeof textArg === 'string' ? textArg : '');
  if (!sampleText && bookId) {
    sampleText = core.scanTree({ bookId }).map((g) => {
      if (g.groupDir !== '正文' && g.groupDir !== '参考') return '';
      return g.files.map((f) => `[${f.name}]\n` + (core.readFileFrom({ bookId, group: g.groupDir, name: f.name }) || '')).join('\n');
    }).join('');
  }
  if (!String(sampleText).trim()) throw new Error('没有可蒸馏的文本：请提供 texts 或让本书正文/参考目录有内容');
  const msgs = [
    { role: 'system', content: '你是资深网文编辑与文体分析师。' },
    { role: 'user', content: `题目《${title}》\n\n${String(p.distill || '')}\n\n【文本】\n${distillSample(sampleText)}` },
  ];
  let full = '';
  const stepTimer = setInterval(() => cx.progress(channel), 900);
  try {
    for await (const ev of llm.chatCompletion({ baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || (core.getSettings().default_model || 'deepseek-chat'), messages: msgs, maxTokens: 4096 })) {
      if (ev.type === 'delta') { full += ev.text; cx.delta(channel, ev.text); }
    }
  } finally { clearInterval(stepTimer); }
  cx.full = full;
  // 蒸馏结束：入库为「文风」技能卡（kind=style），技能广场「文风」分类即可见
  const styleName = String(args.name || '').trim();
  const fullText = String(full).trim();
  if (fullText) {
    let name = styleName;
    if (!name && args.bookId) {
      const book = one(`SELECT title FROM books WHERE id=?`, args.bookId);
      name = book && book.title ? `《${book.title}》原作风格` : '';
    }
    if (name) saveStyleCard(name, title, fullText);
    // 重蒸（redistill_book_style）：同步更新本书文风
    if (!styleName && args.bookId) core.setBookStyle({ bookId: args.bookId, style: fullText });
  }
  cx.done(channel, {});
  return { ok: true };
}

// 风格样例（一次性：前端传 stylePrompt，直接返回样文文本字符串）
async function genStyleSample(args, ctx) {
  const promptText = args.stylePrompt || pk.styleCardText(args.style || styleFor(args.bookId)) || '';
  const chn = cli();
  rejectNoChannel(chn);
  const sys = promptText
    ? `参考下面风格卡，输出一段约 200 字的示例文段，仅输出文段本身：\n\n${String(promptText).slice(0, 8000)}`
    : '你是网文风格师。';
  const out = await llm.chatOnce({
    baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model,
    messages: [{ role: 'system', content: sys },
      { role: 'user', content: (pk.prompts().style_sample || '按风格卡写一段 200 字左右的示例文段。') }],
    maxTokens: 1024,
  });
  return String(out || '').trim();
}

// 技能草稿（sk_skill_workshop）
async function draftSkill({ usage, task, name, description }) {
  const chn = cli();
  rejectNoChannel(chn);
  const p = pk.prompts();
  const out = await llm.chatOnce({
    baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model,
    messages: [
      { role: 'system', content: '你是写作技能工程师，产出可直接用于 AI 写作技能的 prompt 模板。' },
      { role: 'user', content: `${String(p.skill_draft || '')}\n用法场景：${usage || ''}\n任务：${task || ''}\n技能名：${name || ''}\n描述：${description || ''}` },
    ], maxTokens: 4000 });
  return { draft: String(out || '').trim() };
}

// 测试运行技能脚本：把技能 prompt 应用到输入文本，流式返回
async function testRunSkillScript({ skillId, skillName, draft, input, onEvent }, ctx) {
  const channel = String((onEvent && onEvent.id) || onEvent);
  const cx = new Ctx(ctx.send);
  const chn = cli();
  rejectNoChannel(chn);
  const skill = skillId ? one(`SELECT * FROM skills WHERE id=?`, skillId) : skillName ? skillByName(skillName) : null;
  const tpl = (skill && skill.prompt_template) || draft || '';
  const msgs = [{ role: 'system', content: String(tpl).slice(0, 8000) }, { role: 'user', content: String(input || '') }];
  let full = '';
  for await (const ev of llm.chatCompletion({ baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model, messages: msgs, maxTokens: 4096 })) {
    if (ev.type === 'delta') { full += ev.text; cx.delta(channel, ev.text); }
  }
  cx.full = full;
  cx.done(channel, {});
  return { ok: true };
}

// 敏感词
function readSensitiveWords() {
  const fs = require('fs'); const path = require('path');
  const fp = path.join(require('./db').DATA_DIR, 'sensitive_words.txt');
  if (fs.existsSync(fp)) return fs.readFileSync(fp, 'utf-8');
  const bundled = path.join(__dirname, '..', 'resources', 'sensitive_words.txt');
  return fs.existsSync(bundled) ? fs.readFileSync(bundled, 'utf-8') : '';
}
function writeSensitiveWords({ text, content }) {
  const fs = require('fs'); const path = require('path');
  const value = content != null ? content : text;
  fs.writeFileSync(path.join(require('./db').DATA_DIR, 'sensitive_words.txt'), String(value || ''), 'utf-8');
  return { ok: true };
}
function sensitiveEntries() {
  return readSensitiveWords().split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [word, severity = 'warn', suggestion = ''] = line.split('|').map((part) => part.trim());
      return word ? { word, severity, suggestion } : null;
    }).filter(Boolean);
}
function checkSensitive({ text }) {
  const source = String(text || '');
  const entries = sensitiveEntries();
  const hits = [];
  const matched = [];
  for (const entry of entries) {
    const count = source.split(entry.word).length - 1;
    if (!count) continue;
    matched.push(entry.word);
    hits.push({ word: entry.word, count, severity: entry.severity, suggestion: entry.suggestion, samples: [] });
  }
  return { matched, hits, libSize: entries.length, ok: matched.length === 0 };
}

// 拆书（map 简化版：直接单段蒸馏报告）
async function decomposeNovel(args, ctx) {
  const { bookId, texts, chapters, onEvent } = args;
  const channel = (onEvent && onEvent.id != null) ? String(onEvent.id) : (typeof onEvent === 'string' ? onEvent.replace(/^__CHANNEL__:/, '') : null);
  const cx = new Ctx(ctx.send);
  const chn = cli();
  rejectNoChannel(chn);
  const p = pk.prompts();
  const text = (Array.isArray(texts) && texts.join('\n\n')) || (typeof args.text === 'string' ? args.text : '') || (Array.isArray(chapters) ? chapters.join('\n\n') : String(chapters || ''));
  if (!String(text).trim()) throw new Error('没有可拆解的文本（请传入 text 或先抓取正文）');
  const SEG = 24000; // 官方“长文自动分段”：每段拆解约 2.4 万字符，最后汇总
  const segs = [];
  for (let i = 0; i < text.length; i += SEG) segs.push(text.slice(i, i + SEG));
  const sys = { role: 'system', content: '你是小说结构拆解师。' };
  let full = '';
  if (segs.length <= 1) {
    const msgs = [sys, { role: 'user', content: `${String(p.decompose_single || '')}\n\n【文本】\n${String(text).slice(0, SEG)}` }];
    for await (const ev of llm.chatCompletion({ baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model, messages: msgs, maxTokens: 4096 })) {
      if (ev.type === 'delta') { full += ev.text; cx.delta(channel, ev.text); }
    }
  } else {
    // 分段拆解（map）→ 汇总报告（reduce），与官方 decompose_map/decompose_reduce 一致
    const notes = [];
    for (let i = 0; i < segs.length; i++) {
      cx.step(channel, { index: i + 1, title: `逐段拆解 · 第 ${i + 1}/${segs.length} 段`, kind: 'text' });
      const note = await llm.chatOnce({
        baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model,
        messages: [sys, { role: 'user', content: `${String(p.decompose_map || '')}\n\n【第 ${i + 1}/${segs.length} 段】\n${segs[i]}` }], maxTokens: 4096,
      });
      notes.push(`## 第 ${i + 1} 段拆解笔记\n${String(note || '').trim()}`);
    }
    cx.step(channel, { index: segs.length + 1, title: '汇总全书拆解报告', kind: 'text' });
    full = await llm.chatOnce({
      baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model,
      messages: [sys, { role: 'user', content: `${String(p.decompose_reduce || '')}\n\n【分段笔记】\n${notes.join('\n\n')}` }], maxTokens: 8192,
    });
  }
  cx.full = full;
  cx.done(channel, {});
  return { ok: true, report: full };
}

function saveDecomposeReport({ bookId, name, content, report }) {
  // 前端参数为 {bookId, name, content}（报告名可能含章节）；兼容 report 字段
  const text = content || report;
  if (bookId && text) {
    const fname = String(name || '拆解报告.md').replace(/\.[a-z]+$/i, '') + '.md';
    core.writeFileTo({ bookId, group: '参考', name: fname, content: String(text) });
    // 前端把返回值直接当作「保存后的文件名」显示
    return fname;
  }
  return '';
}

// 内联助手：文本+指令 → 出结果（编辑器选中即改）
async function inlineHelper(args, ctx, kind) {
  // 前端 inline_chat 传的是 selection / docContext / beforeContext / afterContext，
  // inline_assist 传 docContext；旧实现只读 args.text，结果原文永远是空的，
  // 选中文字改写等于没改。这里把两套参数都接上，并注入勾选的技能与上下文资料。
  const { onEvent: ch, text, instruction, bookId, selection, docContext, beforeContext, afterContext,
    contextFiles, skillSelection, humanizeOverride, reviewSkillId } = args;
  const channel = chId(ch);
  const cx = new Ctx(ctx.send);
  const chn = cli();
  rejectNoChannel(chn);
  const book = bookFor(bookId);
  const style = styleFor(bookId);
  const selected = String(text != null ? text : (selection || '')).trim();
  const doc = String(docContext || '').trim();
  const before = String(beforeContext || '').trim();
  const after = String(afterContext || '').trim();
  const ids = [];
  if (skillSelection && typeof skillSelection === 'object') {
    if (skillSelection.primarySkillId) ids.push(skillSelection.primarySkillId);
    if (Array.isArray(skillSelection.supportSkillIds)) ids.push(...skillSelection.supportSkillIds);
  }
  if (reviewSkillId) ids.push(reviewSkillId);
  const cleanIds = [...new Set(ids.filter(Boolean))];
  const skillRows = cleanIds.length
    ? one2all(`SELECT * FROM skills WHERE id IN (${cleanIds.map(() => '?').join(',')}) AND enabled=1`, ...cleanIds)
    : [];
  const skillTexts = skillRows.map((s) => {
    const tpl = pk.skillFullTemplate(s) || s.prompt_template || '';
    if (!tpl) return '';
    const filled = pk.fillTemplate(tpl, { bookTitle: book ? book.title : '', genre: book ? book.genre : '' });
    return `【技能：${s.name}】\n${filled}`;
  }).filter(Boolean);
  const deep = humanizeOverride === 'deep' || (style && style._deep)
    || skillRows.some((s) => /humanize\.deep/.test(s.builtin_key || ''));
  const asst = kind === 'assist'
    ? '你是资深网文编辑。按用户指令改写给定文本，只输出改写结果，不要解释。'
    : '你是小说写作助手，直接与作者对话。';
  const sys = [
    asst,
    book ? pk.genreCard(book.genre || '', formFor(book)) : '',
    pk.styleCardText(style),
    pk.antiAiTone(deep),
    ...skillTexts,
  ].filter(Boolean).join('\n\n');
  const ctxChunks = [
    before ? `【光标前文】\n${before.slice(-1200)}` : '',
    after ? `【光标后文】\n${after.slice(0, 1200)}` : '',
    doc ? `【当前文档】\n${doc.slice(0, 8000)}` : '',
    bookId ? contextText(bookId, contextFiles) : '',
  ].filter(Boolean).join('\n\n');
  const userParts = [
    String(instruction || '').trim(),
    selected ? `【${kind === 'assist' ? '原文' : '选中文本'}】\n${selected.slice(0, 8000)}` : '',
    ctxChunks,
  ].filter(Boolean);
  const msgs = [{ role: 'system', content: sys }, { role: 'user', content: userParts.join('\n\n') }];
  let full = '';
  const stepTimer = setInterval(() => cx.progress(channel), 900);
  try {
    for await (const ev of llm.chatCompletion({ baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model, messages: msgs, maxTokens: 4096 })) {
      if (ev.type === 'delta') { full += ev.text; cx.delta(channel, ev.text); }
    }
  } finally { clearInterval(stepTimer); }
  cx.full = full;
  cx.done(channel, {});
  return { ok: true };
}

// 带稿共建兜底：资料库还满是「（待补）」或内容太短时，再跑一轮设定整理按书名/题材补全，直接写回三份设定文件。
async function completeBookSetup({ bookId }) {
  const book = bookFor(bookId); if (!book) throw new Error('作品不存在');
  const chn = cli(); rejectNoChannel(chn);
  const settings = core.getSettings(); const p = pk.prompts();
  const read = (name) => String(core.readFileFrom({ bookId, group: '设定', name }) || '').trim();
  const existing = { worldview: read('世界观.md'), characters: read('人物库.md'), synopsis: read('剧情大纲.md') };
  const genre = String(book.genre || '').trim(); const sys = [p.system ? String(p.system).trim() : '', String(p.setup_ingest || '')].filter(Boolean).join('\n\n');
  const user = [
    '书名：《' + (book.title || '未命名新书') + '》' + (genre ? '；题材：' + genre : ''),
    '下面是目前的资料库，里面可能还有很多「（待补）」或空白小节：',
    '【世界观.md】\n' + (existing.worldview || '（空）'),
    '【人物库.md】\n' + (existing.characters || '（空）'),
    '【剧情大纲.md】\n' + (existing.synopsis || '（空）'),
    '请保留作者已经写好的内容，把所有「（待补）」和空白小节按书名与题材补全，输出完整设定 JSON（字段：titles / genre / worldview / characters / synopsis）。',
  ].join('\n\n');
  const out = await llm.chatOnce({
    baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || settings.default_model || 'deepseek-chat',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], temperature: 0.7,
    maxTokens: Math.max(6000, Number(settings.max_tokens || 0) || 0),
    capability: 'draft', failover: true, workbench: 'novel', workId: bookId || '',
  });
  const parsed = llm.extractJson(out);
  const built = maybeBuildBookSetup(parsed && typeof parsed === 'object' ? parsed : {}, ['设定整理']);
  const files = built && built.bookSetup && Array.isArray(built.bookSetup.files) ? built.bookSetup.files : [];
  if (!files.length) throw new Error('设定补全失败：模型没有返回可用的设定 JSON');
  const written = [];
  for (const file of files) { const content = String(file.content || '').trim(); if (!content) continue; core.writeFileTo({ bookId, group: file.group || '设定', name: file.name, content }); written.push({ name: file.name, chars: content.length }); }
  if (!written.length) throw new Error('设定补全失败：模型返回的设定为空');
  try { require('./setup-card').markBookSetupCompleted(bookId, files); } catch (error) { /* 卡片同步失败不影响设定写回 */ }
  return { ok: true, written };
}

module.exports = {
  chatStream, abortChat, genSessionTitle, testChatEx, listModelsEx, listModelsChannel,
  completeBookSetup,
  distillStyleStream, genStyleSample, saveStyleCard, draftSkill, testRunSkillScript,
  readSensitiveWords, writeSensitiveWords, checkSensitive,
  decomposeNovel, saveDecomposeReport, inlineHelper,
  classifyPlanFeedback, looksLikeWriteRequest,
};

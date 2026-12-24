// 杂项命令：技能 CRUD / 智能写作（大纲·剧情·场景）/ 导入导出 / 在线服务降级 / 插件插件桩。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { q, one, run, transaction, DATA_DIR, BASE_DATA_DIR, DB_PATH, exec } = require('./db');
const core = require('./handlers-core');
const ai = require('./handlers-ai');
const llm = require('./llm');
const pk = require('./prompts');
const knowledge = require('./vector-store');
const longform = require('./longform-memory');
const orch = require('./longform-orchestrator');
const quality = require('./quality-gate');
const audit = require('./consistency-audit');
// 技能行映射只保留 L1 一份。这里原先自己写了一份 skillRow，与 skill-service
// 的那份各改各的，前端拿到的字段迟早对不上。
const skillService = require('./skill-service');
const { chapterNumberFromName } = require('./chapter-names');
const { parseZip, makeZip } = require('./zip');
const { resolveAllowedPath, atomicWriteFileSync, safeFileName } = require('./fs-safe');
const { readJson, readJsonObject, readJsonArray } = require('./json-safe');
// 提示词上下文组装已抽到 novel-prompt（纯函数，无外部依赖）
const novelPrompt = require('./novel-prompt');
const {
  compactText, tailText, fitTextBudget, composePromptSections,
  composeOutlinePromptContext, composeBodyPromptContext,
  continuationAnchorText, composeContinuationMessages,
  OUTLINE_PROMPT_CONTEXT_CHARS, BODY_PROMPT_CONTEXT_CHARS, CONTINUATION_ANCHOR_CHARS,
} = novelPrompt;
const crypto = require('crypto');

const uid = () => crypto.randomUUID();
const now = () => Date.now();

// ---------- 小说生成 ----------
// 已抽到 novel-generate：细纲/正文/全托管/续跑/审计是同一个闭环，
// 也是本文件唯一会长时间跑、会写盘、会花钱的部分。它和技能、导入导出、
// 离线桩没有任何关系，混在一起只会互相牵连。
const {
  genChapterOutline, batchGenerateOutlines, batchGenerateBodies, batchGenerateFull,
  cancelBatch, generationRunStatus, runConsistencyAudit,
  repairAfterBodySave, yieldBatch,
} = require('./novel-generate');



// ---------- 世界规则 / 正典事件 ----------
// 已抽到 novel-canon：只是 longform 的转发，留在 2800 行的文件里没必要。
const {
  getWorldRules, saveWorldRule, deleteWorldRule,
  getCanonEvents, saveCanonEvent, deleteCanonEvent,
} = require('./novel-canon');

// ---------- 技能 ----------
// 实现已抽到 skill-handlers：CRUD、引用文件、脚本沙箱与授权跟「生成」无关。
const skillHandlers = require('./skill-handlers');
const {
  listSkills, createSkill, updateSkill, deleteSkill, setSkillEnabled,
  readSkillRef, writeSkillRef, readSkillScript, setSkillScriptAuthorization,
  testRunSkillScript, testRunDraftScript, saveCapabilityDoc,
  createSkillFromDraft, saveDecomposeAsSkill,
} = skillHandlers;

// 续跑与场景类命令：与批量生成共用 run 状态机，但入口不同（单章重写 / 场景文档），
// 因此留在处理器层，由 novel-generate 提供底层循环。
async function resumeGenerationRun(args, ctx) {
  const runId = String(args?.runId || '');
  if (!runId) throw new Error('缺少 runId');
  const point = orch.resumePoint(runId);
  if (!point) throw new Error('生成任务不存在');
  const run = point.run;
  if (!orch.ACTIVE_STATUSES.includes(run.status)) {
    throw new Error(`任务已结束（${run.status}），无法续跑`);
  }
  if (point.fromChapter > point.toChapter) {
    return { ok: true, run, skipped: true, message: '范围内章节已全部提交，无需续跑' };
  }
  const reopened = orch.reopenChapters(runId, point.reopen);
  orch.resumeRun(runId);
  sendEvent(ctx, eventChannel(args?.onEvent), {
    type: 'step', kind: 'resume',
    title: `从第${point.fromChapter}章继续（重排 ${reopened} 章）`,
  });
  // 原任务的选项必须还原，否则续跑会静默降级：
  // 全托管（reviewMode='model'）续跑变成 local 审核、预算上限原样带回然后秒停。
  const options = run.options || {};
  let maxTokensPerRun = args?.maxTokensPerRun;
  if (maxTokensPerRun == null) {
    const original = Math.max(0, Number(options.maxTokensPerRun || 0));
    if (original > 0) {
      // 预算暂停的续跑授予一整窗新预算：已花的钱不算进新窗口，
      // 否则"续跑"只是把暂停状态再触发一遍。
      const spentBefore = run.status === 'paused_budget' ? orch.runUsage(runId).totalTokens : 0;
      maxTokensPerRun = spentBefore + original;
    } else {
      maxTokensPerRun = 0;
    }
  }
  const base = {
    bookId: run.bookId,
    fromChapter: point.fromChapter,
    toChapter: point.toChapter,
    resumeRunId: runId,
    recoverMode: args?.recoverMode || options.recoverMode || 'auto',
    maxConsecutiveFailures: args?.maxConsecutiveFailures ?? options.maxConsecutiveFailures,
    maxRetries: args?.maxRetries || run.maxRetries,
    retryBaseDelayMs: args?.retryBaseDelayMs,
    escalateRetry: args?.escalateRetry,
    maxTokensPerRun,
    onEvent: args?.onEvent,
  };
  const result = run.mode === 'outlines'
    ? await batchGenerateOutlines(base, ctx)
    : await batchGenerateBodies({
      ...base,
      reviewMode: args?.reviewMode ?? options.reviewMode,
      maxTokensPerChapter: args?.maxTokensPerChapter ?? options.maxTokensPerChapter,
      checkpointEvery: args?.checkpointEvery ?? options.checkpointEvery,
    }, ctx);
  return { ...result, resumed: true, fromChapter: point.fromChapter, reopened };
}

async function saveArcPlan({ bookId, messageId }) {
  const plan = await runSmart({
    bookId, messageId, promptKey: 'arc_plan', saveName: `剧情规划_${uid().slice(0, 4)}.md`,
    userText: pk.prompts().arc_force_deliver + '\n请给出下一段章节规划。',
  });
  run(`UPDATE messages SET result_json=? WHERE id=?`, JSON.stringify(plan.parsed ?? plan.text), messageId);
  return { ok: true, arcPlan: plan.parsed ?? plan.text };
}
function sceneSkills(skillSelection) {
  if (!skillSelection || typeof skillSelection !== 'object') return [];
  const ids = [skillSelection.primarySkillId, ...(Array.isArray(skillSelection.supportSkillIds) ? skillSelection.supportSkillIds : [])].filter(Boolean);
  if (!ids.length) return [];
  const rows = q(`SELECT * FROM skills WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
  const byId = new Map(rows.map((r) => [r.id, skillService.skillRow(r)]));
  // skillFullTemplate 读的是数据库原始字段名（builtin_key / prompt_template），
  // skillRow 已转成驼峰，这里补回别名，否则内置技能的完整工作流取不到。
  return ids.map((id) => byId.get(id)).filter((s) => s && s.enabled !== false && s.enabled !== 0)
    .map((s) => ({ ...s, builtin_key: s.builtinKey || '', prompt_template: s.promptTemplate || '' }));
}

async function genSceneBody(args, ctx) {
  const { onEvent: ch, requestId, bookId, chapterTitle, chapterBrief, sceneJson, sceneIndex, sceneCount, messageId,
    priorText, currentText, feedback, skillSelection, humanizeOverride } = args;
  const channel = typeof ch === 'string' ? ch.replace(/^__CHANNEL__:/, '') : ch && ch.id != null ? String(ch.id) : null;
  const send = (o) => ctx.send(JSON.stringify({ ch: channel, e: o }) + '\n');
  const chn = llm.activeChannel();
  if (!chn || !chn.baseUrl) throw new Error('未配置模型渠道');
  const p = pk.prompts();
  const book = one(`SELECT * FROM books WHERE id=?`, bookId);
  const style = core.getBookStyle({ bookId });
  const plan = core.getBookPlanSettings({ bookId });
  const skills = sceneSkills(skillSelection);
  const deep = humanizeOverride === 'deep' || (style && style._deep)
    || skills.some((s) => /humanize\.deep/.test(s.builtinKey || s.builtin_key || ''));
  const skillTexts = skills.map((s) => {
    const tpl = pk.skillFullTemplate(s) || s.promptTemplate || s.prompt_template || '';
    if (!tpl) return '';
    const filled = typeof pk.fillTemplate === 'function' ? pk.fillTemplate(tpl, { bookTitle: book ? book.title : '', genre: book ? book.genre : '' }) : tpl;
    return `【技能：${s.name}】\n${filled}`;
  }).filter(Boolean);
  const sys = [p.system ? String(p.system).trim() : '', pk.genreCard(book ? book.genre : '', formFor(book)), bookPlanPrompt(bookId), pk.styleCardText(style), pk.antiAiTone(deep), ...skillTexts, String(p.scene_body || ''), longform.bookStoryContext(bookId)].filter(Boolean).join('\n\n');
  const sceneTarget = plan.chapterWords && sceneCount ? Math.max(300, Math.round(plan.chapterWords / Number(sceneCount || 1))) : 0;
  const lengthText = sceneTarget ? `【场景篇幅】本场景目标约 ${sceneTarget} 字；全章约 ${plan.chapterWords} 字。` : '';
  const prior = String(priorText || '').trim();
  const draft = String(currentText || '').trim();
  const fb = String(feedback || '').trim();
  const parts = [
    `【章节】${chapterTitle || ''}`,
    `【章节摘要】${chapterBrief || ''}`,
    lengthText,
    `【场景 ${sceneIndex ?? 1}/${sceneCount ?? 1}】\n${String(sceneJson || '')}`,
  ];
  if (prior) parts.push(`【前文已确认场景（必须承接，不要重复叙述）】\n${prior.slice(-4000)}`);
  if (draft) parts.push(`【本场景当前草稿】\n${draft}`);
  if (fb) parts.push(`【作者修改意见（必须逐条落实）】\n${fb}`);
  if (draft || fb) parts.push('请基于当前草稿与作者修改意见重写本场景，保持与前文衔接；只输出本场景正文，不要解释。');
  const user = parts.filter(Boolean).join('\n');
  let full = '';
  send({ type: 'progress', chars: 0 });
  try {
    for await (const ev of llm.chatCompletion({ baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || 'deepseek-chat', messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], maxTokens: 6000 })) {
      if (ev.type === 'delta') { full += ev.text; send({ type: 'delta', text: ev.text }); }
    }
    send({ type: 'done', full, messageId: messageId || null });
  } catch (e) {
    send({ type: 'error', message: e.message });
    throw e;
  }
  return { ok: true };
}

function assembleSceneDoc({ bookId, messageId }) {
  // 前端把场景工作台存在 assistant 消息 result_json.scenePlan 里，
  // 拼章要求全部场景已确认、且没有衔接风险；返回更新后的 result JSON 字符串。
  const msg = one(`SELECT * FROM messages WHERE id=?`, messageId);
  if (!msg) throw new Error('场景消息不存在');
  const result = readJsonObject(msg.result_json, {}) || {};
  const plan = result.scenePlan;
  if (!plan || typeof plan !== 'object') throw new Error('没有可拼章的场景');
  if (plan.supersededBy) throw new Error('SCENE_SUPERSEDED');
  if (!plan.active) throw new Error('SCENE_INACTIVE');
  if (plan.assembling) throw new Error('SCENE_OPERATION_BUSY');
  const scenes = Array.isArray(plan.scenes) ? plan.scenes : [];
  if (!scenes.length) throw new Error('没有可拼章的场景');
  const unconfirmed = scenes.findIndex((s) => !s || s.status !== 'confirmed' || !String(s.text || '').trim());
  if (unconfirmed >= 0) throw new Error(`场景${unconfirmed + 1}还未确认，确认全部场景后才能拼章`);
  const stale = scenes.findIndex((s) => s && s.continuityStale);
  if (stale >= 0) throw new Error(`场景${stale + 1}的前文已变更，请先处理衔接风险后再拼章`);
  const title = String(plan.title || '新章节').replace(/[\\/:*?"<>|]/g, ' ').trim() || '新章节';
  let fileName = safeFileName(`${title}.md`, '新章节.md');
  const tree = core.scanTree({ bookId });
  const existing = ((tree.find((g) => g.groupDir === '正文') || {}).files || []).map((f) => f.name);
  if (existing.includes(fileName) && plan.assembledName !== fileName) {
    const stem = fileName.replace(/\.md$/i, '');
    for (let i = 2; i < 1000; i += 1) {
      const candidate = `${stem}（${i}）.md`;
      if (!existing.includes(candidate)) { fileName = candidate; break; }
    }
  }
  const content = scenes.map((s) => String(s.text || '').trim()).filter(Boolean).join('\n\n');
  core.writeFileTo({ bookId, group: '正文', name: fileName, content });
  const nextResult = { ...result, scenePlan: { ...plan, assembled: true, assembledName: fileName } };
  run(`UPDATE messages SET result_json=? WHERE id=?`, JSON.stringify(nextResult), messageId);
  try { repairAfterBodySave({ bookId, group: '正文', name: fileName }); }
  catch (error) { /* 长期记忆补齐失败不影响拼章结果 */ }
  return JSON.stringify(nextResult);
}

// ---------- 导入导出 ----------
function extractZipFiles(buf) {
  return parseZip(buf);
}

function importBookZip({ path: p, files, data }) {
  let buf = null;
  if (p) {
    const safePath = resolveAllowedPath(p, { mode: 'read', label: '导入文件' });
    if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) throw new Error('导入文件不存在');
    buf = fs.readFileSync(safePath);
  } else if (data) buf = Buffer.from(data, 'base64');
  else if (files && files.length) {
    // 前端直传：files [{name, content}]
    const bk = core.importBook({ title: '导入书籍', files });
    return { bookId: bk.bookId, imported: files.length };
  }
  if (!buf) throw new Error('未提供导入文件');
  const list = extractZipFiles(buf);
  const docs = list.filter((f) => /\.(md|txt)$/i.test(f.name));
  const title = path.basename((list[0] || {}).name || '', path.extname((list[0] || {}).name || ''));
  const bk = core.importBook({ title: title || '导入书籍', files: docs.map((f) => ({ name: f.name, content: f.data.toString('utf-8') })) });
  return { bookId: bk.bookId, imported: docs.length };
}

function exportBookZip({ bookId, destPath }) {
  const files = [];
  for (const g of core.scanTree({ bookId })) {
    for (const f of g.files) {
      const content = core.readFileFrom({ bookId, group: g.groupDir, name: f.name });
      files.push({ name: `${g.groupDir}/${f.name}`, data: Buffer.from(content || '', 'utf-8') });
    }
  }
  const zip = makeZip(files);
  const p = resolveAllowedPath(destPath || path.join(DATA_DIR, 'exports', `book_${String(bookId || 'book').slice(0, 8)}.zip`), { mode: 'write', label: '导出路径' });
  atomicWriteFileSync(p, zip);
  return { path: p, fileCount: files.length };
}

function sanitizeConfigValue(value) {
  if (Array.isArray(value)) return value.map(sanitizeConfigValue);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (/^(apiKey|api_key|token|authorization)$/i.test(key)) out[key] = '***';
    else if (key === 'key' && typeof item === 'string') out[key] = '***';
    else out[key] = sanitizeConfigValue(item);
  }
  return out;
}

function sanitizeConfigText(content) {
  try {
    return JSON.stringify(sanitizeConfigValue(JSON.parse(String(content || '{}'))), null, 2);
  } catch (e) {
    return content;
  }
}

function exportAllData({ destPath }) {
  // checkpoint 把 WAL 里未合并的页写回主库。没做成的话，下面复制出来的 db 文件
  // 会缺最近写入的数据——备份看起来成功、恢复时才发现少一段，这是最坏的失败方式。
  try {
    exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (err) {
    log.warn('backup', 'WAL 合并失败，备份可能缺少最近写入的数据', err);
  }
  const files = [];
  const os = require('node:os');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-backup-'));
  const outputPath = resolveAllowedPath(destPath || path.join(DATA_DIR, 'exports', 'fabula_backup.zip'), { mode: 'write', label: '备份路径' });
  try {
    if (fs.existsSync(DB_PATH)) {
      const tempDb = path.join(tempDir, 'fabula.db');
      fs.copyFileSync(DB_PATH, tempDb);
      const { DatabaseSync } = require('node:sqlite');
      const copy = new DatabaseSync(tempDb);
      copy.prepare("UPDATE settings SET value='***' WHERE key LIKE 'channel_key__%'").run();
      copy.close();
      files.push({ name: 'fabula.db', data: fs.readFileSync(tempDb) });
    }
    for (const name of ['prompts.defaults.json', 'sources.json', 'sensitive_words.txt', 'config.json']) {
      const fp = path.join(DATA_DIR, name);
      if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) continue;
      const data = name === 'config.json' ? sanitizeConfigText(fs.readFileSync(fp, 'utf-8')) : fs.readFileSync(fp);
      files.push({ name, data });
    }
    const rootConfig = path.join(__dirname, '..', 'config.json');
    if (!files.some((f) => f.name === 'config.json') && fs.existsSync(rootConfig)) {
      files.push({ name: 'config.json', data: sanitizeConfigText(fs.readFileSync(rootConfig, 'utf-8')) });
    }
    const addFolder = (folder, prefix) => {
      const walk = (abs, rel) => {
        if (!fs.existsSync(abs)) return;
        for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
          const fp = path.join(abs, entry.name);
          const nextRel = `${rel}/${entry.name}`;
          if (entry.isDirectory()) walk(fp, nextRel);
          else if (entry.isFile() && path.resolve(fp) !== path.resolve(outputPath)) files.push({ name: nextRel, data: fs.readFileSync(fp) });
        }
      };
      walk(path.join(DATA_DIR, folder), prefix);
    };
    addFolder('books', 'books');
    addFolder('versions', 'versions');
    addFolder('trash', 'trash');
    addFolder('asset_updates', 'asset_updates');
    addFolder('exports', 'exports');
    const zip = makeZip(files);
    atomicWriteFileSync(outputPath, zip);
    return { path: outputPath, fileCount: files.length };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function exportSkillMd({ id, destPath }) {
  const s = readSkillRef({ id });
  if (!s) throw new Error('技能不存在');
  const md = `# ${s.name}\n\n${s.description || ''}\n\n## 模板\n\n\`\`\`text\n${s.promptTemplate || ''}\n\`\`\`\n`;
  const p = resolveAllowedPath(destPath || path.join(DATA_DIR, 'exports', `${safeFileName(s.name, 'skill')}.md`), { mode: 'write', label: '技能导出路径' });
  atomicWriteFileSync(p, md, { encoding: 'utf-8' });
  return { path: p };
}
function exportSkillBundle({ id, destPath }) {
  const s = readSkillRef({ id });
  if (!s) throw new Error('技能不存在');
  const bundle = JSON.stringify({ kind: 'fabula-skill-bundle', version: 1, skills: [s] }, null, 2);
  const p = resolveAllowedPath(destPath || path.join(DATA_DIR, 'exports', `skill_${String(id || 'skill').slice(0, 8)}.json`), { mode: 'write', label: '技能导出路径' });
  atomicWriteFileSync(p, bundle, { encoding: 'utf-8' });
  return { path: p };
}
function inspectSkillBundle({ id, path: p, content }) {
  let j;
  try {
    const source = content != null ? String(content) : fs.readFileSync(resolveAllowedPath(p || id, { mode: 'read', label: '技能包路径' }), 'utf-8');
    j = JSON.parse(source);
  } catch (e) { throw new Error('不是有效的技能包 JSON'); }
  if (!j.skills && !j.prompt_template) throw new Error('技能包结构中缺少 skills');
  return { valid: true, skills: j.skills || [{ ...j, id: undefined }], kind: j.kind || 'fabula-skill-bundle' };
}
function installSkillBundle({ id, path: p, content, domain = '' }) {
  const info = inspectSkillBundle({ id, path: p, content });
  let n = 0;
  for (const s of info.skills) {
    if (!s || !s.name) continue;
    const targetDomain = ['novel', 'doc'].includes(String(domain || ''))
      ? String(domain)
      : (['novel', 'doc'].includes(String(s.domain || '')) ? String(s.domain) : 'novel');
    createSkill({
      name: s.name,
      description: s.description || '',
      promptTemplate: s.promptTemplate || s.prompt_template || '',
      kind: s.kind || 'imported',
      usageMode: s.usageMode || 'standalone',
      origin: 'imported',
      domain: targetDomain,
      targets: s.targets || [],
      capabilities: s.capabilities || null,
    });
    n++;
  }
  return { ok: true, added: n };
}
function reportOnlineSkillDownload() { return { ok: true }; }

function readImportFolder({ path: folder } = {}) {
  if (!folder) return [];
  const root = resolveAllowedPath(folder, { mode: 'read', label: '导入目录' });
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  const out = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(fp, rel);
      else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
        out.push({ name: rel, content: fs.readFileSync(fp, 'utf-8') });
      }
    }
  };
  walk(root);
  return out;
}

// ---------- 文件夹操作（用户自定义目录；未注册前默认返回 null 曾导致前端 .filter 崩溃） ----------
function renameFolder({ bookId, from, to }) {
  if (!bookId || !from || !to) return { ok: false, error: '缺少文件夹名' };
  const base = path.join(DATA_DIR, 'books', safeDirName(bookId));
  const fromDir = path.join(base, safeDirName(from));
  const toDir = path.join(base, safeDirName(to));
  if (!fs.existsSync(fromDir)) return { ok: false, error: `文件夹「${from}」不存在` };
  if (fs.existsSync(toDir)) return { ok: false, error: `文件夹「${to}」已存在` };
  try {
    fs.renameSync(fromDir, toDir);
  } catch (err) {
    // 原来这里吞掉异常照旧回 ok:true，前端弹「已重命名」但目录根本没动。
    log.warn('files', `重命名文件夹 ${from} → ${to} 失败`, err);
    return { ok: false, error: `重命名失败：${err.message}` };
  }
  return { ok: true };
}
function deleteFolder({ bookId, name }) {
  if (!bookId || !name) return '';
  // 文件夹删除 = 其中所有文件逐个进文件级回收站（内容可恢复）
  const base = path.join(DATA_DIR, 'books', safeDirName(bookId), safeDirName(name));
  if (!fs.existsSync(base)) return name;
  try {
    for (const f of fs.readdirSync(base)) {
      const fp = path.join(base, f);
      if (fs.statSync(fp).isFile()) {
        const tid = crypto.randomUUID();
        const meta = { id: tid, kind: 'file', bookId, group: name, name: f, deletedAt: Date.now(), content: fs.readFileSync(fp, 'utf-8') };
        const out = path.join(DATA_DIR, 'trash', safeDirName(bookId), tid + '.json');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, JSON.stringify(meta), 'utf-8');
      }
    }
    fs.rmSync(base, { recursive: true, force: true });
  } catch (err) {
    // 删除失败必须报出来：否则界面上的文件夹还在、用户以为已经删了。
    log.warn('files', `删除文件夹 ${name} 失败`, err);
    throw new Error(`删除文件夹失败：${err.message}`);
  }
  return name; // 撤销入口（restore_trash 需 id，但前端仅 toast 撤销；真实还原走回收站视图）
}
function safeDirName(n) { return String(n || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'); }

function assetUpdateFiles(bookId) {
  const dir = path.join(ASSET_UPDATES_DIR, safeDirName(bookId));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => path.join(dir, name));
}

function inferAssetChapter(bookId, messageId, ...texts) {
  for (const text of texts) {
    const n = chapterNumberFromName(text);
    if (n) return n;
  }
  if (messageId) {
    const msg = one(`SELECT content, context_json FROM messages WHERE id=?`, messageId);
    if (msg) {
      const n = chapterNumberFromName(msg.content) || chapterNumberFromName(msg.context_json);
      if (n) return n;
    }
  }
  return 0;
}

function chapterAssetFootprint({ bookId, chapterNum }) {
  const n = Number(chapterNum) || 0;
  if (!bookId || !n) return [];
  return assetUpdateFiles(bookId).map((fp) => {
    try {
      const record = JSON.parse(fs.readFileSync(fp, 'utf-8'));
      if (Number(record.chapterNum) !== n) return null;
      return { file: record.name, entry: record.replaceSection || record.name, action: '可回滚到应用前版本' };
    } catch (e) { return null; }
  }).filter(Boolean);
}

function rollbackChapterAssets({ bookId, chapterNum }) {
  const n = Number(chapterNum) || 0;
  if (!bookId || !n) return { ok: false, restored: 0 };
  let restored = 0;
  let failed = 0;
  const records = assetUpdateFiles(bookId).map((fp) => {
    const record = readJson(fs.readFileSync(fp, 'utf-8'), null);
    return record && typeof record === 'object' ? { fp, record } : null;
  }).filter(Boolean).sort((a, b) => Number(b.record.appliedAt || 0) - Number(a.record.appliedAt || 0));
  for (const { fp, record } of records) {
    if (Number(record.chapterNum) !== n) continue;
    try {
      core.writeFileTo({ bookId, group: record.group || '设定', name: record.name, content: String(record.before ?? '') });
      fs.unlinkSync(fp);
      restored++;
    } catch (err) {
      // 回滚失败必须计数并上报：否则界面提示「已撤回」，设定文件其实还是改后的版本。
      failed++;
      log.warn('assets', `撤回第 ${n} 章的设定改动失败（${record.name}）`, err);
    }
  }
  if (failed) return { ok: false, restored, failed, error: `${failed} 个文件撤回失败，详见日志` };
  return { ok: restored > 0, restored };
}

// 应用资产提议（设定更新）：targetName 在书目录里找到即回写内容，返回前端期望的 JSON 字符串
function applyAssetUpdate({ bookId, targetName, content, messageId, proposalId, replaceSection }) {
  const t = String(targetName || '');
  const c = String(content || '');
  if (bookId && t && c) {
    // 目标组判定：同名文件先按名字归属（正文 > 细纲 > 设定 > 参考），避免重复文件跨组误写
    let group = '设定';
    const tree = core.scanTree({ bookId });
    const order = { 正文: 0, 细纲: 1, 设定: 2, 参考: 3 };
    let best = null;
    for (const g of tree) {
      if (best != null && (order[g.groupDir] ?? 9) >= (order[best] ?? 9)) continue;
      if (g.files.some((f) => f.name === t)) best = g.groupDir;
    }
    if (best != null) group = best;
    const targetFile = tree.find((g) => g.groupDir === group)?.files.find((f) => f.name === t);
    if (targetFile?.locked) {
      return JSON.stringify({ ok: false, error: '目标文件已锁定，拒绝 AI 改写', targetName: t, messageId: messageId || null });
    }
    const previous = core.readFileFrom({ bookId, group, name: t }) || '';
    let next = c;
    const section = String(replaceSection || '').replace(/^#+\s*/, '').trim();
    if (section) {
      const escaped = section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`^##+\\s*${escaped}[^\\n]*\\n[\\s\\S]*?(?=^##+\\s|(?![\\s\\S]))`, 'm');
      next = re.test(previous) ? previous.replace(re, c.trimEnd() + '\n\n') : `${previous.trimEnd()}\n\n${c}`.trim() + '\n';
    }
    core.writeFileTo({ bookId, group, name: t, content: next });
    // 回写已经生效，接下来写「撤回记录」。这一步失败不影响本次改写，
    // 但会让这一章失去撤回能力——必须让前端知道，不能照旧报成功。
    let undoable = true;
    try {
      const chapterNum = inferAssetChapter(bookId, messageId, replaceSection, c, t);
      if (chapterNum) {
        const dir = path.join(ASSET_UPDATES_DIR, safeDirName(bookId));
        fs.mkdirSync(dir, { recursive: true });
        const record = {
          id: crypto.randomUUID(), bookId, chapterNum, group, name: t,
          before: previous, after: next, replaceSection: section || '', messageId: messageId || null,
          proposalId: proposalId || null, appliedAt: Date.now(),
        };
        fs.writeFileSync(path.join(dir, `${record.appliedAt}-${record.id}.json`), JSON.stringify(record), 'utf-8');
      }
    } catch (err) {
      undoable = false;
      log.warn('assets', `设定已写入但撤回记录保存失败（${t}），本次改动无法一键撤回`, err);
    }
    if (!undoable) {
      return JSON.stringify({
        ok: true, applied: true, undoable: false,
        warning: '设定已更新，但撤回记录保存失败，这次改动无法一键撤回',
        proposalId: proposalId || null, targetName: t, messageId: messageId || null, appliedAt: Date.now(),
      });
    }
  }
  return JSON.stringify({
    ok: true, applied: true, proposalId: proposalId || null,
    targetName: t, messageId: messageId || null, appliedAt: Date.now(),
  });
}

async function regenArcChapter({ bookId, chapterN, instruction }) {
  const chn = llm.activeChannel();
  if (!chn || !chn.baseUrl) throw new Error('未配置模型渠道');
  const book = one(`SELECT * FROM books WHERE id=?`, bookId);
  if (!book) throw new Error('作品不存在');
  const n = Number(chapterN) || 1;
  const p = pk.prompts();
  const context = bookContextForOutline(bookId, n, null, 16000);
  const plan = chapterPlanEntryText(bookId, n);
  const sys = [
    p.system ? String(p.system).trim() : '',
    generationContext(bookId, book, core.getBookStyle({ bookId }), 'plot'),
    String(p.arc_plan || ''),
    String(p.arc_force_deliver || ''),
    '【任务】只重推演指定章节的走向，不写正文、不追问。只输出 JSON：{"n":章号,"title":"章节标题","summary":"2~4句走向级梗概"}。',
  ].filter(Boolean).join('\n\n');
  const raw = await llm.chatOnce({
    baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || core.getSettings().default_model || 'deepseek-chat',
    messages: [{ role: 'system', content: sys }, { role: 'user', content: [
      `重推演第${n}章。`,
      plan ? `【原章节规划】\n${plan}` : '',
      instruction ? `【作者要求】${instruction}` : '',
      context ? `【本书上下文】\n${context}` : '',
    ].filter(Boolean).join('\n\n') }],
    temperature: 0.65, maxTokens: 4096,
  });
  const parsed = llm.extractJson(raw);
  if (!parsed || !String(parsed.title || '').trim() || !String(parsed.summary || '').trim()) {
    throw new Error('章节重推演没有返回有效结果');
  }
  return JSON.stringify({ n, title: String(parsed.title).trim(), summary: String(parsed.summary).trim() });
}

async function evaluateDirectModel({ caseId, reasoningMode }) {
  const chn = llm.activeChannel();
  if (!chn || !chn.baseUrl) throw new Error('未配置模型渠道');
  const started = Date.now();
  let ttftMs = 0;
  let output = '';
  let reasoning = '';
  for await (const ev of llm.chatCompletion({
    baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model || core.getSettings().default_model || 'deepseek-chat',
    messages: [{ role: 'user', content: '用一句话说明你已准备好进行小说写作评测。' }],
    stream: true, maxTokens: 256, noThinking: reasoningMode === 'fast' || chn.noThinking,
  })) {
    if (ev.type === 'reasoning') reasoning += ev.text;
    if (ev.type === 'delta') {
      if (!ttftMs) ttftMs = Date.now() - started;
      output += ev.text;
    }
  }
  return {
    caseId: caseId || 'direct-' + Date.now().toString(36),
    reasoningMode: reasoningMode || 'auto',
    resolvedMode: reasoning ? 'on' : 'off',
    ttftMs: ttftMs || (Date.now() - started),
    totalMs: Date.now() - started,
    reasoningChars: reasoning.length,
    outputChars: output.length,
    output: output.trim() || '模型已连接',
  };
}

// 导入技能包（.md 单文件）：读出内容作为 inspection
function inspectSkillMd({ path: p, content }) {
  if (content == null && (!p || !fs.existsSync(p))) return { name: '', description: '', instructions: '' };
  const text = content != null ? String(content) : fs.readFileSync(p, 'utf-8');
  return { name: path.basename(p, path.extname(p)), description: '', instructions: text };
}

// ---------- 导入通读分析（事件流：step/done/error） ----------
// LLM JSON 输出 -> 可读 markdown（不把原始 JSON 落盘到用户文件）
function unwrapImportJson(text) {
  const s = String(text || '').trim();
  if (!s.startsWith('{')) return s;
  // 模型偶尔会在 JSON 前后加说明文字，extractJson 会剥掉围栏与杂文再试一次。
  const j = llm.extractJson(s);
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    log.debug('import', '导入分析结果不是可解析的 JSON，按原文保留');
    return s;
  }
  if (Array.isArray(j.chapters)) {
    return '# 导入分析 · 章节摘要\n\n' + j.chapters.map((c) => `## ${c.title || '章节'}\n${c.summary || ''}`).join('\n\n');
  }
  if (j.worldview || j.synopsis || j.characters) {
    const parts = ['# 导入分析 · 设定资料'];
    if (j.genre) parts.push(`**题材**：${j.genre}\n`);
    if (j.worldview) parts.push(String(j.worldview).trim() + '\n');
    if (Array.isArray(j.characters) && j.characters.length) {
      parts.push('## 人物');
      for (const c of j.characters) {
        parts.push(`### ${c.name || '无名'}\n- 身份：${c.identity || ''}\n- 性格：${c.personality || ''}\n- 目标：${c.goal || ''}\n- 关系：${c.relation || ''}`);
      }
      parts.push('');
    }
    if (j.synopsis) parts.push(String(j.synopsis).trim() + '\n');
    return parts.join('\n\n');
  }
  return s;
}

function analyzeChannel(ch) {
  if (ch == null) return null;
  if (typeof ch === 'string') return ch.replace(/^__CHANNEL__:/, '');
  return ch.id != null ? String(ch.id) : null;
}

async function importAnalyze(args, ctx) {
  const { onEvent: ch, bookId } = args;
  const channel = analyzeChannel(ch);
  if (channel == null) throw new Error('缺少事件通道');
  const send = (obj) => ctx.send(JSON.stringify({ ch: channel, e: obj }) + '\n');
  const step = (index, title) => send({ type: 'step', index, title });
  if (!bookId) { send({ type: 'error', message: '缺少 bookId' }); return { ok: true }; }
  const book = one(`SELECT title FROM books WHERE id=?`, bookId);
  const tree = core.scanTree({ bookId });
  const docs = [];
  for (const g of tree) {
    if (g.groupDir !== '正文' && g.groupDir !== '参考') continue;
    for (const f of g.files) {
      const content = core.readFileFrom({ bookId, group: g.groupDir, name: f.name }) || '';
      if (content.trim()) docs.push({ name: f.name, content });
    }
  }
  if (!docs.length) { send({ type: 'error', message: '该书正文/参考目录里没有可分析的导入内容' }); return { ok: true }; }
  const p = pk.prompts();
  const chn = llm.activeChannel();
  const useLlm = !!(chn && chn.baseUrl && chn.key);
  let fullText = docs.map((d) => `## 章节标题：${d.name}\n${d.content}`).join('\n\n');
  if (fullText.length > 48000) fullText = fullText.slice(0, 48000) + '\n（后续内容过长已截断）';
  const chatOnce = (sys, user, maxTokens = 3000) => llm.chatOnce({
    baseUrl: chn.baseUrl, apiKey: chn.key, model: chn.model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], maxTokens,
  });

  // 1 通读全书（分段提取）
  step(1, '通读全书 · 第 1/1 段');
  const maps = [];
  if (useLlm) {
    const n = Math.max(1, Math.ceil(fullText.length / 12000));
    for (let k = 0; k < n; k++) {
      const seg = fullText.slice(k * 12000, (k + 1) * 12000);
      if (!seg.trim()) continue;
      try { maps.push(String(await chatOnce(String(p.import_map || ''), seg, 2048))); } catch (e) { maps.push(''); }
    }
  }
  // 2 汇总重建设定（世界观 / 人物 / 大纲）
  step(2, '汇总重建设定（世界观 / 人物 / 大纲）');
  let settingDoc = '';
  if (useLlm && maps.some(Boolean)) {
    try { settingDoc = String(await chatOnce(String(p.import_reduce || ''), maps.filter(Boolean).join('\n\n').slice(0, 24000), 3000)); } catch (e) { settingDoc = ''; }
  }
  if (settingDoc) core.writeFileTo({ bookId, group: '设定', name: '导入分析_设定.md', content: unwrapImportJson(settingDoc) });
  // 3 整理章节摘要
  step(3, '整理章节摘要');
  let summaryDoc = '';
  if (useLlm) {
    try { summaryDoc = String(await chatOnce(String(p.import_summary || ''), fullText.slice(0, 24000), 3000)); } catch (e) { summaryDoc = ''; }
  }
  if (summaryDoc) core.writeFileTo({ bookId, group: '细纲', name: '导入分析_章节摘要.md', content: unwrapImportJson(summaryDoc) });
  // 4 蒸馏原作风格
  step(4, '蒸馏原作风格');
  let styleText = '';
  if (useLlm) {
    try {
      styleText = String(await chatOnce('你是资深网文编辑与文体分析师。',
        `题目《${(book && book.title) || '导入小说'}》\n\n${String(p.distill || '')}\n\n【文本】\n${fullText.slice(0, 24000)}`, 3000));
    } catch (e) { styleText = ''; }
  }
  if (styleText) {
    const t = ((book && book.title) || '').trim();
    const base = (t && t !== '未命名新书') ? t
      : (docs[0] && docs[0].name || '导入小说').replace(/\.(md|txt)$/i, '').replace(/[_\-—：:].*第[0-9一二三四五六七八九十百]+章.*$/i, '').replace(/[_\-—：:].*$/, '');
    ai.saveStyleCard(`《${base}》原作风格`, base, styleText);
  }
  run(`INSERT INTO settings(key,value) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET value='1'`, `import_analyzed__${bookId}`);
  send({ type: 'done', full: '' });
  return { ok: true };
}

function pendingImports({ bookId } = {}) {
  if (!bookId) return false;
  try {
    const mark = one(`SELECT value FROM settings WHERE key=?`, `import_analyzed__${bookId}`);
    if (mark && mark.value === '1') return false;
    const tree = core.scanTree({ bookId });
    const files = (tree.find((g) => g.groupDir === '正文') || { files: [] }).files
      .concat((tree.find((g) => g.groupDir === '参考') || { files: [] }).files);
    return files.length > 0;
  } catch (e) { return false; }
}
function pendingDecompose() { return { text: '' }; }

// ---------- 在线服务 / 插件桩（离线降级） ----------
// 已抽到 offline-stubs 与 plugin-stub：它们与作品生成无关，
// 放在这里只会让「这个文件为什么这么长」变成一个没有答案的问题。
const {
  accountStatus, accountLogout, offlineErr, plazaList, plazaDetail,
  llmCatalog, licenseStatus, checkFeature,
  dataDir, dataDirInfo, changeDataDir,
} = require('./offline-stubs');
const { pluginStub } = require('./plugin-stub');

// 测试用的内部入口：只暴露给 test/，业务代码不从这里拿东西。
const novelContext = require('./novel-context');
const { sendEvent, eventChannel } = novelContext;
const novelGenerate = require('./novel-generate');
const ctxTest = {
  parseChapterPlanMarkdown: novelContext.parseChapterPlanMarkdown,
  parseChapterSummaryMarkdown: novelContext.parseChapterSummaryMarkdown,
  replaceChapterPlanRows: novelContext.replaceChapterPlanRows,
  ensureChapterPlansImported: novelContext.ensureChapterPlansImported,
  chapterPlanRange: novelContext.chapterPlanRange,
  chapterPlanEntries: novelContext.chapterPlanEntries,
  upsertChapterPlanEntries: novelContext.upsertChapterPlanEntries,
  materializeChapterPlan: novelContext.materializeChapterPlan,
  ensureChapterSummariesImported: novelContext.ensureChapterSummariesImported,
  replaceChapterSummaryRows: novelContext.replaceChapterSummaryRows,
  materializeChapterSummaries: novelContext.materializeChapterSummaries,
  recentChapterSummaries: novelContext.recentChapterSummaries,
  bookContextForOutline: novelContext.bookContextForOutline,
  chapterFileIndexes: novelContext.chapterFileIndexes,
  normalizeOutline: novelContext.normalizeOutline,
  yieldBatch: novelContext.yieldBatch,
};
const genTest = {
  upsertChapterSummary: novelGenerate.__test.upsertChapterSummary,
  repairChapterMemory: novelGenerate.__test.repairChapterMemory,
  existingBodyLooksUsable: novelGenerate.__test.existingBodyLooksUsable,
  shouldSkipExistingBody: novelGenerate.__test.shouldSkipExistingBody,
  bodyCharCount: novelGenerate.__test.bodyCharCount,
  composeChapterSummaryContent: novelGenerate.__test.composeChapterSummaryContent,
};


module.exports = {
  listSkills, createSkill, updateSkill, deleteSkill, setSkillEnabled, readSkillRef, writeSkillRef,
  readSkillScript, setSkillScriptAuthorization, testRunSkillScript, testRunDraftScript, saveCapabilityDoc, createSkillFromDraft, saveDecomposeAsSkill,
  genChapterOutline, batchGenerateOutlines, batchGenerateBodies, batchGenerateFull, cancelBatch, saveArcPlan, genSceneBody, assembleSceneDoc,
  generationRunStatus, resumeGenerationRun, runConsistencyAudit,
  getWorldRules, saveWorldRule, deleteWorldRule, getCanonEvents, saveCanonEvent, deleteCanonEvent,
  repairAfterBodySave,
  importBookZip, exportBookZip, exportAllData, exportSkillMd, exportSkillBundle, inspectSkillBundle,
  installSkillBundle, reportOnlineSkillDownload, readImportFolder, importAnalyze, pendingImports, pendingDecompose,
  renameFolder, deleteFolder, chapterAssetFootprint, rollbackChapterAssets, applyAssetUpdate, regenArcChapter, evaluateDirectModel, inspectSkillMd,
  accountStatus, accountLogout, offlineErr, plazaList, plazaDetail, llmCatalog, licenseStatus, checkFeature,
  dataDir, dataDirInfo, changeDataDir, pluginStub, extractZipFiles,
  // 内部函数的测试入口：实现已经分家到 novel-context / novel-generate /
  // novel-prompt，这里按原本的扁平结构合并导出，测试无需关心文件被拆到了哪里。
  __test: {
    ...ctxTest,
    ...genTest,
    composePromptSections, composeOutlinePromptContext, composeBodyPromptContext,
    composeContinuationMessages, continuationAnchorText,
    BODY_PROMPT_CONTEXT_CHARS, OUTLINE_PROMPT_CONTEXT_CHARS,
    CONTINUATION_ANCHOR_CHARS, CHAPTER_SUMMARY_CHARS: novelContext.CHAPTER_SUMMARY_CHARS,
  },
};

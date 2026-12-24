// 技能相关的 IPC 处理器：CRUD、引用文件、脚本沙箱与授权。
//
// 为什么单独一个模块：这段原来长在 handlers-misc（3000 行）里，而它和「批量生成」
// 「导入导出」没有任何关系——一个技能广场改个字段，也要在那个巨型文件里翻。
//
// 依赖方向：这里不 require handlers-core。文件读写与设置项通过 deps 注入，
// 由 registry 在装配时接上。这样它既能在测试里单独跑，也不会制造循环依赖。
'use strict';
const crypto = require('node:crypto');
const vm = require('node:vm');
const { q, one, run } = require('./db');
const skillService = require('./skill-service');

// 装配时注入：{ core }（handlers-core 的 setSetting / writeFileTo）
let deps = { core: null };
function configure(next = {}) {
  deps = { ...deps, ...next };
  return deps;
}

// 行映射统一走 skill-service，避免两份实现各改各的（见 require 处注释）。
const skillRow = skillService.skillRow;
const uid = () => crypto.randomUUID();
function listSkills() {
  return q(`SELECT * FROM skills ORDER BY origin='official' DESC, name`).map(skillRow);
}
function createSkill({ name, description = '', promptTemplate = '', kind = 'user', usageMode = 'support', origin = 'user', enabled = 1, builtinKey = '', targets = [], source = '', capabilities = null, domain = 'novel' }) {
  const id = uid();
  const dom = ['novel', 'doc'].includes(String(domain)) ? String(domain) : 'novel';
  run(`INSERT INTO skills(id,name,description,prompt_template,kind,source,enabled,builtin_key,usage_mode,origin,targets_json,capabilities_json,domain)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, name, description, promptTemplate, kind, source, enabled ? 1 : 0, builtinKey || null, usageMode, origin, JSON.stringify(targets || []),
    capabilities ? JSON.stringify(capabilities) : null, dom);
  return skillRow(one(`SELECT * FROM skills WHERE id=?`, id));
}
function updateSkill({ id, ...f }) {
  const sets = []; const args = [];
  const map = { name: 'name', description: 'description', promptTemplate: 'prompt_template', kind: 'kind', source: 'source',
    enabled: 'enabled', usageMode: 'usage_mode', origin: 'origin', builtinKey: 'builtin_key', targets: 'targets_json',
    capabilities: 'capabilities_json', domain: 'domain' };
  for (const [k, col] of Object.entries(map)) {
    if (f[k] !== undefined) {
      sets.push(`${col}=?`);
      args.push(col === 'enabled' ? (f[k] ? 1 : 0) : (col === 'targets_json' || col === 'capabilities_json') ? JSON.stringify(f[k]) : f[k]);
    }
  }
  if (sets.length) { args.push(id); run(`UPDATE skills SET ${sets.join(',')} WHERE id=?`, ...args); }
  return skillRow(one(`SELECT * FROM skills WHERE id=?`, id));
}
function deleteSkill({ id }) { run(`DELETE FROM skills WHERE id=?`, id); return { ok: true }; }
function setSkillEnabled({ id, on }) { run(`UPDATE skills SET enabled=? WHERE id=?`, on ? 1 : 0, id); return { ok: true }; }
function readSkillRef({ id, name }) {
  const r = one(`SELECT * FROM skills WHERE id=?`, id);
  if (!r) return null;
  const skill = skillRow(r);
  if (name) {
    const file = skill.capabilities?.bundledRefs?.files?.find((item) => item.name === name);
    return file ? String(file.content || '') : '';
  }
  return skill;
}
function writeSkillRef({ id, name, content }) {
  const r = one(`SELECT * FROM skills WHERE id=?`, id);
  if (!r) throw new Error('技能不存在');
  const skill = skillRow(r);
  const capabilities = skill.capabilities || {};
  const bundledRefs = capabilities.bundledRefs || { files: [], totalBytes: 0 };
  const files = Array.isArray(bundledRefs.files) ? bundledRefs.files.slice() : [];
  const existing = files.find((item) => item.name === name);
  if (existing) existing.content = String(content || '');
  else files.push({ name, content: String(content || '') });
  bundledRefs.files = files;
  bundledRefs.totalBytes = files.reduce((sum, item) => sum + String(item.content || '').length, 0);
  capabilities.bundledRefs = bundledRefs;
  return updateSkill({ id, capabilities });
}

function createSkillFromDraft({ draft, name = '', description = '' }) {
  const d = draft && typeof draft === 'object' ? draft : {};
  const capabilities = {};
  const refs = Array.isArray(d.references) ? d.references : [];
  if (refs.length) {
    capabilities.bundledRefs = {
      files: refs.map((item) => ({ name: item.name, content: String(item.content || '') })),
      totalBytes: refs.reduce((sum, item) => sum + String(item.content || '').length, 0),
    };
  }
  if (d.script && d.script.source) {
    capabilities.runScript = {
      entry: 'main.js', hook: d.script.hook || 'post',
      sha256: crypto.createHash('sha256').update(String(d.script.source)).digest('hex'),
      source: String(d.script.source),
    };
  }
  return createSkill({
    name: name || d.name || '新技能',
    description: description || d.description || '',
    promptTemplate: d.instructions || d.promptTemplate || String(draft || ''),
    kind: 'method', usageMode: d.usageMode || 'standalone', origin: 'user',
    targets: Array.isArray(d.targets) ? d.targets : [],
    capabilities: Object.keys(capabilities).length ? capabilities : null,
  });
}
function saveDecomposeAsSkill({ name, description, report, skillName, skillDescription }) {
  return createSkill({
    name: skillName || name || '拆解手法',
    description: skillDescription || description || '源自拆解可借鉴手法',
    promptTemplate: '【任务】基于以下拆解报告，把手法用运用指导写成可执行的写作技能。\n\n【拆解报告】\n' + String(report || '').slice(0, 8000),
    kind: 'craft', usageMode: 'standalone', origin: 'decompose',
  });
}
function readSkillScript({ id }) {
  const r = one(`SELECT * FROM skills WHERE id=?`, id);
  if (!r) throw new Error('技能不存在');
  const capabilities = readJsonObject(r.capabilities_json, {});
  const script = capabilities.runScript;
  if (!script || !script.source) throw new Error('该技能没有脚本');
  const auth = one(`SELECT value FROM settings WHERE key=?`, `skill_script_auth__${id}`);
  return {
    source: String(script.source),
    hook: script.hook || 'post',
    declaredSha256: script.sha256 || '',
    currentSha256: crypto.createHash('sha256').update(String(script.source)).digest('hex'),
    authorized: !!(auth && auth.value === '1'),
  };
}
function setSkillScriptAuthorization({ id, allow }) {
  if (!id) throw new Error('缺少技能 id');
  deps.core.setSetting(`skill_script_auth__${id}`, allow ? '1' : '0');
  return { ok: true, authorized: !!allow };
}
function runSkillSandbox(source, input, refs) {
  const code = String(source || '').trim();
  if (!code) throw new Error('技能脚本为空');
  const context = { input: String(input || ''), refs: refs && typeof refs === 'object' ? refs : {} };
  vm.createContext(context);
  const value = new vm.Script(`${code}\n; typeof run === 'function' ? run(input, refs) : null;`, { timeout: 1000 })
    .runInContext(context, { timeout: 1000 });
  return String(value == null ? '' : value);
}
function skillScriptRefs(skill) {
  const files = skill.capabilities?.bundledRefs?.files || [];
  return Object.fromEntries(files.map((file) => [file.name, String(file.content || '')]));
}
function testRunSkillScript({ id, input }) {
  const r = one(`SELECT * FROM skills WHERE id=?`, id);
  if (!r) throw new Error('技能不存在');
  const skill = skillRow(r);
  const auth = one(`SELECT value FROM settings WHERE key=?`, `skill_script_auth__${id}`);
  if (!auth || auth.value !== '1') throw new Error('技能脚本尚未授权');
  const source = skill.capabilities?.runScript?.source;
  if (!source) throw new Error('该技能没有脚本');
  return runSkillSandbox(source, input, skillScriptRefs(skill));
}
function testRunDraftScript({ source, input, refs }) {
  return runSkillSandbox(source, input, refs || {});
}
// 前端「存入资料库」卡片（消息结果里的 saveDocs）统一走 save_capability_doc：
// 必须按调用方给的 dir/name 落盘到对应书稿目录。以前这里写死成
// 设定/能力清单.md，导致点「保存」后提示已保存、正文目录却仍然是 0，
// 还把能力清单覆盖成了正文。保留无 dir/name 时的旧行为作为兜底。
const GROUP_DIR_ALIAS = {
  设定资料: '设定', 设定: '设定', settings: '设定',
  章节细纲: '细纲', 细纲: '细纲', outline: '细纲',
  小说正文: '正文', 正文: '正文', chapters: '正文',
  参考拆解: '参考', 参考: '参考', reference: '参考',
};
function normalizeDocGroup(dir) {
  const raw = String(dir || '').trim();
  return GROUP_DIR_ALIAS[raw] || raw || '设定';
}
function saveCapabilityDoc({ bookId, dir, name, content }) {
  if (!bookId) throw new Error('缺少书籍');
  if (content == null) throw new Error('内容为空');
  const group = normalizeDocGroup(dir);
  let fileName = String(name || '').trim() || '能力清单.md';
  if (!/\.(md|txt)$/i.test(fileName)) fileName += '.md';
  const written = deps.core.writeFileTo({ bookId, group, name: fileName, content: String(content) });
  return { ok: true, group, name: fileName, ...(written || {}) };
}

module.exports = {
  configure,
  listSkills, createSkill, updateSkill, deleteSkill, setSkillEnabled,
  readSkillRef, writeSkillRef, readSkillScript, setSkillScriptAuthorization,
  testRunSkillScript, testRunDraftScript, saveCapabilityDoc,
  createSkillFromDraft, saveDecomposeAsSkill,
  runSkillSandbox, skillScriptRefs,
};

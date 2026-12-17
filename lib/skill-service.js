// 技能服务：技能卡的读写与查询。
//
// 为什么抽出来：这些是纯粹的数据访问能力，原来长在 handlers-misc（IPC 处理器层），
// 导致 doc-engine 只为调 listSkills / createSkill 就反向依赖了整个处理器层。
// 抽到 L1 后，引擎层和处理器层都来用它，依赖方向恢复单向。
//
// 注意 domain 隔离：技能分 novel / doc 两个域，取用时要显式过滤，
// 不能靠调用方各自记得加 .filter()——这正是之前「技能串台」问题的根源。
'use strict';
const crypto = require('node:crypto');
const dbmod = require('./db');
const { q, one, run } = dbmod;
const { readJsonArray, readJson } = require('./json-safe');

function uid() { return crypto.randomUUID(); }

// 数据库行 → 前端用的技能对象。
// 两个 JSON 字段（targets_json / capabilities_json）历史上可能是坏数据，
// 用 readJson 降级而不是直接 JSON.parse，避免一个坏技能卡让整个技能列表 500。
function skillRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    description: r.description || '',
    kind: r.kind || 'user',
    source: r.source || '',
    enabled: !!r.enabled,
    builtinKey: r.builtin_key || '',
    usageMode: r.usage_mode || 'support',
    origin: r.origin || 'user',
    domain: r.domain || 'novel',
    promptTemplate: r.prompt_template || '',
    targets: readJsonArray(r.targets_json, []),
    capabilities: r.capabilities_json ? readJson(r.capabilities_json, null) : null,
  };
}

// 全部技能（不限域）。需要分域时用下面的 listByDomain。
function listSkills() {
  return q(`SELECT * FROM skills ORDER BY origin='official' DESC, name`).map(skillRow);
}

// 按工作台取技能：domain 是 'doc' 或 'novel'。
// 这是隔离的唯一入口——两个工作台的技能列表都从这里出，不各自写 SQL。
function listByDomain(domain, { enabledOnly = false } = {}) {
  const dom = ['novel', 'doc'].includes(String(domain)) ? String(domain) : 'novel';
  const sql = enabledOnly
    ? `SELECT * FROM skills WHERE domain=? AND enabled=1 ORDER BY origin='official' DESC, name`
    : `SELECT * FROM skills WHERE domain=? ORDER BY origin='official' DESC, name`;
  return q(sql, dom).map(skillRow);
}

function getSkill(id) {
  return skillRow(one(`SELECT * FROM skills WHERE id=?`, id));
}

function createSkill({
  name, description = '', promptTemplate = '', kind = 'user', usageMode = 'support',
  origin = 'user', enabled = 1, builtinKey = '', targets = [], source = '',
  capabilities = null, domain = 'novel',
}) {
  const id = uid();
  const dom = ['novel', 'doc'].includes(String(domain)) ? String(domain) : 'novel';
  run(`INSERT INTO skills(id,name,description,prompt_template,kind,source,enabled,builtin_key,usage_mode,origin,targets_json,capabilities_json,domain)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, name, description, promptTemplate, kind, source, enabled ? 1 : 0, builtinKey || null, usageMode, origin,
  JSON.stringify(targets || []), capabilities ? JSON.stringify(capabilities) : null, dom);
  return getSkill(id);
}

module.exports = { skillRow, listSkills, listByDomain, getSkill, createSkill, uid };

'use strict';

// 评审的配置域：开关、预算、默认技能组合、评审团、评审库（Skill）与绑定关系。
//
// 为什么单独成模块：
// 这些全是「配置」，不是「评审」。它们只读写数据库，不调模型、不读稿件。
// 引擎在跑一轮评审时只会用它们查一次面板与技能，之后就是纯流程。
// 把它们和流程混在 1600 行的文件里，改一个默认技能要向跳 400 行才能确认影响面。
//
// 依赖方向：只依赖 db 与 llm（读渠道列表做去重提示），不依赖任何 handlers-*。

const crypto = require('node:crypto');
const { q, one, run, transaction } = require('./db');
const { readJsonArray, readJsonObject } = require('./json-safe');
const llm = require('./llm');

const MAX_REVIEWERS = 3;
const WORKBENCH_LABEL = { novel: '小说工作台', doc: '文档工作台' };
const SKILL_KINDS = { method: '评审技能', style: '评审风格', focus: '评审重点' };

function idOf(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function nowMs() { return Date.now(); }

// ---------- 设置（开关按工作台、按文档类型独立生效） ----------

function readSetting(key) {
  const row = one(`SELECT value FROM settings WHERE key=?`, String(key));
  return row ? String(row.value || '') : '';
}

function writeSetting(key, value) {
  run(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    String(key), String(value == null ? '' : value));
}

// 三级开关：全局 → 工作台 → 文档类型。任一级显式关闭即关闭；
// 都没有配置时跟随上一级。默认全局关闭（这是「可选功能」的含义）。
function isEnabled(workbench, docType = '') {
  // 关闭是「硬」的，开启是「软」的：
  // 上一级关掉，下级一律关闭——不能被下级的显式开启绕过。
  // 否则「关掉整个文档工作台」之后，之前单独开过的「申报书」还在跑，
  // 用户会认为开关失效（这正是「用户可随时关闭」这条最容易破的地方）。
  if (readSetting('review_enabled') !== '1') return false;
  const wb = readSetting(`review_scope__${workbench}`);
  if (wb === '0') return false;
  if (docType) {
    const scoped = readSetting(`review_scope__${workbench}__${docType}`);
    if (scoped === '0') return false;
    if (scoped === '1') return true;
  }
  return true;
}

function setEnabled({ enabled, workbench = '', docType = '' }) {
  const value = enabled ? '1' : '0';
  if (!workbench) {
    writeSetting('review_enabled', value);
  } else {
    // 打开任何一级作用域时同时打开全局：作者点的是「开启这一项」，
    // 如果因为总开关是关的就什么都不发生，这个按钮等于坏的。
    if (enabled) writeSetting('review_enabled', '1');
    if (!docType) writeSetting(`review_scope__${workbench}`, value);
    else writeSetting(`review_scope__${workbench}__${docType}`, value);
  }
  return { ok: true, enabled: !!enabled, workbench, docType };
}

// 三级开关的显式设置：'1' 开 / '0' 关 / '' 清除（跟随上一级）。
// 清除这一档必须有——否则一旦对某个类型设过「关」，就再也回不到「跟随工作台」。
function setScope({ workbench = '', docType = '', value = '' } = {}) {
  const v = String(value);
  // 三级各自的存储键：全局 review_enabled / 工作台 review_scope__<wb> / 类型 review_scope__<wb>__<type>
  const key = !workbench
    ? 'review_enabled'
    : (docType ? `review_scope__${workbench}__${docType}` : `review_scope__${workbench}`);
  if (v !== '0' && v !== '1') {
    // 全局没有「跟随上一级」这一档，清空即关闭
    if (key === 'review_enabled') writeSetting(key, '0');
    else run(`DELETE FROM settings WHERE key=?`, key);
    return { ok: true, cleared: true };
  }
  if (v === '1' && key !== 'review_enabled') writeSetting('review_enabled', '1');
  writeSetting(key, v);
  return { ok: true, cleared: false };
}

function enableState(workbench, docType = '') {
  return {
    global: readSetting('review_enabled') === '1',
    scoped: docType ? readSetting(`review_scope__${workbench}__${docType}`) : readSetting(`review_scope__${workbench}`),
    effective: isEnabled(workbench, docType),
  };
}

// 自动评审总预算：一次批量生成后，所有新章节/小节共用这一份额度（0 = 不限）。
// 单轮的 token 预算在评审团里设，那是「一轮最多花多少」；这里是「一次自动评审最多花多少」。
// 没有这一层，一次 500 章的生成会在作者离开电脑后连跑 30 轮，每轮都按单轮上限花。
function autoReviewBudget() {
  const raw = Math.floor(Number(readSetting('review_auto_budget')));
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function setAutoReviewBudget(value) {
  const raw = Math.floor(Number(value));
  writeSetting('review_auto_budget', String(Number.isFinite(raw) && raw > 0 ? raw : 0));
  return { ok: true, autoReviewBudget: autoReviewBudget() };
}

// ---------- 默认 Skill 组合 ----------
//
// 规范 7.3 要求「未配置时使用默认组合」。没有默认组合时，一位没配 Skill 的评审员
// 会退化成「你看着审」——它会给出一堆「可以更深入」式的空评语，这等于机制没生效。
// 默认组合写成代码常量而不是数据库行：它不该被误删，也不该在页面上被当成用户资产。
const DEFAULT_SKILLS = {
  novel: {
    method: [{
      name: '叙事审稿框架',
      body: '先通读判断能否读下去（钩子、代入感）；再拆情节、人物、世界观、节奏四项逐项给判断；'
        + '最后复核每条问题是否指向具体段落。禁止只给「好看/不好看」的整体印象。',
    }],
    style: [{
      name: '编辑口吻点评',
      body: '像资深编辑对作者说话：先肯定有效的地方（说清为什么有效），再指出问题；'
        + '每条意见控制在两句话内，给一个可立刻动手的改法。',
    }],
    focus: [{
      name: '情节与人设',
      body: '1. 每章是否有一个明确的冲突或悬念推进；\n2. 人物行为是否有动机支撑，是否存在「为剧情服务」的突兀决定；\n'
        + '3. 对话是否承担信息或性格功能，有没有纯寒暄；\n4. 节奏是否存在大段说明性文字拖慢叙事。',
    }],
  },
  doc: {
    method: [{
      name: '通用文档评审框架',
      body: '先判断文体是否成立（该有的结构有没有）；再按维度逐项检查；最后复核每条意见是否可执行。'
        + '结构缺失比措辞问题优先，事实错误比表达问题优先。',
    }],
    style: [{
      name: '严谨点评',
      body: '客观、具体、可核对：每条问题指出位置并给出改法，不用形容词代替判断，不写「建议进一步优化」这类空话。',
    }],
    focus: [{
      name: '论证与规范',
      body: '1. 每个核心判断是否有可核对的依据；\n2. 结论是否回应了开头提出的问题；\n'
        + '3. 该文体要求的必备结构是否齐全（如申报书的考核指标、论文的方法与局限）；\n4. 数字与引用是否前后一致。',
    }],
  },
};

function defaultSkillsFor(workType) {
  const family = String(workType || '').split(':')[0];
  const spec = DEFAULT_SKILLS[family] || DEFAULT_SKILLS.doc;
  const tag = (list, kind) => list.map((item) => ({ ...item, id: `builtin_${kind}`, kind, appliesTo: ['*'], builtin: true, source: 'builtin' }));
  return {
    method: tag(spec.method, 'method'),
    style: tag(spec.style, 'style'),
    focus: tag(spec.focus, 'focus'),
  };
}

// 按类型的开关状态清单：方案二要求「可只对文档工作台的申报书开启」，
// 页面上必须能一眼看到每种类型各自开没开、以及它为什么是当前这个状态。
function scopeStates(workbench, docTypes = []) {
  const global = readSetting('review_enabled') === '1';
  const wbValue = readSetting(`review_scope__${workbench}`);
  const rows = docTypes.map((docType) => {
    const own = readSetting(`review_scope__${workbench}__${docType}`);
    return {
      docType,
      // '1' 显式开 / '0' 显式关 / '' 跟随上一级
      own,
      effective: isEnabled(workbench, docType),
    };
  });
  return { global, workbench: { own: wbValue, effective: isEnabled(workbench) }, types: rows };
}

// 按作品清理评审数据：删书/删文档项目时必须调，否则 review_rounds/opinions/decisions
// 会永远留着——opinions.raw 存的是模型完整原文，删得越多库越大。
// 实现已下沉到 L1（review-store）：doc-engine 删项目时也要调它，
// 留在本文件会让两个引擎互相 require。这里保留转发以兼容既有调用方。
function deleteWorkData(payload) {
  return require('./review-store').deleteWorkData(payload);
}

// ---------- 评审团 ----------

function listChannels() {
  return llm.channelList().filter((item) => item.hasKey);
}

function channelOf(channelId) {
  const id = String(channelId || '');
  const channel = llm.channelList().find((item) => item.id === id);
  if (!channel) throw new Error(`评审员的渠道不存在：${id || '（未指定）'}`);
  const key = llm.channelKey(id);
  if (!key) throw new Error(`渠道「${channel.label}」没有可用的密钥`);
  return { id: channel.id, label: channel.label, baseUrl: channel.baseUrl, model: channel.model, key };
}

// 评审员的厂商/模型标识：按渠道自动生成通用标识。
//
// 方案四要求「以通用标识记录（如厂商甲/模型 X），仅用于区分能力差异，不展示具体名称」。
// 但标识必须**跟着渠道走**：之前表单里写死「厂商甲/厂商乙/厂商丙」，
// 换一个渠道仍然显示「甲」，两个评审团用同一条渠道却标着不同名字——
// 标识一旦和真实来源脱钩，作者就没法用它判断「这条意见是谁给的」。
const VENDOR_MARKS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛'];
const MODEL_MARKS = ['X', 'Y', 'Z', 'W', 'V', 'U'];

function genericLabelFor(channelId) {
  const id = String(channelId || '');
  if (!id) return '';
  const channels = llm.channelList();
  const index = channels.findIndex((item) => item.id === id);
  if (index < 0) return '';
  const vendor = VENDOR_MARKS[index] || String(index + 1);
  const model = MODEL_MARKS[index] || String(index + 1);
  return `厂商${vendor} / 模型 ${model}`;
}

function normalizeReviewer(raw, index) {
  return {
    id: String(raw && raw.id || '') || idOf('rv'),
    name: String(raw && raw.name || '').trim().slice(0, 24) || `评审员${index + 1}`,
    channelId: String(raw && raw.channelId || '').trim(),
    // 厂商/模型只存通用标识：界面显示「厂商甲 / 模型 X」这类占位，
    // 不把具体厂商名写进数据库与报告——这是产品表述规范，不是技术限制。
    // 标识以渠道为准：传进来的可能是旧值或占位，能对上渠道就重新生成
    modelLabel: genericLabelFor(raw && raw.channelId)
      || String(raw && raw.modelLabel || '').trim().slice(0, 40),
    persona: String(raw && raw.persona || '').trim().slice(0, 120),
    specialty: String(raw && raw.specialty || '').trim().slice(0, 200),
    style: String(raw && raw.style || '').trim().slice(0, 120),
  };
}

function savePanel({ id = '', name = '', workbench = 'doc', docType = '', reviewers = [], maxRounds = 0, tokenBudget = 0 } = {}) {
  const list = (Array.isArray(reviewers) ? reviewers : []).map(normalizeReviewer).filter((item) => item.channelId);
  if (!list.length) throw new Error('评审团至少要有一位评审员（并且要选渠道）');
  if (list.length > MAX_REVIEWERS) throw new Error(`评审团最多 ${MAX_REVIEWERS} 位评审员`);
  const seen = new Set();
  for (const reviewer of list) {
    if (seen.has(reviewer.channelId)) {
      throw new Error('同一位评审员不能重复：请为每位评审员指定不同渠道，否则「多厂商评审」退化成同一模型自评');
    }
    seen.add(reviewer.channelId);
  }
  // 渠道不同也可能指向同一服务地址与模型（同一模型的第二把密钥）。
  // 保存时就拦下来，而不是等报告出来才发现「三位评审员」其实是同一个模型自评三次。
  const endpoints = new Map();
  for (const reviewer of list) {
    const channel = llm.channelList().find((item) => item.id === reviewer.channelId);
    if (!channel) continue;
    const endpoint = `${String(channel.baseUrl || '').replace(/\/+$/, '')}::${String(channel.model || '')}`;
    if (endpoints.has(endpoint)) {
      throw new Error(`「${endpoints.get(endpoint)}」与「${reviewer.name}」指向同一服务地址与模型：这只是同一模型自评两次，请换成真正不同的厂商/模型`);
    }
    endpoints.set(endpoint, reviewer.name);
  }
  const wb = ['novel', 'doc'].includes(String(workbench)) ? String(workbench) : 'doc';
  const budget = Math.max(0, Math.min(500000, Math.floor(Number(tokenBudget) || 0)));
  const rounds = Math.max(0, Math.min(20, Number(maxRounds) || 0));
  const panelId = String(id || '') || idOf('pn');
  const stamp = nowMs();
  transaction(() => {
    const exists = one(`SELECT id FROM review_panels WHERE id=?`, panelId);
    if (exists) {
      run(`UPDATE review_panels SET name=?, workbench=?, doc_type=?, max_rounds=?, token_budget=?, updated_at=? WHERE id=?`,
        String(name || '未命名评审团').slice(0, 60), wb, String(docType || ''),
        rounds, budget, stamp, panelId);
      run(`DELETE FROM review_reviewers WHERE panel_id=?`, panelId);
    } else {
      run(`INSERT INTO review_panels(id,name,workbench,doc_type,max_rounds,token_budget,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
        panelId, String(name || '未命名评审团').slice(0, 60), wb, String(docType || ''),
        rounds, budget, stamp, stamp);
    }
    list.forEach((reviewer, index) => {
      run(`INSERT INTO review_reviewers(id,panel_id,name,channel_id,model_label,persona,specialty,style,sort,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
        reviewer.id, panelId, reviewer.name, reviewer.channelId, reviewer.modelLabel,
        reviewer.persona, reviewer.specialty, reviewer.style, index, stamp);
    });
  });
  return getPanel(panelId);
}

function getPanel(panelId) {
  const row = one(`SELECT * FROM review_panels WHERE id=?`, String(panelId || ''));
  if (!row) return null;
  const reviewers = q(`SELECT * FROM review_reviewers WHERE panel_id=? ORDER BY sort, created_at`, row.id)
    .map((item) => ({
      id: item.id, name: item.name, channelId: item.channel_id, modelLabel: item.model_label,
      persona: item.persona, specialty: item.specialty, style: item.style,
    }));
  return {
    id: row.id, name: row.name, workbench: row.workbench, docType: row.doc_type,
    maxRounds: Number(row.max_rounds) || 0,
    tokenBudget: Number(row.token_budget) || 0,
    createdAt: Number(row.created_at || 0), reviewers,
  };
}

function listPanels(workbench = '') {
  const rows = workbench
    ? q(`SELECT id FROM review_panels WHERE workbench=? ORDER BY updated_at DESC`, String(workbench))
    : q(`SELECT id FROM review_panels ORDER BY updated_at DESC`);
  return rows.map((row) => getPanel(row.id)).filter(Boolean);
}

function deletePanel(panelId) {
  const key = String(panelId || '');
  transaction(() => {
    run(`DELETE FROM review_reviewers WHERE panel_id=?`, key);
    run(`DELETE FROM review_panels WHERE id=?`, key);
  });
  return { ok: true };
}

// 独立性的可见检查：结构上已经强制「渠道互不相同」，但两个渠道如果指向
// 同一服务地址与同一模型，实质仍是同一个模型自评两次，多厂商评审名存实亡。
// 只提示不拦截：同一网关下也可能挂着不同提供方的模型，硬拦会误伤正常配置。
function panelWarnings(panel) {
  if (!panel || !Array.isArray(panel.reviewers)) return [];
  const channels = llm.channelList();
  const byId = new Map(channels.map((item) => [item.id, item]));
  const out = [];
  const groups = new Map();
  for (const reviewer of panel.reviewers) {
    const channel = byId.get(reviewer.channelId);
    if (!channel) {
      out.push(`${reviewer.name} 使用的渠道已不存在，评审时会调用失败`);
      continue;
    }
    if (!channel.hasKey) out.push(`渠道「${reviewer.name}」没有可用密钥`);
    if (!channel.model) out.push(`${reviewer.name} 的渠道没有配置模型，评审调用会失败`);
    const key = `${String(channel.baseUrl || '').replace(/\/+$/, '')}::${String(channel.model || '')}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(reviewer.name);
  }
  for (const names of groups.values()) {
    if (names.length > 1) {
      out.push(`${names.join('、')} 指向同一服务地址与模型，独立性可能不成立（很可能只是同一模型自评两次）`);
    }
  }
  // Skill 冲突也要在组建评审团时可见：等到评审跑完才发现「三句话短评」和
  // 「逐项详评」互相打架，已经付过账单了。
  const workType = panel.workbench === 'novel' ? 'novel' : (panel.docType ? `doc:${panel.docType}` : 'doc');
  for (const reviewer of panel.reviewers) {
    try {
      const skills = skillsFor({ reviewerId: reviewer.id, workType });
      for (const warning of checkCompatibility(skills)) out.push(`${reviewer.name}：${warning}`);
    } catch { /* Skill 读取失败不该让评审团页整页报错 */ }
  }
  return [...new Set(out)];
}

// 默认评审团：按工作台 + 文档类型挑第一个匹配的预设。
function defaultPanel(workbench, docType = '') {
  const panels = listPanels(workbench);
  return panels.find((panel) => panel.docType && panel.docType === docType)
    || panels.find((panel) => !panel.docType)
    || null;
}

// ---------- 评审库（Skill） ----------

function parseAppliesTo(raw) {
  if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean).slice(0, 8);
  const text = String(raw || '').trim();
  if (!text) return [];
  return text.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean).slice(0, 8);
}

// 维度权重解析：接受 "论证论据=2, 逻辑结构=1.5" 或对象。
// 空 = 各维度等权（方案 7.2 的默认值）。
function parseWeights(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      const weight = Number(value);
      if (key && Number.isFinite(weight) && weight > 0) out[String(key).slice(0, 20)] = Math.min(9, weight);
    }
    return out;
  }
  const text = String(raw || '').trim();
  if (!text) return {};
  const out = {};
  for (const part of text.split(/[,，;；\n]+/)) {
    const matched = part.match(/^\s*([^=＝:：]+)\s*[=＝:：]\s*([0-9.]+)\s*$/);
    if (!matched) continue;
    const weight = Number(matched[2]);
    if (!Number.isFinite(weight) || weight <= 0) continue;
    out[matched[1].trim().slice(0, 20)] = Math.min(9, weight);
  }
  return out;
}

// 合并多位评审员（各自 focus Skill）的权重：同一维度取最大值。
// 取最大而不是求和——权重是「这个维度相对多重要」，不是可以累加的分数。
function mergeWeights(list) {
  const out = {};
  for (const weights of list) {
    for (const [key, value] of Object.entries(weights || {})) {
      out[key] = Math.max(out[key] || 0, Number(value) || 0);
    }
  }
  return out;
}

function saveSkill({ id = '', reviewerId = '', kind = 'method', name = '', appliesTo = [], body = '', source = 'user', weights = '', enabled = null } = {}) {
  const kinds = Object.keys(SKILL_KINDS);
  const k = kinds.includes(String(kind)) ? String(kind) : 'method';
  const text = String(body || '').trim();
  if (text.length < 20) throw new Error('Skill 内容太短（至少 20 字）：太短的规则无法约束评审');
  const scopes = parseAppliesTo(appliesTo);
  if (!scopes.length) throw new Error('Skill 必须声明适用作品类型（如 novel / doc / doc:paper / *）');
  const skillId = String(id || '') || idOf('sk');
  const stamp = nowMs();
  const exists = one(`SELECT id, enabled FROM review_skills WHERE id=?`, skillId);
  const weightJson = JSON.stringify(parseWeights(weights));
  // 编辑时没传 enabled 就沿用原值：改正文不该顺带把一条停用的 Skill 重新启用。
  const enabledValue = enabled == null
    ? (exists ? Number(exists.enabled ?? 1) : 1)
    : (enabled ? 1 : 0);
  if (exists) {
    const prev = one(`SELECT * FROM review_skills WHERE id=?`, skillId);
    if (prev) {
      run(`INSERT INTO review_skill_versions(skill_id, name, kind, applies_to, body, weights, created_at)
           VALUES(?,?,?,?,?,?,?)`,
        skillId, prev.name || '', prev.kind || 'focus', prev.applies_to || '[]', prev.body || '', prev.weights || '{}', stamp);
      run(`DELETE FROM review_skill_versions WHERE skill_id=? AND id NOT IN (
           SELECT id FROM review_skill_versions WHERE skill_id=? ORDER BY created_at DESC, id DESC LIMIT 10)`,
        skillId, skillId);
    }
    run(`UPDATE review_skills SET reviewer_id=?, kind=?, name=?, applies_to=?, body=?, source=?, weights=?, enabled=?, updated_at=? WHERE id=?`,
      String(reviewerId || ''), k, String(name || '未命名 Skill').slice(0, 60), JSON.stringify(scopes),
      text.slice(0, 4000), String(source || 'user'), weightJson, enabledValue, stamp, skillId);
  } else {
    run(`INSERT INTO review_skills(id,reviewer_id,kind,name,applies_to,body,source,weights,enabled,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      skillId, String(reviewerId || ''), k, String(name || '未命名 Skill').slice(0, 60),
      JSON.stringify(scopes), text.slice(0, 4000), String(source || 'user'), weightJson, enabledValue, stamp, stamp);
  }
  return getSkill(skillId);
}

function listSkillVersions(skillId) {
  return q(`SELECT * FROM review_skill_versions WHERE skill_id=? ORDER BY created_at DESC, id DESC LIMIT 10`, String(skillId || ''))
    .map((r) => ({
      id: Number(r.id),
      skillId: r.skill_id,
      name: String(r.name || ''),
      kind: String(r.kind || 'focus'),
      appliesTo: readJsonArray(r.applies_to, []),
      body: String(r.body || ''),
      weights: readJsonObject(r.weights, {}),
      createdAt: Number(r.created_at || 0),
    }));
}

function rollbackSkillVersion({ skillId, versionId } = {}) {
  const row = one(`SELECT * FROM review_skill_versions WHERE id=? AND skill_id=?`, Number(versionId) || 0, String(skillId || ''));
  if (!row) throw new Error('历史版本不存在');
  const weightsObj = readJsonObject(row.weights, {});
  const weightsText = Object.entries(weightsObj).map(([k, v]) => `${k}=${v}`).join(', ');
  return saveSkill({
    id: row.skill_id,
    name: row.name,
    kind: row.kind,
    appliesTo: readJsonArray(row.applies_to, []),
    body: row.body,
    weights: weightsText,
  });
}

function getSkill(skillId) {
  const row = one(`SELECT * FROM review_skills WHERE id=?`, String(skillId || ''));
  if (!row) return null;
  let scopes = [];
  try { scopes = JSON.parse(row.applies_to || '[]') || []; } catch { scopes = []; }
  let weights = {};
  try { weights = JSON.parse(row.weights || '{}') || {}; } catch { weights = {}; }
  return {
    id: row.id, reviewerId: row.reviewer_id, kind: row.kind, name: row.name,
    appliesTo: Array.isArray(scopes) ? scopes : [], body: row.body, source: row.source,
    weights: weights && typeof weights === 'object' ? weights : {},
    enabled: Number(row.enabled ?? 1) !== 0,
    createdAt: Number(row.created_at || 0),
  };
}

function listSkills({ reviewerId = null, kind = '', includeDisabled = false } = {}) {
  const clauses = [];
  const args = [];
  if (reviewerId !== null) { clauses.push('reviewer_id=?'); args.push(String(reviewerId)); }
  if (kind) { clauses.push('kind=?'); args.push(String(kind)); }
  // 管理页面要看得到停用的 Skill；评审流程只取启用的那些。
  if (!includeDisabled) clauses.push('enabled=1');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return q(`SELECT id FROM review_skills ${where} ORDER BY updated_at DESC`, ...args)
    .map((row) => getSkill(row.id)).filter(Boolean);
}

function deleteSkill(skillId) {
  run(`DELETE FROM review_skills WHERE id=?`, String(skillId || ''));
  return { ok: true };
}

// 停用 / 启用：绑定关系与正文都保留，只是评审时不再使用。
function setSkillEnabled(skillId, on) {
  const key = String(skillId || '');
  if (!key) throw new Error('缺少 Skill id');
  run(`UPDATE review_skills SET enabled=?, updated_at=? WHERE id=?`, on ? 1 : 0, nowMs(), key);
  return getSkill(key);
}

// ---------- Skill 与评审员的绑定 ----------
//
// 方案 7.1/7.3 的核心是「为**某位**评审员配置这几条 Skill」——
// 只按作品类型自动匹配是不够的：同一份论文上，学术审稿人该用「论证完整性」，
// 格式审查员该用「引用与排版规范」，两者的库不能混。没有绑定，
// 三个评审员会拿到同一套标准，多厂商评审就退化成「三个模型用同一把尺子量」。
function setSkillReviewers(skillId, reviewerIds = []) {
  const key = String(skillId || '');
  if (!key) throw new Error('缺少 Skill id');
  const ids = [...new Set((Array.isArray(reviewerIds) ? reviewerIds : []).map((item) => String(item || '').trim()).filter(Boolean))];
  transaction(() => {
    run(`DELETE FROM review_reviewer_skills WHERE skill_id=?`, key);
    ids.forEach((reviewerId, index) => {
      run(`INSERT INTO review_reviewer_skills(reviewer_id, skill_id, sort) VALUES(?,?,?)`, reviewerId, key, index);
    });
  });
  return { ok: true, reviewerIds: ids };
}

function reviewerIdsOfSkill(skillId) {
  return q(`SELECT reviewer_id FROM review_reviewer_skills WHERE skill_id=? ORDER BY sort`, String(skillId || ''))
    .map((row) => String(row.reviewer_id));
}

// 一位评审员被绑定的 Skill（按绑定顺序）。
function skillsBoundTo(reviewerId) {
  const ids = q(`SELECT skill_id FROM review_reviewer_skills WHERE reviewer_id=? ORDER BY sort`, String(reviewerId || ''))
    .map((row) => String(row.skill_id));
  if (!ids.length) return [];
  const rows = q(`SELECT id FROM review_skills WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
  const byId = new Map(rows.map((row) => [String(row.id), getSkill(row.id)]));
  return ids.map((id) => byId.get(id)).filter((skill) => skill && skill.enabled !== false);
}

// 所有评审员（跨评审团），供「把这条 Skill 绑给谁」的选择器使用。
function listAllReviewers() {
  return q(`SELECT r.id, r.name, r.panel_id, p.name AS panel_name, p.workbench
    FROM review_reviewers r JOIN review_panels p ON p.id = r.panel_id
    ORDER BY p.updated_at DESC, r.sort`).map((row) => ({
    id: row.id, name: row.name, panelId: row.panel_id,
    panelName: row.panel_name, workbench: row.workbench,
  }));
}

// Skill 与作品类型匹配：'*' 通配；'doc' 匹配所有文档类型；'doc:paper' 只匹配论文。
function scopeMatches(scopes, workType) {
  const type = String(workType || '');
  const family = type.split(':')[0];
  return (scopes || []).some((scope) => {
    const value = String(scope || '').trim();
    if (!value) return false;
    if (value === '*') return true;
    if (value === type) return true;
    if (!value.includes(':') && value === family) return true;
    return false;
  });
}

// 一位评审员在某一类作品上可用的 Skill：自己的 + 共享池的。
// 取一位评审员在某类作品上该用的 Skill。
//
// 优先级：**显式绑定** > 该评审员专属库（旧数据）> 共享池 > 默认组合。
// 绑定优先是方案 7.3 的要求：用户指定了「给编辑配这三条」，就不该再被
// 自动匹配塞进别的标准。
function skillsFor({ reviewerId = '', workType = '' } = {}) {
  const bound = skillsBoundTo(reviewerId).filter((skill) => scopeMatches(skill.appliesTo, workType));
  const own = listSkills({ reviewerId: String(reviewerId || '') })
    .filter((skill) => scopeMatches(skill.appliesTo, workType));
  const shared = listSkills({ reviewerId: '' })
    .filter((skill) => scopeMatches(skill.appliesTo, workType));
  const fallback = defaultSkillsFor(workType);

  // **按类别排他**：只要这位评审员在某类上被显式绑定过，该类就只用绑定的那些，
  // 不再自动并入共享池。
  //
  // 为什么必须排他：绑定表达的是「这位评审员该用这把尺子」。如果绑定之后
  // 共享池里的同类别 Skill 还照旧并进来，那「给学术审稿人配论证检查、
  // 给格式审查员配引用规范」就落不了地——两人最终都会拿到同一套标准，
  // 多厂商评审就退化成三个模型用同一把尺子量（实测踩过）。
  const matched = { method: [], style: [], focus: [], bound: bound.map((skill) => skill.id) };
  for (const kind of ['method', 'style', 'focus']) {
    const boundOfKind = bound.filter((skill) => skill.kind === kind);
    if (boundOfKind.length) {
      matched[kind] = boundOfKind;
      continue;
    }
    // 该类没有绑定：专属库 + 共享池按 id 去重；都没有才用默认组合。
    // 空着的类别会让评审员自由发挥，而「自由发挥」在多轮评审里表现为风格漂移与空评语。
    const seen = new Set();
    for (const skill of [...own, ...shared]) {
      if (skill.kind !== kind || seen.has(skill.id)) continue;
      seen.add(skill.id);
      matched[kind].push(skill);
    }
    if (!matched[kind].length) matched[kind] = fallback[kind];
  }
  // 维度权重：来自 focus Skill（方案 7.2「各维度权重可配置」）
  matched.weights = mergeWeights(matched.focus.map((skill) => skill.weights));
  return matched;
}

// 组合校验：风格说「三句话短评」而技能要求「逐项详评」，评审员会不知道写多长。
// 这类冲突不能留给模型自己权衡——它只会挑一个执行，另一个白配。
function checkCompatibility({ method = [], style = [], focus = [] } = {}) {
  const warnings = [];
  const styleText = style.map((item) => `${item.name} ${item.body}`).join(' ');
  const methodText = method.map((item) => `${item.name} ${item.body}`).join(' ');
  if (/短评|三句|精简|一句话|极简/.test(styleText) && /逐项|详评|完整框架|分维度|逐条打分/.test(methodText)) {
    warnings.push('风格要求「简短」，但评审技能要求「逐项详评」——两者冲突，评审员会只执行其中一个。');
  }
  if (/口语|轻松|鼓励/.test(styleText) && /学术|严谨|规范/.test(methodText)) {
    warnings.push('风格偏口语化，但评审技能要求学术严谨——同一份意见会出现两种语域。');
  }
  if (!method.length && !focus.length) {
    warnings.push('没有匹配到评审技能与评审重点：评审员只能凭通用印象打分，建议至少配一项评审重点。');
  }
  if (!style.length) {
    warnings.push('没有匹配到评审风格：输出篇幅与语气不受控，三轮之间可能风格漂移。');
  }
  return warnings;
}

module.exports = {
  MAX_REVIEWERS, WORKBENCH_LABEL, SKILL_KINDS,
  idOf, nowMs, readSetting, writeSetting,
  isEnabled, setEnabled, setScope, enableState,
  autoReviewBudget, setAutoReviewBudget,
  DEFAULT_SKILLS, defaultSkillsFor, scopeStates, deleteWorkData,
  listChannels, channelOf, VENDOR_MARKS, MODEL_MARKS, genericLabelFor,
  normalizeReviewer, savePanel, getPanel, listPanels, deletePanel, panelWarnings, defaultPanel,
  parseAppliesTo, parseWeights, mergeWeights,
  saveSkill, getSkill, listSkills, deleteSkill, setSkillEnabled, listSkillVersions, rollbackSkillVersion,
  setSkillReviewers, reviewerIdsOfSkill, skillsBoundTo, listAllReviewers,
  scopeMatches, skillsFor, checkCompatibility,
};

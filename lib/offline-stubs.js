'use strict';

// 离线复刻版的「在线功能」桩：账号、广场、授权、更新检查等一律降级。
//
// 为什么单独一个模块：这些函数**没有业务逻辑**，全部是「返回一个假值」或
// 「抛一个说明离线不支持的错误」。它们原来和批量生成混在 handlers-misc 里，
// 让那个文件看起来比实际复杂得多。抽出来之后，离线与在线的边界一目了然：
// 这个文件里的每个函数，都是「在线版才有的东西」在本地的替身。
//
// 唯一的例外是 llmCatalog 与 changeDataDir：它们有真实行为（读渠道配置、
// 复制数据目录），但都属于「环境/配置」而不是「作品生成」，所以一并放在这里。

const fs = require('node:fs');
const path = require('node:path');
const { one, run, exec, DATA_DIR, BASE_DATA_DIR } = require('./db');
const { readJsonObject, readJsonArray } = require('./json-safe');
const log = require('./log');

const OFFLINE = '离线复刻版不支持该在线功能（账号/支付/广场/云同步），请使用本地功能。';

function accountStatus() {
  // 离线复刻：假装是已登录的本地账号，隐藏登录/注册入口（不连官方任何服务）
  return { loggedIn: true, profile: { nickname: '本地版', email: 'local@fabula.local', avatarUrl: '' }, local: true };
}

function accountLogout() { return { ok: true }; }

function offlineErr() { const e = new Error(OFFLINE); e.message = OFFLINE; throw e; }

function tryLogin() { offlineErr(); }

function plazaList() { return { items: [], isEnd: true }; }

function plazaDetail() { return { item: null }; }

function plazaList2() { return { items: [] }; }

function llmCatalog() {
  // 内置模型目录反代：离线版的"内置模型" = 你自有渠道的模型清单。
  // 三级回退：缓存 → settings.channels → config.json。三级都拿不到时列表就是空的，
  // 界面上表现为「一个模型都没有」，所以每一级失败都要留痕，否则无从判断卡在哪。
  let cacheBroke = false;
  try {
    const k = one(`SELECT value FROM settings WHERE key='llm_catalog_cache'`);
    const j = readJsonObject(k && k.value, {});
    if (Array.isArray(j.models) && j.models.length) {
      return { models: j.models, premium: [], enabled: true, rolloutMode: 'public' };
    }
  } catch (err) {
    cacheBroke = true;
    log.warn('catalog', '模型目录缓存读取失败，改从渠道配置聚合', err);
  }
  const modelMap = new Map();
  const addModel = (item) => {
    if (!item) return;
    if (typeof item === 'object' && item.id) {
      const id = String(item.id).trim();
      if (id && !modelMap.has(id)) modelMap.set(id, { id, name: String(item.name || id), ...item });
      return;
    }
    const id = String(item).trim();
    if (id && !modelMap.has(id)) modelMap.set(id, { id, name: id });
  };
  try {
    const rows = readJsonArray((one(`SELECT value FROM settings WHERE key='channels'`) || { value: '[]' }).value, []);
    for (const c of rows) {
      if (!c) continue;
      if (Array.isArray(c.models)) for (const m of c.models) addModel(m);
      if (c.model) addModel(c.model);
    }
  } catch (err) {
    log.warn('catalog', 'settings.channels 解析失败，模型列表可能不全', err);
  }
  try {
    const cfg = readJsonObject(fs.readFileSync(path.join(DATA_DIR, '..', 'config.json'), 'utf-8'), {});
    for (const c of cfg.channels || []) {
      if (!c) continue;
      if (Array.isArray(c.models)) for (const m of c.models) addModel(m);
      if (c.model) addModel(c.model);
    }
  } catch (err) {
    // config.json 不存在是正常情况（首次启动还没配置），只有解析坏掉才值得报。
    if (fs.existsSync(path.join(DATA_DIR, '..', 'config.json'))) {
      log.warn('catalog', 'config.json 读取失败，模型列表可能不全', err);
    }
  }
  const list = [...modelMap.values()];
  if (!list.length) {
    log.warn('catalog', `没有取到任何模型${cacheBroke ? '（且目录缓存已损坏）' : ''}：请检查渠道配置里的 models 字段`);
  }
  return { models: list, premium: [], enabled: list.length > 0, rolloutMode: 'public' };
}

function licenseStatus() {
  return { state: 'active', trialDaysLeft: 0, licensee: '', expiresAt: 0, sku: '', betaUntil: 0, purchaseUrl: '', codeRevokedNote: '' };
}

function checkFeature({ feature }) {
  const cloudish = ['sync', 'cloud', 'account', 'payment', 'plaza', 'updater', 'llm_balance', 'llm_usage', 'llm_orders', 'workshop_online'];
  if (cloudish.includes(feature)) { const e = new Error('该功能在离线复刻版中不可用'); e.message = e.message; throw e; }
  return null;
}

function dataDir() { return DATA_DIR; }

function dataDirInfo() { return { current: DATA_DIR, pending: null }; }

function changeDataDir({ newDir }) {
  if (!newDir) throw new Error('请选择新的数据目录');
  const target = path.resolve(String(newDir));
  if (target === DATA_DIR) return { ok: true, current: DATA_DIR, note: '目录未变化' };
  const insideCurrent = !path.relative(DATA_DIR, target).startsWith('..');
  const containsCurrent = !path.relative(target, DATA_DIR).startsWith('..');
  if (insideCurrent || containsCurrent) throw new Error('新数据目录不能与当前数据目录互相包含');
  fs.mkdirSync(target, { recursive: true });
  // 同 exportAllData：合并 WAL 后再整目录复制，否则目标目录里的库缺最新写入。
  try {
    exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (err) {
    log.warn('dataDir', '切换目录前 WAL 合并失败，复制出的数据可能缺少最近写入', err);
  }
  fs.cpSync(DATA_DIR, target, { recursive: true, force: false, errorOnExist: false });
  fs.mkdirSync(BASE_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(BASE_DATA_DIR, '.data_dir'), target, 'utf-8');
  const s = one(`SELECT value FROM settings WHERE key='replica_data_dir'`);
  run(`INSERT INTO settings(key,value) VALUES('replica_data_dir',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, newDir);
  return { ok: true, current: target, note: '已复制数据，重启后生效' };
}

module.exports = {
  OFFLINE,
  accountStatus, accountLogout, offlineErr, tryLogin,
  plazaList, plazaDetail, plazaList2,
  llmCatalog, licenseStatus, checkFeature,
  dataDir, dataDirInfo, changeDataDir,
};

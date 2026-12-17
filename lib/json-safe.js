// 安全 JSON 读取：数据库里的 *_json 字段是历史累积的，任何一行的内容坏掉都不该
// 让整个列表接口 500。这里把「解析失败」降级成「返回默认值」，并在开发期留下信号。
'use strict';

// 解析 JSON；失败返回 fallback（默认 null），不抛异常。
// 用法：readJson(row.issues_json, [])
function readJson(text, fallback = null) {
  if (text == null) return fallback;
  if (typeof text === 'object') return text; // 已经是对象，直接给回去
  const s = String(text).trim();
  if (!s) return fallback;
  try {
    const value = JSON.parse(s);
    return value == null ? fallback : value;
  } catch (error) {
    // 只记录一次摘要，避免坏数据把日志刷爆
    if (!warned.has(s.slice(0, 80))) {
      warned.add(s.slice(0, 80));
      if (process.env.FABULA_JSON_DEBUG === '1') {
        console.warn('[json-safe] 解析失败，已回退默认值:', error.message, '前 80 字:', s.slice(0, 80));
      }
    }
    return fallback;
  }
}

const warned = new Set();

// 解析 JSON 对象/数组，确保类型正确；类型不符也回退
function readJsonArray(text, fallback = []) {
  const value = readJson(text, fallback);
  return Array.isArray(value) ? value : fallback;
}

function readJsonObject(text, fallback = {}) {
  const value = readJson(text, fallback);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : fallback;
}

// 安全写入：把值序列化成 JSON 字符串，循环引用等异常时返回 fallback 字符串
function writeJson(value, fallback = 'null') {
  try {
    const s = JSON.stringify(value);
    return s === undefined ? fallback : s;
  } catch (error) {
    return fallback;
  }
}

module.exports = { readJson, readJsonArray, readJsonObject, writeJson };

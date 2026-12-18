'use strict';

// 可选外置联网搜索（webSearch）：默认关闭（零出网），仅当用户在 /gateway 配置了搜索端点后启用。
// 支持 SearXNG（自建）、Tavily、Brave Search、博查（Bocha）等常见接口。
const { one, run } = require('./db');
const { readJsonObject } = require('./json-safe');

const PROVIDERS = Object.freeze({
  off: '关闭（离线模式）',
  searxng: 'SearXNG（自建 JSON 接口）',
  tavily: 'Tavily Search API',
  brave: 'Brave Search API',
  bocha: '博查 Bocha Web Search',
});

function getSearchConfig() {
  const row = one(`SELECT value FROM settings WHERE key='web_search_config'`);
  const cfg = readJsonObject(row && row.value, {});
  const provider = Object.prototype.hasOwnProperty.call(PROVIDERS, cfg.provider) ? cfg.provider : 'off';
  return {
    provider,
    endpoint: String(cfg.endpoint || '').trim(),
    apiKey: String(cfg.apiKey || '').trim(),
    maxResults: Math.max(1, Math.min(10, Number(cfg.maxResults) || 5)),
  };
}

function saveSearchConfig(next = {}) {
  const prev = getSearchConfig();
  const provider = Object.prototype.hasOwnProperty.call(PROVIDERS, next.provider) ? next.provider : prev.provider;
  const saved = {
    provider,
    endpoint: String(next.endpoint != null ? next.endpoint : prev.endpoint).trim().slice(0, 300),
    apiKey: String(next.apiKey != null ? next.apiKey : prev.apiKey).trim().slice(0, 300),
    maxResults: Math.max(1, Math.min(10, Number(next.maxResults || prev.maxResults) || 5)),
  };
  run(`INSERT INTO settings(key, value) VALUES('web_search_config', ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(saved));
  return saved;
}

function isConfigured() {
  const cfg = getSearchConfig();
  if (cfg.provider === 'off') return false;
  if (cfg.provider === 'searxng') return !!cfg.endpoint;
  return !!cfg.apiKey;
}

async function searchWeb(query, { maxResults } = {}) {
  const q = String(query || '').trim();
  if (!q) return { enabled: false, results: [] };
  const cfg = getSearchConfig();
  if (!isConfigured()) return { enabled: false, results: [] };
  const limit = Math.max(1, Math.min(10, Number(maxResults || cfg.maxResults) || 5));

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('搜索超时')), 12000);
  if (timer.unref) timer.unref();

  try {
    let resp;
    if (cfg.provider === 'searxng') {
      const base = cfg.endpoint.replace(/\/+$/, '');
      const url = `${base}/search?q=${encodeURIComponent(q)}&format=json&language=zh-CN`;
      resp = await fetch(url, { headers: { Accept: 'application/json' }, signal: ac.signal });
      const data = await resp.json();
      const rows = Array.isArray(data && data.results) ? data.results.slice(0, limit) : [];
      return {
        enabled: true,
        provider: 'searxng',
        results: rows.map((r) => ({
          title: String(r.title || '').trim(),
          url: String(r.url || '').trim(),
          snippet: String(r.content || r.snippet || '').trim().slice(0, 400),
        })).filter((r) => r.title || r.snippet),
      };
    }

    if (cfg.provider === 'tavily') {
      const url = cfg.endpoint || 'https://api.tavily.com/search';
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: cfg.apiKey, query: q, max_results: limit, search_depth: 'basic' }),
        signal: ac.signal,
      });
      const data = await resp.json();
      const rows = Array.isArray(data && data.results) ? data.results.slice(0, limit) : [];
      return {
        enabled: true,
        provider: 'tavily',
        results: rows.map((r) => ({
          title: String(r.title || '').trim(),
          url: String(r.url || '').trim(),
          snippet: String(r.content || '').trim().slice(0, 400),
        })),
      };
    }

    if (cfg.provider === 'brave') {
      const base = cfg.endpoint || 'https://api.search.brave.com/res/v1/web/search';
      const url = `${base}?q=${encodeURIComponent(q)}&count=${limit}`;
      resp = await fetch(url, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': cfg.apiKey },
        signal: ac.signal,
      });
      const data = await resp.json();
      const rows = Array.isArray(data?.web?.results) ? data.web.results.slice(0, limit) : [];
      return {
        enabled: true,
        provider: 'brave',
        results: rows.map((r) => ({
          title: String(r.title || '').trim(),
          url: String(r.url || '').trim(),
          snippet: String(r.description || '').trim().slice(0, 400),
        })),
      };
    }

    if (cfg.provider === 'bocha') {
      const url = cfg.endpoint || 'https://api.bochaai.com/v1/web-search';
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({ query: q, count: limit, summary: true }),
        signal: ac.signal,
      });
      const data = await resp.json();
      const rows = Array.isArray(data?.data?.webPages?.value) ? data.data.webPages.value.slice(0, limit) : [];
      return {
        enabled: true,
        provider: 'bocha',
        results: rows.map((r) => ({
          title: String(r.name || '').trim(),
          url: String(r.url || '').trim(),
          snippet: String(r.summary || r.snippet || '').trim().slice(0, 400),
        })),
      };
    }
  } finally {
    clearTimeout(timer);
  }
  return { enabled: false, results: [] };
}

function formatSearchContext(results) {
  if (!Array.isArray(results) || !results.length) return '';
  return results.map((r, i) => `[W${i + 1}] ${r.title || '网页'}\n来源：${r.url}\n摘要：${r.snippet}`).join('\n\n');
}

module.exports = { PROVIDERS, getSearchConfig, saveSearchConfig, isConfigured, searchWeb, formatSearchContext };

'use strict';

// 在线更新引擎：检查远端新版本 → git pull --ff-only → 预检 → 重启 → 健康检查失败自动回滚。
//
// 为什么需要它：Fabula 部署在服务器或本机时，升级只能手动 git pull + 重启。
// 这里把「检查更新 / 一键更新」做成服务端能力，页面在 update-page.js，
// 重启后的健康检查与回滚由 scripts/update-runner.cjs 在独立进程里完成。
//
// 约定：
//   - 只做快进拉取（--ff-only）：部署目录有本地改动、或本地与远端分叉时直接拒绝，
//     不产生合并提交，也不会悄悄丢掉服务器上的改动；
//   - 只动代码：data/、config.json 已被 .gitignore 忽略，git pull 不会碰它们；
//   - 重启前把旧/新 commit 写入状态文件，旧进程退出后由更新助手拉起新服务并轮询
//     /healthz，失败则 git reset --hard 回滚到更新前提交；
//   - 有进程守护（systemd / pm2 / Docker）时只退出进程、由守护者拉起，助手仍会
//     观察健康状态并尝试回滚；新进程启动时也会把待确认的更新标记为完成。
//
// 开关：默认只监听回环地址的本机桌面版开启；BIND=0.0.0.0 等对外部署需显式设置
// FABULA_UPDATE_ENABLED=1（页面仍受访问口令与 CSRF 令牌保护）。

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { DATA_DIR } = require('./db');
const { readJsonObject } = require('./json-safe');
const accessGate = require('./access-gate');
const log = require('./log');

const REPO_ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(DATA_DIR, 'update-state.json');
const RUNNER = path.join(REPO_ROOT, 'scripts', 'update-runner.cjs');
const REMOTE = 'origin';
const GIT_TIMEOUT_MS = 30000;
const FETCH_TIMEOUT_MS = 8000;
const PULL_TIMEOUT_MS = 90000;
const MAX_COMMITS = 30;
const VALID_BRANCH = /^[A-Za-z0-9._/-]+$/;
const VALID_COMMIT = /^[0-9a-f]{7,40}$/i;

// 是否开启在线更新。
// 默认：只绑回环（本机桌面版）开启；对外绑定（服务器/Docker）默认关闭，需显式开启。
function isUpdateEnabled({ bind = '', env = process.env } = {}) {
  const flag = String(env.FABULA_UPDATE_ENABLED || '').trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes') return true;
  if (flag === '0' || flag === 'false' || flag === 'no') return false;
  return accessGate.isLoopbackBind(bind || env.BIND || '127.0.0.1');
}

function runCmd(file, args, { cwd = REPO_ROOT, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const out = String(stdout || '').trim();
      const err = String(stderr || '').trim();
      if (error) {
        const message = error.killed ? `${file} 执行超时` : (err || error.message || String(error));
        resolve({ ok: false, code: typeof error.code === 'number' ? error.code : 1, stdout: out, stderr: err, error: message });
        return;
      }
      resolve({ ok: true, code: 0, stdout: out, stderr: err, error: '' });
    });
  });
}

function runGit(args, opts = {}) {
  return runCmd('git', args, opts);
}

function statePathOf(opts = {}) {
  return opts.stateFile || STATE_FILE;
}

function readState(opts = {}) {
  const fp = statePathOf(opts);
  if (!fs.existsSync(fp)) return null;
  try {
    const state = readJsonObject(fs.readFileSync(fp, 'utf-8'), {});
    return state && state.phase ? state : null;
  } catch (error) {
    log.debug('update', '读取更新状态失败', error);
    return null;
  }
}

function writeState(state, opts = {}) {
  const fp = statePathOf(opts);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(state, null, 2));
  return state;
}

function clearState(opts = {}) {
  const fp = statePathOf(opts);
  try { if (fs.existsSync(fp)) fs.unlinkSync(fp); }
  catch (error) { log.debug('update', '清理更新状态失败', error); }
}

function parseCommitLine(line) {
  const parts = String(line || '').split('\x1f');
  return {
    hash: parts[0] || '',
    date: parts[1] || '',
    author: parts[2] || '',
    subject: parts.slice(3).join('\x1f') || '',
  };
}

let _updateInProgress = false;
function tryAcquireLock() {
  if (_updateInProgress) return false;
  _updateInProgress = true;
  return true;
}
function releaseLock() {
  _updateInProgress = false;
}

// 按规格从 Git 注解 tag 解析版本号（格式 vMAJOR.MINOR.PATCH）；无 tag 时回落 v0.0.0-dev (<short hash>)。
async function resolveTagAndVersion(ref, { cwd = REPO_ROOT } = {}) {
  const shortRes = await runGit(['rev-parse', '--short=7', ref], { cwd });
  const commitShort = shortRes.ok ? shortRes.stdout : '';
  const tagRes = await runGit(['describe', '--tags', '--abbrev=0', ref], { cwd });
  const tag = tagRes.ok ? String(tagRes.stdout || '').trim() : '';
  if (tag) {
    return { tag, version: tag, hasTag: true, commitShort };
  }
  return {
    tag: '',
    version: commitShort ? `v0.0.0-dev (${commitShort})` : 'v0.0.0-dev',
    hasTag: false,
    commitShort,
  };
}

// 无 .git 目录时（如 Docker 镜像 / 压缩包部署），从 package.json 或环境变量读取版本号。
function readPkgVersion(cwd = REPO_ROOT) {
  const envVer = String(process.env.FABULA_VERSION || '').trim();
  if (envVer) return envVer.startsWith('v') ? envVer : `v${envVer}`;
  try {
    const pkgPath = path.join(cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = readJsonObject(fs.readFileSync(pkgPath, 'utf-8'), {});
      const v = String(pkg && pkg.version || '').trim();
      if (v) return v.startsWith('v') ? v : `v${v}`;
    }
  } catch (error) {
    log.debug('update', '读取 package.json 版本失败', error);
  }
  return 'v0.0.0-dev';
}

async function fetchLatestGithubTag(timeoutMs = 5000) {
  try {
    const res = await fetch('https://api.github.com/repos/Messersson/fabula/tags?per_page=1', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'fabula-updater' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, error: `GitHub API HTTP ${res.status}` };
    const list = await res.json();
    const first = Array.isArray(list) && list[0];
    if (!first || !first.name) return { ok: true, tag: '', commit: '' };
    return {
      ok: true,
      tag: String(first.name).trim(),
      commit: String(first.commit && first.commit.sha || '').trim(),
    };
  } catch (error) {
    return { ok: false, error: String(error && error.message || error) };
  }
}

// 轻量读取当前版本：只读本地 HEAD 与最近 tag，不触发 fetch、不访问外网。
async function getCurrentVersion({ cwd = REPO_ROOT } = {}) {
  if (!fs.existsSync(path.join(cwd, '.git'))) {
    const pkgVer = readPkgVersion(cwd);
    return {
      ok: pkgVer !== 'v0.0.0-dev', git: false, version: pkgVer, commit: '', commitShort: '',
      commit_date: '', branch: '', tag: pkgVer !== 'v0.0.0-dev' ? pkgVer : '', hasTag: pkgVer !== 'v0.0.0-dev',
      error: '当前目录不是 Git 仓库（缺少 .git）',
    };
  }
  const [headRes, branchRes, logRes, ver] = await Promise.all([
    runGit(['rev-parse', 'HEAD'], { cwd }),
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }),
    runGit(['log', '-1', '--format=%h%x1f%ci%x1f%an%x1f%s', 'HEAD'], { cwd }),
    resolveTagAndVersion('HEAD', { cwd }),
  ]);
  const commit = headRes.ok ? headRes.stdout : '';
  const info = logRes.ok ? parseCommitLine(logRes.stdout) : null;
  return {
    ok: true,
    git: true,
    version: ver.version,
    commit,
    commitShort: ver.commitShort || commit.slice(0, 7),
    commit_date: info ? info.date : '',
    branch: branchRes.ok ? branchRes.stdout : '',
    tag: ver.tag,
    hasTag: ver.hasTag,
    error: '',
  };
}

// 检查远端是否有新版本。只读：fetch 不改工作区，可以安全地反复调用。
async function checkForUpdate({ cwd = REPO_ROOT, remote = REMOTE, doFetch = true } = {}) {
  const checked_at = new Date().toISOString();
  const pkgVer = readPkgVersion(cwd);
  const empty = {
    git: false, ok: false, branch: '', head: '', headShort: '', remoteHead: '', remoteShort: '',
    remoteRef: '', behind: 0, behind_count: 0, ahead: 0, commits: [], dirty: false, dirtyFiles: [],
    headInfo: null, remoteInfo: null, fetchError: '', error: '',
    current: { version: pkgVer, commit: '', commitShort: '', commit_date: '', tag: pkgVer !== 'v0.0.0-dev' ? pkgVer : '', hasTag: pkgVer !== 'v0.0.0-dev' },
    latest: { version: pkgVer, commit: '', commitShort: '', message: '', author: '', commit_time: '', tag: '', hasTag: false },
    has_update: false, tag_changed: false, code_only_update: false, checked_at,
  };
  if (!fs.existsSync(path.join(cwd, '.git'))) {
    if (doFetch) {
      const remoteTag = await fetchLatestGithubTag();
      if (remoteTag.ok && remoteTag.tag) {
        const tagChanged = remoteTag.tag !== pkgVer;
        return {
          ...empty,
          ok: true,
          has_update: tagChanged,
          tag_changed: tagChanged,
          latest: {
            ...empty.latest,
            version: remoteTag.tag,
            tag: remoteTag.tag,
            hasTag: true,
            commit: remoteTag.commit,
            commitShort: remoteTag.commit.slice(0, 7),
          },
          error: '当前目录不是 Git 仓库（Docker / 源码包部署），已通过 GitHub 比对版本',
        };
      }
    }
    return { ...empty, error: '当前目录不是 Git 仓库（缺少 .git），无法从仓库拉取更新' };
  }
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd });
  if (!inside.ok || inside.stdout !== 'true') {
    return { ...empty, error: inside.error ? `Git 不可用：${inside.error}` : 'Git 不可用，请确认服务器已安装 Git 并在 PATH 中' };
  }
  const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  const branch = branchRes.stdout;
  if (!branchRes.ok || !branch || branch === 'HEAD' || !VALID_BRANCH.test(branch)) {
    return { ...empty, git: true, error: '无法确定当前分支（游离 HEAD 或分支名异常），不能自动更新' };
  }
  let fetchError = '';
  if (doFetch) {
    const fetched = await runGit(['fetch', remote, '--tags', '--prune'], { cwd, timeoutMs: FETCH_TIMEOUT_MS });
    if (!fetched.ok) fetchError = fetched.error || 'git fetch 失败';
  }
  const headRes = await runGit(['rev-parse', 'HEAD'], { cwd });
  const head = headRes.ok ? headRes.stdout : '';
  const remoteRef = `${remote}/${branch}`;
  const remoteRes = await runGit(['rev-parse', remoteRef], { cwd });
  const remoteHead = remoteRes.ok ? remoteRes.stdout : '';
  const headLog = await runGit(['log', '-1', '--format=%h%x1f%ci%x1f%an%x1f%s', 'HEAD'], { cwd });
  const headInfo = headLog.ok ? parseCommitLine(headLog.stdout) : null;
  const remoteLog = remoteHead ? await runGit(['log', '-1', '--format=%h%x1f%ci%x1f%an%x1f%s', remoteRef], { cwd }) : null;
  const remoteInfo = remoteLog && remoteLog.ok ? parseCommitLine(remoteLog.stdout) : null;
  const currentVer = await resolveTagAndVersion('HEAD', { cwd });
  const latestVer = remoteHead ? await resolveTagAndVersion(remoteRef, { cwd }) : { ...currentVer };
  let behind = 0;
  let ahead = 0;
  let commits = [];
  if (remoteHead) {
    const b = await runGit(['rev-list', '--count', `HEAD..${remoteRef}`], { cwd });
    behind = b.ok ? Number(b.stdout) || 0 : 0;
    const a = await runGit(['rev-list', '--count', `${remoteRef}..HEAD`], { cwd });
    ahead = a.ok ? Number(a.stdout) || 0 : 0;
    if (behind > 0) {
      const l = await runGit(['log', '--format=%h%x1f%ci%x1f%an%x1f%s', '-n', String(MAX_COMMITS), `HEAD..${remoteRef}`], { cwd });
      if (l.ok && l.stdout) commits = l.stdout.split('\n').filter(Boolean).map(parseCommitLine);
    }
  }
  const statusRes = await runGit(['-c', 'core.fileMode=false', 'status', '--porcelain', '--untracked-files=no'], { cwd });
  const dirtyFiles = statusRes.ok && statusRes.stdout
    ? statusRes.stdout.split('\n').filter(Boolean).slice(0, 20)
    : [];
  const tagChanged = Boolean(latestVer.hasTag && latestVer.tag !== currentVer.tag);
  const hasUpdate = behind > 0 || tagChanged;
  return {
    git: true,
    ok: !fetchError,
    branch,
    head,
    headShort: head.slice(0, 7),
    remoteHead,
    remoteShort: remoteHead.slice(0, 7),
    remoteRef,
    behind,
    behind_count: behind,
    ahead,
    commits,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
    headInfo,
    remoteInfo,
    fetchError,
    error: fetchError,
    current: {
      version: currentVer.version,
      commit: head,
      commitShort: head.slice(0, 7),
      commit_date: headInfo ? headInfo.date : '',
      tag: currentVer.tag,
      hasTag: currentVer.hasTag,
    },
    latest: {
      version: latestVer.version,
      commit: remoteHead,
      commitShort: remoteHead.slice(0, 7),
      message: remoteInfo ? remoteInfo.subject : '',
      author: remoteInfo ? remoteInfo.author : '',
      commit_time: remoteInfo ? remoteInfo.date : '',
      tag: latestVer.tag,
      hasTag: latestVer.hasTag,
    },
    has_update: hasUpdate,
    tag_changed: tagChanged,
    code_only_update: behind > 0 && !tagChanged,
    checked_at,
  };
}

// 只做快进拉取；返回更新前后的完整 commit，供回滚与预检使用。
async function pullUpdate({ cwd = REPO_ROOT, branch = '', remote = REMOTE } = {}) {
  const before = await runGit(['rev-parse', 'HEAD'], { cwd });
  const oldCommit = before.ok ? before.stdout : '';
  let target = String(branch || '').trim();
  if (!target) {
    const cur = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
    target = cur.ok ? cur.stdout : '';
  }
  if (!target || target === 'HEAD' || !VALID_BRANCH.test(target)) {
    return { ok: false, oldCommit, newCommit: oldCommit, output: '', error: '无法确定要拉取的分支' };
  }
  const res = await runGit(['-c', 'core.fileMode=false', 'pull', '--ff-only', remote, target], { cwd, timeoutMs: PULL_TIMEOUT_MS });
  const after = await runGit(['rev-parse', 'HEAD'], { cwd });
  const newCommit = after.ok ? after.stdout : oldCommit;
  const output = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  return { ok: res.ok, oldCommit, newCommit, output, error: res.ok ? '' : (res.error || 'git pull 失败') };
}

// 重启前的语法预检：对新版本里改动过的 .js/.cjs 逐个 node --check。
// 语法错误这种最傻的坏更新应该在重启前就被拦住，而不是等新进程起不来再回滚。
async function preflight({ from = '', to = '', cwd = REPO_ROOT } = {}) {
  if (!from || !to || from === to) return { ok: true, checked: 0, errors: [] };
  const diff = await runGit(['diff', '--name-only', from, to], { cwd });
  if (!diff.ok) return { ok: true, checked: 0, errors: [] };
  const files = diff.stdout.split('\n').map((line) => line.trim()).filter((name) => /\.(c?js)$/i.test(name));
  const errors = [];
  let checked = 0;
  for (const rel of files) {
    const fp = path.join(cwd, rel);
    if (!fs.existsSync(fp)) continue;
    checked += 1;
    const res = await runCmd(process.execPath, ['--check', fp], { cwd, timeoutMs: 15000 });
    if (!res.ok) {
      errors.push(`${rel}：${String(res.error || '语法检查失败').split('\n')[0].slice(0, 200)}`);
    }
  }
  return { ok: errors.length === 0, checked, errors };
}

async function rollbackHard(commit, { cwd = REPO_ROOT } = {}) {
  if (!commit || !VALID_COMMIT.test(String(commit))) {
    return { ok: false, output: '', error: '无效的回滚目标提交' };
  }
  const res = await runGit(['reset', '--hard', commit], { cwd, timeoutMs: PULL_TIMEOUT_MS });
  return { ok: res.ok, output: [res.stdout, res.stderr].filter(Boolean).join('\n').trim(), error: res.error || '' };
}

async function currentHead({ cwd = REPO_ROOT } = {}) {
  const res = await runGit(['rev-parse', '--short=7', 'HEAD'], { cwd });
  return res.ok ? res.stdout : '';
}

// 重启方式：
//   spawn      —— 裸跑（含 Windows start.bat）：由更新助手拉起新进程；
//   supervisor —— systemd / pm2 / Docker：只退出，由守护者拉起；
//   manual     —— 只拉取不重启，提示作者手动重启。
function detectRestartMode({ env = process.env, platform = process.platform } = {}) {
  const explicit = String(env.FABULA_UPDATE_RESTART || '').trim().toLowerCase();
  if (explicit === 'spawn') return 'spawn';
  if (explicit === 'none' || explicit === 'manual') return 'manual';
  if (explicit === 'exit' || explicit === 'supervisor') return 'supervisor';
  if (env.INVOCATION_ID || env.JOURNAL_STREAM) return 'supervisor';
  if (env.pm_id !== undefined || env.PM2_HOME) return 'supervisor';
  if (env.FABULA_CONTAINER === '1' || env.container === 'docker') return 'supervisor';
  if (platform !== 'win32' && fs.existsSync('/.dockerenv')) return 'supervisor';
  return 'spawn';
}

// 写状态文件并拉起更新助手（独立进程，父进程随后优雅退出）。
function beginRestart({ oldCommit, newCommit, port, cwd = REPO_ROOT, mode = '', env = process.env, stateFile } = {}) {
  const opts = stateFile ? { stateFile } : {};
  const restartMode = mode || detectRestartMode({ env });
  if (restartMode === 'manual') {
    const state = {
      phase: 'pulled',
      oldCommit,
      newCommit,
      finishedAt: Date.now(),
      message: '已拉取最新代码，请手动重启 Fabula 服务后生效',
    };
    writeState(state, opts);
    return { ok: true, manual: true, mode: restartMode, state };
  }
  const state = {
    phase: 'restarting',
    oldCommit,
    newCommit,
    startedAt: Date.now(),
    pid: process.pid,
    port: Number(port) || 0,
    mode: restartMode,
  };
  writeState(state, opts);
  try {
    const child = spawn(process.execPath, [RUNNER, statePathOf(opts)], {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, FABULA_UPDATE_STATE: statePathOf(opts) },
    });
    child.on('error', (error) => log.warn('update', '更新助手启动失败', error));
    child.unref();
  } catch (error) {
    const failed = { ...state, phase: 'failed', finishedAt: Date.now(), message: `更新助手启动失败：${error.message || error}` };
    writeState(failed, opts);
    return { ok: false, mode: restartMode, state: failed, error: failed.message };
  }
  return { ok: true, manual: false, mode: restartMode, state };
}

// 新进程启动时调用：如果状态文件里有一次待确认的重启，且当前 HEAD 正是目标提交，
// 就把更新标记为完成（进程守护模式下由这里收尾；裸跑模式下助手也会写同一个状态）。
async function finalizeBootIfPending(opts = {}) {
  const state = readState(opts);
  if (!state || state.phase !== 'restarting') return null;
  if (Date.now() - Number(state.startedAt || 0) > 15 * 60 * 1000) return null;
  const cwd = opts.cwd || REPO_ROOT;
  const head = await runGit(['rev-parse', 'HEAD'], { cwd });
  if (!head.ok || head.stdout !== state.newCommit) return null;
  const next = { ...state, phase: 'done', finishedAt: Date.now(), message: '更新成功，服务已在新版本上运行' };
  writeState(next, opts);
  return next;
}

module.exports = {
  REPO_ROOT,
  STATE_FILE,
  RUNNER,
  REMOTE,
  isUpdateEnabled,
  tryAcquireLock,
  releaseLock,
  resolveTagAndVersion,
  getCurrentVersion,
  checkForUpdate,
  pullUpdate,
  preflight,
  rollbackHard,
  currentHead,
  detectRestartMode,
  beginRestart,
  finalizeBootIfPending,
  readState,
  writeState,
  clearState,
};

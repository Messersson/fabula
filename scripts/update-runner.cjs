#!/usr/bin/env node
'use strict';

// 更新重启助手（由 lib/update-engine.js 以 detached 子进程拉起，不占终端）。
//
// 流程：等旧进程退出 → 拉起新服务（spawn 模式）或等守护者拉起（supervisor 模式）
// → 轮询 /healthz → 健康则把状态标记为 done；失败则 git reset --hard 回滚到旧提交、
// 重新拉起旧版本，并把状态标记为 rolled-back。
//
// 日志写到状态文件同目录的 update.log；新服务的 stdout/stderr 写到 update-server.log。
// 只依赖 Node 内置模块与 lib/update-engine.js（状态读写）。

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..');
const DEFAULT_HEALTH_TIMEOUT_MS = 30000;
const EXIT_WAIT_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logLine(stateFile, message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    const dir = stateFile ? path.dirname(stateFile) : REPO_ROOT;
    fs.appendFileSync(path.join(dir, 'update.log'), line);
  } catch (error) {
    // 可忽略：日志写不进去（目录只读/磁盘满）不影响更新流程本身
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !!(error && error.code === 'EPERM');
  }
}

async function waitForExit(pid, { timeoutMs = EXIT_WAIT_TIMEOUT_MS, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(intervalMs);
  }
  return !pidAlive(pid);
}

function probeHealth(port, { host = '127.0.0.1', timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/healthz', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let ok = false;
        try {
          const json = JSON.parse(body);
          ok = res.statusCode === 200 && !!(json && json.ok);
        } catch (error) {
          // 可忽略：响应不是 JSON 就按不健康处理，继续轮询
        }
        resolve(ok);
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function waitForHealth(port, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHealth(port)) return true;
    await sleep(intervalMs);
  }
  return false;
}

function spawnServer({ port, cwd = REPO_ROOT, env = process.env, logFile } = {}) {
  const out = logFile ? fs.openSync(logFile, 'a') : 'ignore';
  const child = spawn(process.execPath, [path.join(cwd, 'server.js')], {
    cwd,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
    env: { ...env, PORT: String(port || env.PORT || 17381) },
  });
  child.unref();
  if (typeof out === 'number') {
    try { fs.closeSync(out); }
    catch (error) { /* 可忽略：子进程已持有独立句柄，父进程关闭失败不影响 */ }
  }
  return child;
}

function runGitReset(commit, cwd = REPO_ROOT) {
  return new Promise((resolve) => {
    execFile('git', ['reset', '--hard', commit], { cwd, timeout: 60000, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: `${String(stdout || '')}${String(stderr || '')}`.trim() });
    });
  });
}

async function runUpdateRunner(stateFile, deps = {}) {
  const engine = deps.engine || require('../lib/update-engine');
  const log = deps.log || ((message) => logLine(stateFile, message));
  const spawnServerFn = deps.spawnServer || spawnServer;
  const waitHealthFn = deps.waitHealth || waitForHealth;
  const waitExitFn = deps.waitExit || waitForExit;
  const rollbackFn = deps.rollback || ((commit) => runGitReset(commit));

  const state = engine.readState({ stateFile });
  if (!state || state.phase !== 'restarting') {
    log('没有待执行的更新状态，退出');
    return { ok: false, reason: 'no-state' };
  }
  const port = Number(state.port) || 17381;
  const timeoutMs = Number(process.env.FABULA_UPDATE_HEALTH_TIMEOUT_MS || '') || DEFAULT_HEALTH_TIMEOUT_MS;
  const serverLog = path.join(path.dirname(stateFile), 'update-server.log');
  const oldShort = String(state.oldCommit || '').slice(0, 7);
  const newShort = String(state.newCommit || '').slice(0, 7);

  log(`等待旧进程 ${state.pid} 退出（${oldShort} → ${newShort}，模式 ${state.mode}）…`);
  const exited = await waitExitFn(state.pid);
  if (!exited) log(`旧进程 ${state.pid} 未在限定时间内退出，仍继续尝试`);

  let child = null;
  if (state.mode !== 'supervisor') {
    log('拉起新版本服务…');
    child = spawnServerFn({ port, cwd: REPO_ROOT, logFile: serverLog });
  } else {
    log('等待进程守护者拉起新版本服务…');
  }

  log(`等待健康检查通过（端口 ${port}，超时 ${timeoutMs}ms）…`);
  const healthy = await waitHealthFn(port, { timeoutMs });
  if (healthy) {
    engine.writeState({
      ...state,
      phase: 'done',
      finishedAt: Date.now(),
      message: '更新成功，服务已在新版本上运行',
    }, { stateFile });
    log('健康检查通过，更新完成');
    return { ok: true };
  }

  log('健康检查失败，开始回滚…');
  if (child && child.pid) {
    try { process.kill(child.pid); }
    catch (error) { /* 可忽略：新进程可能已经自行退出 */ }
  }
  const rolled = await rollbackFn(state.oldCommit);
  log(`git reset --hard ${oldShort}：${rolled && rolled.ok ? '成功' : '失败'}`);

  if (state.mode !== 'supervisor') {
    log('重新拉起旧版本服务…');
    spawnServerFn({ port, cwd: REPO_ROOT, logFile: serverLog });
  }
  await waitHealthFn(port, { timeoutMs: Math.min(timeoutMs, 20000) });
  engine.writeState({
    ...state,
    phase: 'rolled-back',
    finishedAt: Date.now(),
    message: rolled && rolled.ok
      ? '新版本健康检查失败，已回滚到更新前的版本'
      : '新版本健康检查失败，且自动回滚失败，请手动检查服务器上的 Git 状态',
  }, { stateFile });
  log('回滚流程结束');
  return { ok: false, rolledBack: !!(rolled && rolled.ok) };
}

if (require.main === module) {
  const stateFile = process.argv[2];
  if (!stateFile) {
    console.error('usage: node scripts/update-runner.cjs <state-file>');
    process.exit(2);
  }
  runUpdateRunner(stateFile)
    .then((result) => process.exit(result && result.ok ? 0 : 1))
    .catch((error) => {
      logLine(stateFile, `更新助手异常：${(error && error.message) || error}`);
      process.exit(1);
    });
}

module.exports = { runUpdateRunner, waitForExit, waitForHealth, probeHealth, spawnServer, pidAlive };

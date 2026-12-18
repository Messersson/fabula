'use strict';

// 在线更新（/update）：从远端仓库检查新提交、快进拉取、语法预检、重启与失败回滚。
//
// 钉住的行为：
//   1. 开关：默认仅回环绑定开启，对外部署需 FABULA_UPDATE_ENABLED=1；
//   2. 检查/拉取：本地裸仓库模拟远端，能发现落后提交并快进拉取；脏工作区会被标出；
//   3. 预检：新版本改动过的 JS 语法错误能被拦住，并能 reset --hard 回滚；
//   4. 路由：GET 页面、CSRF 校验、未开启拒绝、已最新提示、脏目录拒绝、预检失败回滚、成功后 303 并触发重启；
//   5. 入口：前端胶囊、文档工作台左栏、状态页导航都有「检查更新」，且有仓库地址入口。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { after, before, test } = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-update-'));
process.env.FABULA_DATA_DIR = tempDir;
process.env.FABULA_SQLITE_JOURNAL = 'DELETE';

const db = require('../lib/db');
const SEED = path.join(__dirname, '..', 'data', 'writerx.seed.db');
db.open(SEED);

const engine = require('../lib/update-engine');
const updatePage = require('../lib/update-page');
const statusPage = require('../lib/status-page');

const TOKEN = 'test-csrf-token';

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function write(cwd, rel, content) {
  const fp = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content);
}

// ---------- 临时 git 仓库：bare 远端 + 本地工作区 + 另一个克隆用来推新提交 ----------
const gitRoot = path.join(tempDir, 'git');
const remoteDir = path.join(gitRoot, 'remote.git');
const workDir = path.join(gitRoot, 'work');
const otherDir = path.join(gitRoot, 'other');
let baseCommit = '';

function initRepos() {
  fs.mkdirSync(gitRoot, { recursive: true });
  fs.mkdirSync(remoteDir, { recursive: true });
  git(remoteDir, ['init', '--bare']);
  fs.mkdirSync(workDir, { recursive: true });
  git(workDir, ['init']);
  git(workDir, ['checkout', '-b', 'main']);
  write(workDir, 'app.js', 'module.exports = 1;\n');
  write(workDir, 'README.md', 'base\n');
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'init: base']);
  git(workDir, ['remote', 'add', 'origin', remoteDir]);
  git(workDir, ['push', '-u', 'origin', 'main']);
  git(remoteDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(gitRoot, ['clone', remoteDir, otherDir]);
  baseCommit = git(workDir, ['rev-parse', 'HEAD']).trim();
}

before(() => {
  initRepos();
});

after(() => {
  try { db.close(); } catch (error) { /* 测试收尾，忽略 */ }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (error) { /* 临时目录清理失败不影响结果 */ }
});

// ---------- 1. 开关与重启模式 ----------

test('开关：默认回环开启、对外绑定关闭，可用 FABULA_UPDATE_ENABLED 显式覆盖', () => {
  assert.equal(engine.isUpdateEnabled({ bind: '127.0.0.1', env: {} }), true);
  assert.equal(engine.isUpdateEnabled({ bind: '0.0.0.0', env: {} }), false);
  assert.equal(engine.isUpdateEnabled({ bind: '0.0.0.0', env: { FABULA_UPDATE_ENABLED: '1' } }), true);
  assert.equal(engine.isUpdateEnabled({ bind: '127.0.0.1', env: { FABULA_UPDATE_ENABLED: '0' } }), false);
});

test('重启模式：显式环境变量优先，其次 systemd/pm2/docker，默认 spawn', () => {
  assert.equal(engine.detectRestartMode({ env: {}, platform: 'win32' }), 'spawn');
  assert.equal(engine.detectRestartMode({ env: { FABULA_UPDATE_RESTART: 'exit' }, platform: 'linux' }), 'supervisor');
  assert.equal(engine.detectRestartMode({ env: { FABULA_UPDATE_RESTART: 'manual' }, platform: 'win32' }), 'manual');
  assert.equal(engine.detectRestartMode({ env: { INVOCATION_ID: 'x' }, platform: 'linux' }), 'supervisor');
  assert.equal(engine.detectRestartMode({ env: { PM2_HOME: '/tmp/pm2' }, platform: 'linux' }), 'supervisor');
  assert.equal(engine.detectRestartMode({ env: { FABULA_UPDATE_RESTART: 'spawn', INVOCATION_ID: 'x' }, platform: 'linux' }), 'spawn');
});

// ---------- 2. 检查与快进拉取 ----------

test('检查更新：非 git 目录给出可读错误，而不是抛异常', async () => {
  const info = await engine.checkForUpdate({ cwd: tempDir, doFetch: false });
  assert.equal(info.git, false);
  assert.match(info.error, /不是 Git 仓库/);
});

test('检查更新：发现远端新提交、显示提交列表；脏工作区会被标出', async () => {
  write(otherDir, 'feature.txt', 'new feature\n');
  git(otherDir, ['add', '.']);
  git(otherDir, ['commit', '-m', 'feat: 新增功能']);
  git(otherDir, ['push', 'origin', 'main']);

  const info = await engine.checkForUpdate({ cwd: workDir });
  assert.equal(info.git, true);
  assert.equal(info.ok, true);
  assert.equal(info.branch, 'main');
  assert.equal(info.behind, 1);
  assert.equal(info.ahead, 0);
  assert.equal(info.commits.length, 1);
  assert.match(info.commits[0].subject, /新增功能/);

  write(workDir, 'README.md', 'dirty edit\n');
  const dirtyInfo = await engine.checkForUpdate({ cwd: workDir, doFetch: false });
  assert.equal(dirtyInfo.dirty, true);
  assert.ok(dirtyInfo.dirtyFiles.some((line) => line.includes('README.md')));
  git(workDir, ['checkout', '--', 'README.md']);
});

test('快进拉取：pull --ff-only 更新到远端提交，文件同步到工作区', async () => {
  const pulled = await engine.pullUpdate({ cwd: workDir, branch: 'main' });
  assert.equal(pulled.ok, true);
  assert.equal(pulled.oldCommit, baseCommit);
  assert.notEqual(pulled.newCommit, baseCommit);
  assert.equal(fs.readFileSync(path.join(workDir, 'feature.txt'), 'utf8').replace(/\r\n/g, '\n'), 'new feature\n');
  const info = await engine.checkForUpdate({ cwd: workDir, doFetch: false });
  assert.equal(info.behind, 0);
});

// ---------- 3. 预检与回滚 ----------

test('预检：新版本里改动过的 JS 语法错误会被拦住，rollbackHard 能回到旧提交', async () => {
  const beforePull = git(workDir, ['rev-parse', 'HEAD']).trim();
  write(otherDir, 'broken.js', 'function ( { oops\n');
  git(otherDir, ['add', '.']);
  git(otherDir, ['commit', '-m', 'chore: 引入语法错误']);
  git(otherDir, ['push', 'origin', 'main']);

  const pulled = await engine.pullUpdate({ cwd: workDir, branch: 'main' });
  assert.equal(pulled.ok, true);
  assert.equal(pulled.oldCommit, beforePull);
  const pre = await engine.preflight({ from: pulled.oldCommit, to: pulled.newCommit, cwd: workDir });
  assert.equal(pre.ok, false);
  assert.ok(pre.errors.some((msg) => msg.includes('broken.js')));

  const rolled = await engine.rollbackHard(pulled.oldCommit, { cwd: workDir });
  assert.equal(rolled.ok, true);
  assert.equal(git(workDir, ['rev-parse', 'HEAD']).trim(), beforePull);
  assert.equal(fs.existsSync(path.join(workDir, 'broken.js')), false);
});

test('启动收尾：状态文件待确认且 HEAD 已是目标提交时，标记为 done', async () => {
  const stateFile = path.join(tempDir, 'state-finalize.json');
  const head = git(workDir, ['rev-parse', 'HEAD']).trim();
  engine.writeState({ phase: 'restarting', oldCommit: baseCommit, newCommit: head, startedAt: Date.now(), pid: 1, port: 0, mode: 'spawn' }, { stateFile });
  const done = await engine.finalizeBootIfPending({ cwd: workDir, stateFile });
  assert.ok(done);
  assert.equal(done.phase, 'done');
  assert.equal(engine.readState({ stateFile }).phase, 'done');
});

// ---------- 4. 路由：handleUpdate ----------

function stubEngine(overrides = {}) {
  const calls = { pull: 0, rollback: 0, beginRestart: 0 };
  const base = {
    isUpdateEnabled: () => true,
    readState: () => null,
    checkForUpdate: async () => ({
      git: true, ok: true, branch: 'main', head: '0'.repeat(40), headShort: '0000000',
      remoteHead: 'a'.repeat(40), remoteShort: 'aaaaaaa', remoteRef: 'origin/main',
      behind: 1, ahead: 0, dirty: false, dirtyFiles: [], fetchError: '', error: '',
      commits: [{ hash: 'aaaaaaa', date: '2026-01-01 10:00', subject: 'feat: 示例提交' }],
      headInfo: null, remoteInfo: null,
    }),
    pullUpdate: async () => { calls.pull += 1; return { ok: true, oldCommit: '0'.repeat(40), newCommit: 'a'.repeat(40), output: '' }; },
    preflight: async () => ({ ok: true, checked: 1, errors: [] }),
    rollbackHard: async () => { calls.rollback += 1; return { ok: true }; },
    currentHead: async () => 'aaaaaaa',
    beginRestart: () => { calls.beginRestart += 1; return { ok: true, manual: false, mode: 'spawn' }; },
  };
  return { engine: { ...base, ...overrides }, calls };
}

async function withServer(opts, fn) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    updatePage.handleUpdate(req, res, u.pathname, TOKEN, opts).then((handled) => {
      if (handled || res.writableEnded) return;
      res.writeHead(404); res.end('nf');
    }).catch((error) => {
      if (!res.writableEnded) { res.writeHead(500); res.end(String(error && error.message)); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

function postForm(base, body) {
  return fetch(`${base}/update`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
}

test('页面：GET /update 渲染检查页，含团队与仓库链接；/update/status 返回 JSON', async () => {
  const { engine: stub } = stubEngine();
  await withServer({ engine: stub, enabled: true }, async (base) => {
    const res = await fetch(`${base}/update`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('检查更新'));
    assert.ok(html.includes('https://github.com/Messersson/fabula'));
    assert.ok(html.includes('节点动力'));
    assert.ok(html.includes('L20240610@outlook.com'));
    assert.ok(html.includes('feat: 示例提交'));
    assert.ok(html.includes('name="csrf"') && html.includes(TOKEN));

    const status = await fetch(`${base}/update/status`);
    assert.equal(status.status, 200);
    const json = await status.json();
    assert.equal(json.head, 'aaaaaaa');

    const wait = await fetch(`${base}/update?updating=1`);
    const waitHtml = await wait.text();
    assert.ok(waitHtml.includes('/update/status'));
  });
});

test('路由：CSRF 不匹配 403；未开启更新 403；已是最新给提示', async () => {
  const { engine: stub } = stubEngine();
  await withServer({ engine: stub, enabled: true }, async (base) => {
    const bad = await postForm(base, { csrf: 'wrong' });
    assert.equal(bad.status, 403);
  });
  const disabled = stubEngine({ isUpdateEnabled: () => false });
  await withServer({ engine: disabled.engine, enabled: false }, async (base) => {
    const res = await postForm(base, { csrf: TOKEN });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /在线更新未开启/);
  });
  const latest = stubEngine({
    checkForUpdate: async () => ({
      git: true, ok: true, branch: 'main', behind: 0, ahead: 0, dirty: false, dirtyFiles: [],
      fetchError: '', commits: [], headShort: 'aaaaaaa', remoteShort: 'aaaaaaa',
    }),
  });
  await withServer({ engine: latest.engine, enabled: true }, async (base) => {
    const res = await postForm(base, { csrf: TOKEN });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /已是最新版本/);
    assert.equal(latest.calls.pull, 0);
  });
});

test('路由：脏目录拒绝更新；预检失败自动回滚；成功则 303 并触发重启', async () => {
  const dirty = stubEngine({
    checkForUpdate: async () => ({
      git: true, ok: true, branch: 'main', behind: 1, ahead: 0, dirty: true,
      dirtyFiles: [' M server.js'], fetchError: '', commits: [], headShort: '0000000', remoteShort: 'aaaaaaa',
    }),
  });
  await withServer({ engine: dirty.engine, enabled: true }, async (base) => {
    const res = await postForm(base, { csrf: TOKEN });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /拒绝更新/);
    assert.equal(dirty.calls.pull, 0);
  });

  const badSyntax = stubEngine({
    preflight: async () => ({ ok: false, checked: 1, errors: ['broken.js：SyntaxError'] }),
  });
  await withServer({ engine: badSyntax.engine, enabled: true }, async (base) => {
    const res = await postForm(base, { csrf: TOKEN });
    assert.equal(res.status, 500);
    assert.match(await res.text(), /已自动回滚/);
    assert.equal(badSyntax.calls.rollback, 1);
    assert.equal(badSyntax.calls.beginRestart, 0);
  });

  let restarted = false;
  const ok = stubEngine();
  await withServer({ engine: ok.engine, enabled: true, onRestart: () => { restarted = true; } }, async (base) => {
    const res = await postForm(base, { csrf: TOKEN });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/update?updating=1');
    assert.equal(ok.calls.pull, 1);
    assert.equal(ok.calls.beginRestart, 1);
    for (let i = 0; i < 20 && !restarted; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(restarted, true);
  });
});

// ---------- 5. 前端入口 ----------

test('入口：前端胶囊、文档左栏、状态页导航都有「检查更新」与仓库地址', () => {
  const docsPage = require('../lib/docs-page');
  const html = docsPage.renderDocsList({ csrf: 'x', projects: [], activeId: '' });
  assert.ok(html.includes('href="/update"'), '文档工作台左栏应有检查更新入口');
  assert.ok(html.includes('https://github.com/Messersson/fabula'), '文档工作台左栏应有仓库地址入口');

  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('__wx_updatelink'), '小说侧注入脚本应有检查更新胶囊');
  assert.ok(injected.includes('href: "/update"'));
  assert.ok(injected.includes('__wx_repolink'), '小说侧注入脚本应有仓库地址胶囊');
  assert.ok(injected.includes('https://github.com/Messersson/fabula'));

  const statusHtml = statusPage.renderStatus({ csrf: 'x' });
  assert.ok(statusHtml.includes('href="/update"'), '任务状态页导航应有检查更新入口');
  assert.ok(statusHtml.includes('https://github.com/Messersson/fabula'));
});

// ---------- 6. Git Tag 版本号与 JSON 更新接口 ----------

test('版本解析：无 tag 显示 v0.0.0-dev (<hash>)；打注解 tag 后识别 v1.2.3 → v1.2.4 与无 tag 代码更新', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-ver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const upstream = path.join(root, 'upstream');
  fs.mkdirSync(remote, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  git(remote, ['init', '--bare']);
  git(work, ['init']);
  git(work, ['checkout', '-B', 'main']);
  write(work, 'app.js', 'module.exports = 1;\n');
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'init: base']);
  git(work, ['remote', 'add', 'origin', remote]);
  git(work, ['push', '-u', 'origin', 'main']);
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

  // 无 tag 时回落 v0.0.0-dev (<short hash>)
  const noTagVer = await engine.getCurrentVersion({ cwd: work });
  assert.equal(noTagVer.ok, true);
  assert.equal(noTagVer.hasTag, false);
  assert.match(noTagVer.version, /^v0\.0\.0-dev \([0-9a-f]{7}\)$/);

  // 打 v1.2.3 tag
  git(work, ['tag', '-a', 'v1.2.3', '-m', 'release v1.2.3']);
  const v123 = await engine.getCurrentVersion({ cwd: work });
  assert.equal(v123.hasTag, true);
  assert.equal(v123.version, 'v1.2.3');

  // 远端新增提交但不打新 tag -> code_only_update = true
  git(root, ['clone', remote, upstream]);
  write(upstream, 'hotfix.txt', 'fix\n');
  git(upstream, ['add', 'hotfix.txt']);
  git(upstream, ['commit', '-m', 'hotfix without tag']);
  git(upstream, ['push', 'origin', 'main']);

  const codeOnly = await engine.checkForUpdate({ cwd: work });
  assert.equal(codeOnly.ok, true);
  assert.equal(codeOnly.has_update, true);
  assert.equal(codeOnly.behind_count, 1);
  assert.equal(codeOnly.tag_changed, false);
  assert.equal(codeOnly.code_only_update, true);
  assert.equal(codeOnly.current.version, 'v1.2.3');

  // 远端再打 v1.2.4 tag 并推送 -> tag_changed = true, latest.version = v1.2.4
  git(upstream, ['tag', '-a', 'v1.2.4', '-m', 'release v1.2.4']);
  git(upstream, ['push', 'origin', 'v1.2.4']);

  const withTag = await engine.checkForUpdate({ cwd: work });
  assert.equal(withTag.ok, true);
  assert.equal(withTag.has_update, true);
  assert.equal(withTag.tag_changed, true);
  assert.equal(withTag.current.version, 'v1.2.3');
  assert.equal(withTag.latest.version, 'v1.2.4');
});

test('JSON 接口：/update/version 与 /update/check 返回结构化字段，/update/run 并发返回 409', async () => {
  const s = stubEngine();
  s.engine.getCurrentVersion = async () => ({ ok: true, git: true, version: 'v1.2.3', commit: 'aaaa1111aaaa1111', commitShort: 'aaaa111', commit_date: '2026-12-18', branch: 'main', tag: 'v1.2.3', hasTag: true, error: '' });
  s.engine.tryAcquireLock = () => false;
  s.engine.releaseLock = () => {};

  await withServer({ engine: s.engine, enabled: true }, async (base) => {
    const vRes = await fetch(`${base}/update/version`);
    assert.equal(vRes.status, 200);
    const vJson = await vRes.json();
    assert.equal(vJson.version, 'v1.2.3');

    const cRes = await fetch(`${base}/update/check`);
    assert.equal(cRes.status, 200);
    const cJson = await cRes.json();
    assert.equal(cJson.ok, true);
    assert.equal(cJson.enabled, true);

    const lockRes = await fetch(`${base}/update/run`, {
      method: 'POST',
      headers: { 'X-Fabula-Csrf': TOKEN },
      body: '{}',
    });
    assert.equal(lockRes.status, 409);
  });
});

test('Docker/非 Git 目录：缺 .git 时从 package.json 兜底读取当前版本号', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-docker-ver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(dir, 'package.json', JSON.stringify({ name: 'fabula-offline', version: '1.2.5' }));
  const ver = await engine.getCurrentVersion({ cwd: dir });
  assert.equal(ver.git, false);
  assert.equal(ver.ok, true);
  assert.equal(ver.version, 'v1.2.5');
});

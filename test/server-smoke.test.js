'use strict';

// 启动冒烟：用干净数据目录拉起真实 server.js，确认五个页面都能打开。
// 单元测试覆盖的是函数，这一条覆盖「装配完还能不能跑」。

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const ROOT = path.join(__dirname, '..');
let child = null;
let tempDir = '';
let baseUrl = '';
let output = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForServer(url, getOutput, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode != null) {
      throw new Error(`服务提前退出（code=${child.exitCode}）：\n${getOutput()}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.status === 200) return;
    } catch (error) {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`服务在 ${timeoutMs}ms 内没有就绪：\n${getOutput()}`);
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabula-smoke-'));
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND: '127.0.0.1',
      FABULA_DATA_DIR: tempDir,
      FABULA_DB_PATH: path.join(tempDir, 'writerx.db'),
      FABULA_SQLITE_JOURNAL: 'DELETE',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  await waitForServer(baseUrl + '/', () => output);
});

after(async () => {
  if (child && child.exitCode == null) {
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
      setTimeout(resolve, 5000).unref();
    });
  }
  // Windows 上进程退出到释放 SQLite 文件句柄之间有一小段延迟。
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      return;
    } catch (error) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

test('五个页面在干净数据目录下都能打开', async () => {
  for (const pathname of ['/', '/docs', '/skills', '/review', '/status']) {
    const response = await fetch(baseUrl + pathname);
    assert.equal(response.status, 200, `${pathname} 应返回 200`);
    const html = await response.text();
    assert.ok(html.length > 0, `${pathname} 不应为空`);
  }
});

test('备份与恢复页在真实服务里可用：/backup 200 且带 CSRF 与导出入口', async () => {
  const response = await fetch(baseUrl + '/backup');
  assert.equal(response.status, 200, '/backup 应返回 200');
  const html = await response.text();
  assert.match(html, /备份与恢复/);
  assert.match(html, /\/backup\/export/);
  assert.match(html, /name="csrf"/);
});

test('健康检查端点可用于容器探活', async () => {
  const response = await fetch(baseUrl + '/healthz');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.db, true);
  assert.ok(body.uptime >= 0);
});

test('干净启动后官方技能已经播种', async () => {
  const response = await fetch(baseUrl + '/skills');
  const html = await response.text();
  assert.match(html, /技能/, '/skills 应渲染技能广场');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(tempDir, 'writerx.db'), { readOnly: true });
  try {
    const novel = db.prepare("SELECT count(*) c FROM skills WHERE domain='novel' AND origin='official'").get().c;
    const doc = db.prepare("SELECT count(*) c FROM skills WHERE domain='doc' AND origin='official'").get().c;
    assert.ok(novel >= 25, `小说官方技能应至少 25 条，实际 ${novel}`);
    assert.ok(doc >= 30, `文档官方技能应至少 30 条，实际 ${doc}`);
  } finally {
    db.close();
  }
});

test('启动横幅打印的是能直接访问的地址，不是容器内部端口', () => {
  // 真实踩坑：容器里 PORT=17381 是内部端口，宿主发布的是 17383；
  // 横幅照着内部端口打印，作者复制去访问就是 ERR_CONNECTION_REFUSED。
  // 有 FABULA_PUBLIC_URL 时用它，没有时也不能打 0.0.0.0。
  assert.match(output, /\[url\] 打开: http:\/\/127\.0\.0\.1:\d+/,
    `横幅要给出可直接访问的地址，实际输出：${output.slice(0, 400)}`);
  assert.doesNotMatch(output, /\[url\] 打开: http:\/\/0\.0\.0\.0/, '不能把监听地址当访问地址');
});

test('静态资源：带 hash 的产物走长缓存 + 压缩，index.html 保持不缓存', async () => {
  // 以前所有静态资源都是 no-store 且不压缩：2.1MB 前端每次刷新全量重下。
  const html = await (await fetch(baseUrl + '/')).text();
  const asset = (html.match(/\/assets\/[A-Za-z0-9._-]+\.js/) || [])[0];
  assert.ok(asset, '首页应引用带 hash 的构建产物');

  const res = await fetch(baseUrl + asset, { headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.ok(['gzip', 'br'].includes(res.headers.get('content-encoding')), '文本资源要压缩');
  const size = (await res.arrayBuffer()).byteLength;
  assert.ok(size > 0);

  const page = await fetch(baseUrl + '/');
  assert.match(page.headers.get('cache-control') || '', /no-store/, 'index.html 必须不缓存');
});

test('技能广场写明两个工作台是隔离的', async () => {
  // 这句说明在「新建技能」表单里（?new=1 才渲染）
  const html = await (await fetch(baseUrl + '/skills?new=1')).text();
  assert.match(html, /技能按工作台隔离/, '要说明技能按工作台隔离');
  assert.match(html, /互不混用/);
  assert.match(html, /小说技能/);
});

test('Origin: null 的提交不被同源校验误杀（沙箱预览里表单要能用）', async () => {
  // 预览面板是沙箱 iframe，表单提交会带 Origin: null；以前 new URL('null') 抛错，
  // 直接回一句 "bad origin"，删除/保存/评审全部点不动。
  const html = await (await fetch(baseUrl + '/')).text();
  const token = (html.match(/__WX_IPC_TOKEN__="([^"]+)"/) || [])[1];
  assert.ok(token, '首页应注入 IPC token');

  const res = await fetch(baseUrl + '/docs/delete', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null' },
    body: `csrf=${encodeURIComponent(token)}&projectId=not-exist`,
  });
  assert.equal(res.status, 303, `应通过同源校验并跳转，实际 ${res.status}`);
});

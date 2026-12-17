'use strict';

// 非回环访问门禁：默认只信任 127.0.0.1；绑定 0.0.0.0 时必须带口令。
const assert = require('node:assert/strict');
const { test } = require('node:test');

const gate = require('../lib/access-gate');

function req({ remote = '192.168.1.20', headers = {}, cookie = '' } = {}) {
  return {
    socket: { remoteAddress: remote },
    headers: cookie ? { ...headers, cookie } : headers,
  };
}

test('回环地址识别覆盖 IPv4 / IPv6 / 映射地址', () => {
  for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1', '[::1]', '0:0:0:0:0:0:0:1']) {
    assert.equal(gate.isLoopback(address), true, `${address} 应视为本机`);
  }
  for (const address of ['', '192.168.1.2', '10.0.0.8', '::ffff:192.168.1.2', '8.8.8.8']) {
    assert.equal(gate.isLoopback(address), false, `${address} 不应视为本机`);
  }
});

test('口令来源：显式环境变量 > 非回环自动生成 > 回环免密', () => {
  const explicit = gate.resolveAccess({ bind: '0.0.0.0', envToken: 'open-sesame' });
  assert.equal(explicit.token, 'open-sesame');
  assert.equal(explicit.source, 'env');

  const generated = gate.resolveAccess({ bind: '0.0.0.0' });
  assert.ok(generated.token.length >= 20, '非回环必须生成一个足够长的口令');
  assert.equal(generated.source, 'generated');

  const local = gate.resolveAccess({ bind: '127.0.0.1' });
  assert.equal(local.token, '');
  assert.equal(local.required, false);
  assert.equal(gate.resolveAccess({ bind: 'localhost' }).required, false);
});

test('口令可以来自 header / Bearer / cookie', () => {
  assert.equal(gate.tokenFromRequest(req({ headers: { 'x-fabula-access': 'abc' } })), 'abc');
  assert.equal(gate.tokenFromRequest(req({ headers: { authorization: 'Bearer xyz' } })), 'xyz');
  assert.equal(gate.tokenFromRequest(req({ cookie: 'foo=1; fabula_access=from-cookie; bar=2' })), 'from-cookie');
  assert.equal(gate.tokenFromRequest(req()), '');
});

test('门禁只放行本机或持有正确口令的访客', () => {
  const token = 'secret-token';
  assert.equal(gate.accessAllowed({ req: req({ remote: '127.0.0.1' }), token }), true);
  assert.equal(gate.accessAllowed({ req: req(), token }), false);
  assert.equal(gate.accessAllowed({
    req: req({ headers: { 'x-fabula-access': 'secret-token' } }), token,
  }), true);
  assert.equal(gate.accessAllowed({ req: req(), token: '' }), true, '未启用门禁时全部放行');
  assert.equal(gate.safeEqual('abc', 'abc'), true);
  assert.equal(gate.safeEqual('abc', 'abd'), false);
  assert.equal(gate.safeEqual('', ''), false, '空口令不能互相匹配');
});

test('登录页带失败提示且不反射外部输入', () => {
  const html = gate.renderLogin({ failed: true });
  assert.match(html, /需要访问口令/);
  assert.match(html, /口令不正确/);
  assert.match(html, /method="get"/);
  assert.match(html, /name="access"/);
  // 页面没有任何动态插值：不存在把 query 原样回显导致 XSS 的路径。
  assert.ok(!html.includes('<script src='));
});

test('容器部署：显式信任内网来源时，网桥地址不再要求口令', () => {
  // Docker 端口发布后，容器看到的来源是 172.x 网桥地址而不是回环——
  // 主界面靠 Cookie 能进，但新开一个页面（评审团）会重新弹口令。
  const token = 'tok';
  const bridge = req({ remote: '172.18.0.1' });
  assert.equal(gate.accessAllowed({ req: bridge, token }), false, '默认不信任网桥来源');
  assert.equal(gate.accessAllowed({ req: bridge, token, trustPrivate: true }), true,
    'FABULA_TRUST_PRIVATE=1 时网桥来源等价于本机');

  // 公网来源即使开了开关也必须带口令
  const wan = req({ remote: '8.8.8.8' });
  assert.equal(gate.accessAllowed({ req: wan, token, trustPrivate: true }), false);

  // 地址分类
  for (const address of ['172.17.0.1', '172.31.255.1', '10.1.2.3', '192.168.1.5', '127.0.0.1', '::1']) {
    assert.equal(gate.isPrivateAddress(address), true, `${address} 应视为内网`);
  }
  for (const address of ['8.8.8.8', '172.32.0.1', '11.0.0.1', '']) {
    assert.equal(gate.isPrivateAddress(address), false, `${address} 不应视为内网`);
  }
});

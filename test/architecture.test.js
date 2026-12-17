'use strict';

// 架构守卫：把「分层约定」变成可执行的断言。
//
// 这个项目从小说扩展到文档、评审、技能，每次都是在最近的 handler 里加函数，
// 结果底层能力（文件读写、技能查询）留在 handler 层，上层的 doc-engine /
// review-engine / vector-store 反向 require handler 才能用——三组循环依赖就是这么来的。
//
// 循环依赖不会让程序立刻崩，它只是让「改 A 影响 B」变得无法预测。所以这里用测试盯住：
//   1. 依赖方向：引擎层不许反向依赖处理器层
//   2. 无循环：任何两个模块不得互相 require
//   3. 异常：不许空 catch 吞掉错误
//   4. 解析：JSON.parse 必须在保护内
//   5. 规模：单文件行数上限（防止再长出 4000 行的怪物）
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const LIB = path.join(__dirname, '..', 'lib');

function libFiles() {
  return fs.readdirSync(LIB).filter((name) => name.endsWith('.js'));
}

function readLib(name) {
  return fs.readFileSync(path.join(LIB, name), 'utf8');
}

// 抽出模块的静态依赖（只认 require('./xxx')，node: 内置模块不参与分层判断）
function staticDeps(name) {
  const src = readLib(name);
  const deps = new Set();
  for (const m of src.matchAll(/require\(\s*'\.\/([a-zA-Z0-9_-]+)'\s*\)/g)) {
    deps.add(m[1] + '.js');
  }
  return deps;
}

// ---------- 分层定义 ----------
// L1 领域服务：可被任何上层依赖，自身只依赖 L0
const L1_SERVICES = new Set(['manuscript-store.js', 'skill-service.js', 'json-safe.js']);
// L2 业务引擎：只许依赖 L0/L1，不许反向依赖处理器或页面
const L2_ENGINES = new Set(['doc-engine.js', 'review-engine.js', 'vector-store.js', 'longform-orchestrator.js']);

test('分层：引擎层不得反向依赖处理器层或页面层', () => {
  const violations = [];
  for (const file of libFiles()) {
    if (!L2_ENGINES.has(file)) continue;
    for (const dep of staticDeps(file)) {
      if (/^handlers-/.test(dep) || /-page\.js$/.test(dep) || dep === 'registry.js' || dep === 'server.js') {
        violations.push(`${file} → ${dep}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    '引擎层反向依赖了上层模块，这会造成循环依赖：\n  ' + violations.join('\n  ') +
    '\n请把共用的底层能力抽到 L1（manuscript-store / skill-service / json-safe）。'
  );
});

test('无循环依赖：任何两个模块不得互相 require', () => {
  const files = libFiles();
  const graph = new Map();
  for (const file of files) graph.set(file, staticDeps(file));

  const cycles = [];
  const seen = new Set();
  for (const file of files) {
    for (const dep of graph.get(file) || []) {
      if (dep === file) { cycles.push(`${file} → 自己`); continue; }
      const back = graph.get(dep);
      if (!back) continue;
      if (back.has(file)) {
        const key = [file, dep].sort().join('|');
        if (!seen.has(key)) { seen.add(key); cycles.push(`${file} ↔ ${dep}`); }
      }
    }
  }
  assert.deepEqual(cycles, [], '存在循环依赖：\n  ' + cycles.join('\n  '));
});

test('异常：不允许空 catch 静默吞掉错误', () => {
  // 两种合规写法：
  //   1. catch (e) { log.warn('模块', '做了什么降级', e) }   —— 记日志
  //   2. catch { /* 可忽略：关闭已失效的 fd 失败不影响结果 */ } —— 写明理由
  // 只有「真正空着」的 catch 才算违规。加注释也算修复，但注释必须说清楚为什么可以忽略，
  // 否则下一个维护者还是不知道这里曾经出过错。
  const offenders = [];
  for (const file of libFiles()) {
    const lines = readLib(file).split('\n');
    lines.forEach((line, i) => {
      // 注释里举例说明 `catch (e) {}` 是在讲约定，不是真的这么写
      const code = line.replace(/\/\/.*$/, '').trim();
      if (!code || !/catch\s*(\([^)]*\))?\s*\{/.test(code)) return;

      // 取出 catch 块的内容：同行剩余部分 +（必要时）后续若干行，直到配对的 }
      let body = code.slice(code.indexOf('{') + 1);
      if (!/\}/.test(body)) {
        for (let k = i + 1; k < Math.min(lines.length, i + 8); k++) {
          if (/\}/.test(lines[k])) { body += '\n' + lines[k].slice(0, lines[k].indexOf('}')); break; }
          body += '\n' + lines[k];
        }
      }
      if (/\}/.test(body)) body = body.slice(0, body.indexOf('}'));

      // 有注释 = 写了「为什么可以忽略」，合规；只有空白才是真·静默吞掉。
      const hasComment = /\/\*|\/\//.test(body);
      const hasCode = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[\s\S]*$/gm, '').trim();
      if (!hasComment && !hasCode) offenders.push(`${file}:${i + 1}  ${line.trim()}`);
    });
  }
  assert.deepEqual(
    offenders,
    [],
    '这些地方吞掉了异常，出错时无从排查（要么用 log.warn 记日志，要么写注释说明为什么可以忽略）：\n  ' +
    offenders.join('\n  ')
  );
});

test('解析：JSON.parse 必须在 try 保护内或使用 json-safe', () => {
  const offenders = [];
  for (const file of libFiles()) {
    if (file === 'json-safe.js') continue; // 内部实现本身就是兜底处
    const lines = readLib(file).split('\n');
    lines.forEach((line, i) => {
      // 注释里提到 JSON.parse 是在解释约定，不是真的在解析，跳过
      const code = line.replace(/\/\/.*$/, '').replace(/\/\*[\s\S]*?\*\//g, '');
      if (!/JSON\.parse/.test(code)) return;
      // 同行就有 try，或前面 20 行内有未闭合的 try
      if (/try\s*\{[^}]*JSON\.parse/.test(code)) return;
      const back = lines.slice(Math.max(0, i - 20), i).join('\n');
      const opens = (back.match(/try\s*\{/g) || []).length;
      const closes = (back.match(/\}\s*(catch|finally)/g) || []).length;
      if (opens > closes) return;
      offenders.push(`${file}:${i + 1}  ${line.trim().slice(0, 60)}`);
    });
  }
  assert.deepEqual(
    offenders,
    [],
    '这些 JSON.parse 没有保护，数据库里一个坏字段就能让整个接口 500：\n  ' +
    offenders.join('\n  ')
  );
});

test('规模：单个模块不得超过 1200 行（超了就该按职责拆）', () => {
  // 迁移期的豁免名单：这些文件是历史包袱，拆分过程中逐步移出。
  // 加进这里必须有明确理由和拆分计划，不能当成永久许可证。
  //
  // 额度是**棘轮**：只许往下调，不许往上调。
  // 拆分完成后要把额度压到当时的实际行数，否则「拆完了」等于没拆——
  // 文件可以再悄悄长回原来的体积，而守卫还在放行。
  // 上一轮把 doc-engine 从 4135 拆到 3848、docs-page 从 3370 拆到 2859，
  // 额度就跟着压到这里：再加一行都会失败，逼着继续往下拆。
  const GRANDFATHERED = new Map([
    ['doc-engine.js', 3849],   // 原 4135；doc-types.js 已抽出，下一步拆生成管线
    ['docs-page.js', 2860],    // 原 3370；docs-page-css.js 已抽出，下一步拆卡片渲染
  ]);
  const offenders = [];
  for (const file of libFiles()) {
    const lines = readLib(file).split('\n').length;
    const cap = GRANDFATHERED.get(file) || 1200;
    if (lines > cap) offenders.push(`${file} 有 ${lines} 行（上限 ${cap}）`);
  }
  assert.deepEqual(offenders, [], '模块过大，职责不单一：\n  ' + offenders.join('\n  '));
});

test('依赖方向自检：L1 服务不得依赖任何上层模块', () => {
  const violations = [];
  for (const file of L1_SERVICES) {
    if (!fs.existsSync(path.join(LIB, file))) continue;
    for (const dep of staticDeps(file)) {
      if (/^handlers-/.test(dep) || /-page\.js$/.test(dep) || L2_ENGINES.has(dep) || dep === 'registry.js') {
        violations.push(`${file} → ${dep}`);
      }
    }
  }
  assert.deepEqual(violations, [], 'L1 领域服务必须是最底层，不能依赖上层：\n  ' + violations.join('\n  '));
});

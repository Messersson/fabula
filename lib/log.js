// 统一的日志出口。
//
// 为什么需要它：这个项目原先有 86 处 `catch (e) {}`。其中一部分是真的可以忽略
// （事务回滚失败、关闭一个已经坏掉的 fd、浏览器端 DOM 注入），但另一部分是
// 「降级了但不告诉任何人」——模型列表三处回退全失败、技能 JSON 坏掉、
// 恢复快照失败，用户只看到空列表，日志里一个字都没有。
//
// 两种处理方式，必须在代码里写清楚是哪一种：
//   1. 记日志：log.warn('模块', '发生了什么', error)
//   2. 明确注释：catch { /* 可忽略：原因 */ }
// 架构守卫 test/architecture.test.js 会检查这一点。
'use strict';

// 同一处告警只打一次：这类降级往往在循环里，每章刷一行会把日志刷爆。
const seen = new Set();

function stamp() {
  return new Date().toISOString().slice(11, 19);
}

function line(level, scope, message, error) {
  const detail = error && error.message ? `：${error.message}` : '';
  return `[${stamp()}] ${level} [${scope}] ${message}${detail}`;
}

// 降级路径：功能还能继续，但结果不再完整，需要有人知道。
function warn(scope, message, error) {
  const text = line('WARN', scope, message, error);
  if (seen.has(text)) return;
  seen.add(text);
  if (process.env.FABULA_LOG_SILENT === '1') return;
  console.warn(text);
}

// 不影响主流程的异常：默认不打印，但开了 FABULA_LOG_DEBUG=1 时能看到。
// 用于「已经明确兜底、只是想留一行痕迹」的位置。
function debug(scope, message, error) {
  if (process.env.FABULA_LOG_DEBUG !== '1') return;
  console.warn(line('DEBUG', scope, message, error));
}

function error(scope, message, err) {
  console.error(line('ERROR', scope, message, err));
}

// 测试用：清空去重表，避免上一个用例的静默把下一个用例的告警吃掉。
function resetForTest() {
  seen.clear();
}

module.exports = { warn, debug, error, resetForTest };

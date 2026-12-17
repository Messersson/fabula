// 引擎之间的能力注册表（依赖倒置）。
//
// 背景：doc-engine 生成完正文要自动送评，review-engine 评审时要读文档内容。
// 这是**真实的双向业务依赖**，不是「能力放错位置」，所以不能靠下沉解决。
//
// 做法是依赖倒置：双方都不 require 对方，而是把「我要对外提供什么」注册到这个中立模块，
// 需要时按名字取。这样两个引擎之间没有静态 require，依赖方向变成单向（都指向本模块），
// 循环消失，而运行时行为完全不变。
'use strict';

const registry = new Map();

// 注册：register('doc', { getProject, reviseSection, ... })
function register(name, api) {
  if (!name || !api || typeof api !== 'object') return;
  registry.set(String(name), api);
}

// 取用：const doc = get('doc'); doc.getProject(id)
// 取不到时返回空对象，让调用方走「功能不可用」分支而不是直接崩。
function get(name) {
  return registry.get(String(name)) || {};
}

// 是否有某能力（用于分支判断）
function has(name, method) {
  const api = registry.get(String(name));
  if (!api) return false;
  return method ? typeof api[method] === 'function' : true;
}

function clear() {
  registry.clear();
}

module.exports = { register, get, has, clear };

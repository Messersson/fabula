'use strict';

// 前端是预构建产物（web/assets/*.js，仓库里没有前端源码），有三处交互是在产物上直接改的：
//   1. 技能菜单不再排除「文风卡」（原来 Ab() 里 !xn(c) 把它们挡在外面）
//   2. 共创阶段（新书共创/设定整理）不再把技能写死成只有一个，已选的会一起带上
//   3. 共创阶段技能按钮不再禁用
//
// 这三处一旦被下一次前端构建覆盖，功能会静默回退——页面上看不出来「本该有」，
// 所以用测试盯住产物里的特征串。改前端源码重新构建后，记得把这三点补回去。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const assetsDir = path.join(__dirname, '..', 'web', 'assets');

function mainBundle() {
  const files = fs.readdirSync(assetsDir).filter((name) => /^index-.*\.js$/.test(name));
  assert.ok(files.length, '找不到前端主包（web/assets/index-*.js）');
  return files.map((name) => fs.readFileSync(path.join(assetsDir, name), 'utf-8')).join('\n');
}

test('技能菜单包含文风卡：Ab() 不再按 kind==="style" 过滤', () => {
  const js = mainBundle();
  assert.ok(!/c\.enabled&&!xn\(c\)&&!Eb\(c\)/.test(js),
    '技能菜单又把文风卡排除了：Ab() 里的 !xn(c) 回来了');
  assert.match(js, /function Ab\(a,l\)\{const o=l==="short";return a\.filter\(c=>c\.enabled&&!Eb\(c\)/,
    'Ab() 的过滤条件被改动，确认文风卡仍在候选里');
  // 文风卡单独成组，而不是混进「对话工具」
  assert.ok(js.includes('{key:"style",role:"standalone",label:"文风卡",items:[]}'), '缺少文风卡分组');
  assert.ok(js.includes('if(xn(d)){o[6].items.push(d);continue}'), '文风卡没有被路由到自己的分组');
});

test('共创阶段：已选技能会和「新书共创」一起提交', () => {
  const js = mainBundle();
  assert.ok(js.includes('Array.from(new Set([p,...h.map(k=>k.name)]))'),
    '共创阶段又变成只提交固定技能了，作者选的其他技能会被丢掉');
});

test('选中的文风卡真的会提交上去（eo 的第二次过滤也放开了）', () => {
  // 只放开菜单（Ab）不够：算「已选技能」用的 eo() 里还有一层 kind!=="style"，
  // 结果是菜单里能点、按钮计数不涨、提交时被丢掉——最难查的那种「看起来做了」。
  const js = mainBundle();
  assert.ok(js.includes('const h=a.filter(k=>o[k.id]===!0||o[k.name]===!0)'),
    'AN() 又在用 eo() 算已选技能，文风卡提交不上去');
  assert.ok(js.includes('const g=l.filter(k=>o[k.id]===!0||o[k.name]===!0).length'),
    '技能按钮的计数又把文风卡排除了');
});

test('文风卡与主技能可以共存（选它不会把已选的写法挤掉）', () => {
  const js = mainBundle();
  assert.ok(js.includes('if(!xn(o)&&(m==="primary"||m==="standalone"))'), '选文风卡不应清空其它技能');
  assert.ok(js.includes('p.id!==o.id&&!xn(p)&&(_==="primary"||_==="standalone")'), '选主技能不应清空文风卡');
});

test('共创阶段：技能按钮可用（不再 disabled）', () => {
  const js = mainBundle();
  assert.ok(!/disabled:d,onClick:\(\)=>h\(k=>!k\),title:d\?"新书共创/.test(js),
    '技能按钮又变成共创期间禁用了');
  assert.ok(js.includes('disabled:!1,onClick:()=>h(k=>!k)'), '技能按钮应始终可点');
});

test('技能按工作台隔离：注入脚本把 doc 域技能挡在小说侧之外', () => {
  // 作者明确要求隔离：公文/合同/可行性研究这类文档技能不该出现在小说对话里。
  // 小说侧由 glue.js 在 IPC 层过滤，文档侧由 doc-engine 的 resolveSkills 过滤，两边都要在。
  const glue = fs.readFileSync(path.join(__dirname, '..', 'lib', 'glue.js'), 'utf-8');
  assert.ok(/if \(s\.domain === 'doc'\) continue;/.test(glue), '注入脚本必须挡掉文档技能');
  assert.ok(!/const hidden = s\.kind === 'style' \|\|/.test(glue),
    '文风卡不该再复制一份，会和菜单里的「文风卡」分组重复');
  assert.ok(glue.includes("s.usageMode === 'primary'"), '官方写法仍需要 chat 副本，否则聊天里选不到');

  const docEngine = fs.readFileSync(path.join(__dirname, '..', 'lib', 'doc-engine.js'), 'utf-8');
  assert.ok(/filter\(\(skill\) => skill\.domain === 'doc'\)/.test(docEngine), '文档侧也要过滤掉小说技能');
});

test('建书弹窗有「创作技能」选择器，且选中项会并进创建那一轮', () => {
  // 官方前端的建书弹窗只有题材/书名/章数，建书时写死 skills:['新书共创']。
  // 选择器是注入脚本补的，选中结果在 chat_stream 提交时并进 skills。
  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('__wx_createskills'), '弹窗里没有注入技能选择器');
  assert.ok(injected.includes("cmd === 'chat_stream'"), '提交时没有合并选中的技能');
  assert.ok(injected.includes("args.skills.indexOf('新书共创')"), '合并要限定在建书那一轮');
  assert.ok(injected.includes('window.__wxCreateSkills'), '选中结果没有可传递的落点');
});

test('建书弹窗有「写作配置」，且建书时按它写入本书设置', () => {
  // 官方前端把篇制/字数/偏好/去味/文风/四类写法放在建书之后的「本书写作配置」里，
  // 建书时 AI 已经按默认值开始共创，作者还得回头改一遍。
  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('__wx_createcfg'), '弹窗里没有写作配置面板');
  for (const key of ['book_form', 'book_body_length', 'book_pref_dialogue', 'book_pref_emotion',
    'book_pref_pacing', 'book_pref_style', 'book_humanize', 'book_style']) {
    assert.ok(injected.includes(key), `写作配置缺少 ${key}`);
  }
  assert.ok(injected.includes("'book_primary_skill:' + task[0]"), '四类写法没有配置入口');
  assert.ok(injected.includes("__rawListSkills('set_setting'"), '配置没有在建书那一轮写入');
  // 写法存的是技能 id（后端按 id 查 skills），不能写成名字
  assert.ok(injected.includes('prim[tk].push([sk.id, sk.name])'), '写法下拉的值必须是技能 id');
  // 旧的注入面板已停用，避免两套 UI 同时出现
  assert.ok(!injected.includes('installBookCreationConfig();'), '旧的建书面板又启用了，会和新的重复');
});

test('建书面板覆盖两个分支：开启新书 + 我有设定·带稿共建', () => {
  // 「我有设定·带稿共建」是子弹窗，没有 .nb__modes 标签栏——只按标签栏判断会漏掉它，
  // 表现为「全托管/带稿共建里看不到技能与写作配置」。
  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('const isCreateModal'), '缺少建书弹窗判定');
  assert.ok(injected.includes('/章节计划/.test(modal.textContent'), '判定要认「章节计划」，否则带稿共建被漏掉');
  assert.equal((injected.match(/isCreateModal\(modal\)/g) || []).length, 2,
    '技能选择器与写作配置都要用同一判定');
});

test('评审入口在输入坞里（技能/文件旁边），不在标题栏', () => {
  // 写作时最需要的两个动作是「继续写」和「让人看看」；后者藏在标题栏就得多点一次。
  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('__wx_dockreview'), '输入坞里没有评审入口');
  assert.ok(injected.includes("querySelector('.dock__toolbar')"), '要挂到输入坞工具栏上');
  assert.ok(!injected.includes('__wx_reviewlink'), '标题栏的评审胶囊应该已经移除');
});

test('同一工作台内：没声明适用任务的技能对所有任务可见', () => {
  // 前端按「当前任务」过滤辅助技能：没写 targets 时回退成 ['chat']，
  // 于是作者一选「正文写法」（任务=body），自己新建的通用技能也被整组滤掉。
  // 现在「没声明范围」= 本工作台内通用（跨工作台仍由 domain 隔离）。
  const js = mainBundle();
  assert.ok(js.includes('?["humanize"]:["plot","outline","body","revise","review","chat"]}'),
    '未声明范围的技能应视为通用，而不是只用于聊天');
  assert.ok(!js.includes('?["humanize"]:["chat"]}'), '旧回退（只用于聊天）不能回来');
});

test('IPC token 失效（403）时任何脚本的 /ipc/ 请求都会自动强刷一次', () => {
  // 服务重启/在线更新后 IPC token 会变：旧标签页里注入脚本（书源搜索、章节计划等）各自写的 fetch
  // 拿到 403 只会显示「IPC 授权失效」，页面不会自己刷新——书源下拉就空了。
  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('__wxIpcFetchWrapped'), '缺少统一的 /ipc/ 403 自动刷新包装');
  assert.ok(injected.includes('resp.status === 403 && !window.__wxReloading'), '403 时只强刷一次，避免死循环');
  assert.ok(injected.includes('页面授权已过期'), '注入脚本遇到 403 要给明确提示');
});

test('风格蒸馏弹窗被书源面板撑高后，底部「开始蒸馏」按钮仍在视口内可点到', () => {
  // 官方 .modal 没有高度上限：书源面板把「提炼写作风格」弹窗撑得比视口还高，
  // 弹窗在遮罩里居中溢出，标题和底部按钮都被挤出屏幕，用户点不到「开始蒸馏」。
  const glue = require('../lib/glue');
  const injected = typeof glue === 'function' ? glue() : String(glue);
  assert.ok(injected.includes('.modal.dsrc-host{'), '缺少宿主弹窗高度限制样式');
  assert.ok(injected.includes('max-height:calc(100vh - 32px)'), '弹窗没有视口高度上限');
  assert.ok(injected.includes('.modal.dsrc-host{max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);overflow-y:auto'), '弹窗需限高并整体可滚动');
  assert.ok(injected.includes('.modal.dsrc-host .modal__foot{position:sticky;bottom:0'), '底部按钮区需要 sticky 常驻可见');
  assert.ok(injected.includes("host.dialog.classList.add('dsrc-host')"), '挂载书源面板时要标记宿主弹窗');
});

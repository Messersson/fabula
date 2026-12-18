'use strict';

// 统一团队署名与仓库信息页脚（供 SSR 页面复用，零外部依赖）。
const TEAM_NAME = '节点动力';
const TEAM_EMAIL = 'L20240610@outlook.com';
const REPO_URL = 'https://github.com/Messersson/fabula';

/**
 * 渲染统一的专业团队页脚 HTML（含团队名称、邮箱与仓库跳转链接）。
 */
function renderTeamFooter() {
  return `<footer style="margin-top:28px;padding-top:12px;border-top:1px solid rgba(128,128,128,0.22);display:flex;flex-wrap:wrap;gap:14px;justify-content:space-between;align-items:center;font-size:12px;color:#6b7280">
 <span>开发团队：<strong>${TEAM_NAME}</strong></span>
 <span>联系邮箱：<a href="mailto:${TEAM_EMAIL}" style="color:inherit;text-decoration:underline">${TEAM_EMAIL}</a></span>
 <span>项目仓库：<a href="${REPO_URL}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline">${REPO_URL}</a></span>
</footer>`;
}

module.exports = {
  TEAM_NAME,
  TEAM_EMAIL,
  REPO_URL,
  renderTeamFooter,
};

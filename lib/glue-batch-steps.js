'use strict';

// 全托管收尾下一步按钮（从 glue.js 抽出以保持单模块职责清晰与体积精简）。
module.exports = function batchStepsSnippet() {
  return `
  const showBatchSteps = (result) => {
    try {
      if (!document.body) return;
      var old = document.getElementById('__wx_batchsteps');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      var steps = Array.isArray(result && result.nextSteps) ? result.nextSteps : [];
      if (!steps.length) return;
      var dock = document.querySelector('.dockwrap') || document.querySelector('.dock__toolbar');
      if (!dock || !dock.parentNode) return;
      var created = result && result.created ? result.created.length : 0;
      var failed = result && result.failed ? result.failed.length : 0;
      var head = failed
        ? '全托管跑完：新写 ' + created + ' 章，' + failed + ' 章失败。下一步想做哪个？'
        : '全托管跑完：新写 ' + created + ' 章。下一步想做哪个？';
      var box = document.createElement('div');
      box.id = '__wx_batchsteps';
      box.style.cssText = 'margin:8px 10px 0;padding:9px 11px;border:1px solid #e3e7ef;'
        + 'border-radius:10px;background:#f7f9fd;font-size:13px;color:#202124;line-height:1.6';
      box.innerHTML = '<div style="margin-bottom:6px;color:#4a5160">'
        + head.replace(/[<>&]/g, '') + '</div>'
        + '<div id="__wx_batchsteps_list" style="display:flex;flex-wrap:wrap;gap:6px"></div>';
      dock.parentNode.insertBefore(box, dock);
      var list = box.querySelector('#__wx_batchsteps_list');
      steps.forEach(function (step, i) {
        if (!step || !step.label) return;
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = String(step.label);
        btn.style.cssText = 'font:inherit;font-size:12.5px;padding:4px 11px;border-radius:999px;'
          + 'cursor:pointer;border:1px solid ' + (i === 0 ? '#c3d3f7' : '#e1e4ea')
          + ';background:' + (i === 0 ? '#eaf1ff' : '#fff') + ';color:#202124';
        btn.onclick = function () {
          var prompt = String(step.prompt || step.label);
          var skills = step.skill ? [step.skill] : [];
          Promise.resolve(internals.invoke('chat_stream', {
            text: prompt, displayText: prompt, skills: skills, files: [], clearComposer: false,
          })).catch(function (e) { _quiet('stepClick:' + step.label, e); });
          box.parentNode && box.parentNode.removeChild(box);
        };
        list.appendChild(btn);
      });
      var close = document.createElement('button');
      close.type = 'button';
      close.textContent = '先不用';
      close.style.cssText = 'font:inherit;font-size:12px;padding:4px 8px;border:0;background:none;'
        + 'color:#7b8494;cursor:pointer;text-decoration:underline';
      close.onclick = function () { box.parentNode && box.parentNode.removeChild(box); };
      list.appendChild(close);
    } catch (e) { /* DOM 结构变了就安静放弃，不打断主流程 */ }
  };`.trim();
};

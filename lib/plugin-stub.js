'use strict';

// Tauri 插件桩：把前端调用的 plugin:* 命令映射成固定返回值。
//
// 为什么单独一个模块：这是一个**纯查找表**，80 行 switch，没有任何状态。
// 它原来占了 handlers-misc 的尾部，但那 2800 行里唯一与它相关的信息是
// 「离线版没有原生窗口，所以窗口操作全部返回 null」。抽出来之后，
// 这个事实写在文件头就够了，不用再翻两千行去确认它到底做了什么。
//
// 未知命令返回 null 而不是抛错：前端有大量可选的窗口调用，
// 缺一个就白屏的代价远大于静默降级。

function pluginStub(name) {
  switch (name) {
    case 'plugin:app|app_os': return 'win32';
    case 'plugin:app|name': return 'Fabula';
    case 'plugin:app|version': return '1.0.3';
    case 'plugin:app|tauri_version': return '2.11.3';
    case 'plugin:app|identifier': return 'com.fabula.app';
    case 'plugin:app|set_app_theme': case 'plugin:app|app_hide': case 'plugin:app|app_show': case 'plugin:app|set_dock_visibility':
    case 'plugin:event|emit': case 'plugin:event|emit_to': case 'plugin:event|listen': case 'plugin:event|unlisten':
    case 'plugin:event|register_listener': case 'plugin:event|registerListener': case 'plugin:event|remove_listener':
    case 'plugin:process|restart': case 'plugin:resources|close':
      return null;
    case 'plugin:dialog|open': case 'plugin:dialog|save': return null;
    case 'plugin:window|theme': return 'light';
    case 'plugin:window|title': return 'Fabula';
    case 'plugin:window|inner_size': case 'plugin:window|outer_size': return { width: 1280, height: 800 };
    case 'plugin:window|inner_position': case 'plugin:window|outer_position': return { x: 0, y: 0 };
    case 'plugin:window|scale_factor': return 1;
    case 'plugin:window|is_maximized': case 'plugin:window|is_focused': case 'plugin:window|is_visible':
    case 'plugin:window|is_resizable': case 'plugin:window|is_closable': case 'plugin:window|is_minimizable':
    case 'plugin:window|is_maximizable': case 'plugin:window|is_decorated': case 'plugin:window|is_enabled':
    case 'plugin:window|is_fullscreen': case 'plugin:window|is_minimized': case 'plugin:window|is_always_on_top':
      return true;
    case 'plugin:window|set_title': case 'plugin:window|set_size': case 'plugin:window|set_position':
    case 'plugin:window|set_min_size': case 'plugin:window|set_max_size': case 'plugin:window|set_theme':
    case 'plugin:window|set_icon': case 'plugin:window|set_title_bar_style': case 'plugin:window|start_dragging':
    case 'plugin:window|set_decorations': case 'plugin:window|set_shadow': case 'plugin:window|set_effects':
    case 'plugin:window|set_ignore_cursor_events': case 'plugin:window|set_cursor_visible':
    case 'plugin:window|set_cursor_icon': case 'plugin:window|set_cursor_position':
    case 'plugin:window|set_cursor_grab': case 'plugin:window|set_cursor_position': case 'plugin:window|set_badge_count':
    case 'plugin:window|set_badge_label': case 'plugin:window|set_visible_on_all_workspaces':
    case 'plugin:window|set_skip_taskbar': case 'plugin:window|set_closable': case 'plugin:window|set_always_on_top':
    case 'plugin:window|set_always_on_bottom': case 'plugin:window|set_minimizable': case 'plugin:window|set_maximizable':
    case 'plugin:window|set_resizable': case 'plugin:window|set_focusable': case 'plugin:window|set_enabled':
    case 'plugin:window|set_content_protected': case 'plugin:window|set_focus': case 'plugin:window|show':
    case 'plugin:window|hide': case 'plugin:window|minimize': case 'plugin:window|maximize': case 'plugin:window|unmaximize':
    case 'plugin:window|toggle_maximize': case 'plugin:window|close': case 'plugin:window|destroy':
    case 'plugin:window|center': case 'plugin:window|set_focus': case 'plugin:window|set_progress_bar':
    case 'plugin:window|start_resize_dragging': case 'plugin:window|request_user_attention':
    case 'plugin:window|set_badge_count': case 'plugin:window|set_size_constraints':
      return null;
    case 'plugin:window|get_all_windows': return [{ label: 'main' }];
    case 'plugin:image|new': return { width: 1, height: 1 };
    case 'plugin:image|size': case 'plugin:image|rgba': return { width: 1, height: 1 };
    case 'plugin:image|from_bytes': case 'plugin:image|from_path': return { width: 1, height: 1 };
    case 'plugin:updater|check': return null;
    case 'plugin:updater|download': case 'plugin:updater|install': case 'plugin:updater|download_and_install':
      { const e = new Error('离线复刻版无更新通道'); throw e; }
    default: return null;
  }
}

module.exports = { pluginStub };

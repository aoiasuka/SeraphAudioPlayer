//! Tauri shell 层。
//!
//! 职责：
//! - 启动 Tauri runtime + 注册窗口
//! - 把 IPC 命令转发给 `seraph-core`
//! - 把 `PlayerEvent` 桥接成前端能收到的事件
//!
//! 注意：所有真正的音频逻辑都不在这里写，而是交给 `crates/seraph-*`。

mod diagnostics;
mod ipc;
#[cfg(windows)]
mod smtc;
mod state;
#[cfg(windows)]
mod taskbar;
mod visualizer_service;
mod visualizer_wire;

use state::AppState;
use tauri::Manager;

pub fn run() {
    // F-03：先把生成的 handler 绑成具名值，好在外面套一层窗口白名单拦截。
    // 需要显式标注 Runtime（generate_handler! 本身是泛型的，单独绑定推不出来）。
    let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
            ipc::playback::play,
            ipc::playback::edit_temporary_queue,
            ipc::playback::get_playback_plan,
            ipc::playback::set_sleep_timer,
            ipc::playback::sync_playback_queue,
            ipc::playback::set_playback_modes,
            ipc::playback::pause,
            ipc::playback::stop,
            ipc::playback::seek,
            ipc::playback::next_track,
            ipc::playback::prev_track,
            ipc::playback::set_volume,
            ipc::playback::set_replay_gain,
            ipc::playback::get_applied_gain,
            ipc::playback::select_output_device,
            ipc::playback::set_output_driver,
            ipc::playback::set_smtc_enabled,
            ipc::playback::set_taskbar_features,
            ipc::playback::set_taskbar_lyrics_enabled,
            ipc::playback::set_taskbar_lyrics_click_through,
            ipc::playback::position_taskbar_bar,
            ipc::playback::set_taskbar_lyrics_position,
            ipc::playback::get_playback_snapshot,
            ipc::playback::toggle_play,
            ipc::cache::clear_cache,
            ipc::cache::get_cache_status,
            ipc::cache::update_cache_settings,
            ipc::library::check_library_files,
            ipc::library::cancel_library_check,
            ipc::library::inspect_replacement,
            ipc::library::repair_library_files,
            ipc::library::get_playlist,
            ipc::library::get_library_updates,
            ipc::library::managed_folders,
            ipc::library::preview_library_scan,
            ipc::library::cancel_library_scan,
            ipc::library::apply_library_scan,
            ipc::library::inspect_library,
            ipc::library::complete_library,
            ipc::library::get_track_info,
            ipc::library::delete_track,
            ipc::library::delete_tracks,
            ipc::library::import_tracks,
            ipc::bilibili::bilibili_ffmpeg_status,
            ipc::bilibili::download_ffmpeg,
            ipc::bilibili::bilibili_login_qrcode,
            ipc::bilibili::bilibili_login_status,
            ipc::bilibili::bilibili_logout,
            ipc::bilibili::bilibili_poll_login,
            ipc::bilibili::import_bilibili_audio,
            ipc::bilibili::import_bilibili_audio_with_options,
            ipc::bilibili::bilibili_video_info,
            ipc::bilibili::import_bilibili_video,
            ipc::bilibili::import_bilibili_favorites,
            ipc::bilibili::cancel_bilibili_favorites_import,
            ipc::library::apply_online_lyrics,
            ipc::library::fetch_online_lyrics,
            ipc::library::find_local_lyrics,
            ipc::library::test_amll_ttml_db,
            ipc::library::set_lyrics_exclude_rules,
            ipc::library::validate_lyrics_exclude_rules,
            ipc::library::set_lyrics_display_options,
            ipc::library::set_track_lyrics_pinned,
            ipc::library::fetch_online_cover,
            ipc::library::save_track_lyrics,
            ipc::library::export_track_lyrics,
            ipc::library::list_devices,
            ipc::update::check_for_update,
            ipc::update::open_release_page,
            ipc::playlist_io::import_playlist_m3u8,
            ipc::playlist_io::export_playlist_m3u8,
            ipc::system::reveal_in_explorer,
            ipc::system::focus_main_window,
            ipc::system::open_help_url,
            ipc::dsp::set_dsp_settings,
            ipc::dsp::import_eq_preset,
            ipc::dsp::export_eq_preset,
            ipc::config::export_app_config,
            ipc::config::import_app_config,
            ipc::personal_data::load_personal_data,
            ipc::personal_data::save_personal_data,
            ipc::library::get_taskbar_track_info,
            ipc::visualizer::get_spectrum_frame,
            ipc::visualizer::get_analysis_frame,
            ipc::visualizer::reset_analysis_meters,
            diagnostics::log_frontend,
        ]);

    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        // 第二个实例只唤起现有窗口，不再次读写同一曲库或水合持久化设置。
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        });
    }));
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::new())
        // F-03：Tauri v2 的 capabilities 只约束 core/插件命令，`generate_handler!`
        // 注册的自定义命令对**所有**窗口一律开放。歌词条窗口渲染的是外部歌词与
        // 元数据，一旦其渲染面被攻破就能调用任意文件读写 / 子进程命令。
        // 这里做中央拦截：非主窗口只放行它实际需要的只读命令。
        .invoke_handler(move |invoke| {
            let label = invoke.message.webview().label().to_string();
            let command = invoke.message.command().to_string();
            if !command_allowed_for_window(&label, &command) {
                invoke.resolver.reject(format!(
                    "command `{command}` is not available to window `{label}`"
                ));
                return true;
            }
            handler(invoke)
        })
        .setup(|app| {
            diagnostics::init(app.handle());
            ipc::library::start_folder_watch(app.handle());
            if let Ok(app_dir) = app.path().app_data_dir() {
                seraph_decoder::configure_ffmpeg_search_dirs([app_dir.join("ffmpeg")]);
                // 本地曲目内嵌封面提取到 covers 目录后经 asset 协议供 <img> 加载，
                // 范围只放开这一个目录
                let _ = app
                    .asset_protocol_scope()
                    .allow_directory(app_dir.join("covers"), false);
            }
            app.state::<AppState>().start_sleep_clock();
            ipc::events::wire_event_bus(app.handle().clone());
            // Windows 系统媒体控件：媒体键 + 锁屏/音量浮窗曲目展示
            #[cfg(windows)]
            smtc::init(app.handle());
            // Windows 任务栏：缩略图播控按钮 + 图标播放进度条
            #[cfg(windows)]
            taskbar::init(app.handle());
            spawn_reveal_fallback(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // 主窗口关闭 = 退出应用：任务栏歌词条窗口必须联动销毁，否则
            // Tauri 因残留窗口不退出——播放继续、歌词条还在、主界面却回不来。
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::CloseRequested { .. })
            {
                if let Some(bar) = window.app_handle().get_webview_window("taskbar-lyrics") {
                    let _ = bar.destroy();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Seraph Audio Player");
}

/// 主窗口显示的超时兜底时长。
const MAIN_WINDOW_REVEAL_FALLBACK: std::time::Duration = std::time::Duration::from_secs(10);

/// BUG-02：主窗口 `visible:false`，正常由前端首帧绘制后显示（`useRevealWindow`），
/// React 崩溃兜底页也会自己显示。但前端在 React 挂载前就失败（store 模块求值期
/// 抛错、bundle 加载失败）时没有任何代码会显示窗口——进程在后台、用户只觉得
/// 「双击没反应」。超时后仍不可见即强制显示，至少能看到界面或 WebView 错误页。
/// 在独立线程里调用：窗口操作要主线程事件循环配合，这里等待不阻塞它。
fn spawn_reveal_fallback(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let spawned = std::thread::Builder::new()
        .name("main-window-reveal-fallback".into())
        .spawn(move || {
            std::thread::sleep(MAIN_WINDOW_REVEAL_FALLBACK);
            if !window.is_visible().unwrap_or(true) {
                tracing::warn!("前端未在超时内显示主窗口，已强制显示");
                let _ = window.show();
            }
        });
    if let Err(err) = spawned {
        tracing::warn!("无法启动主窗口显示兜底线程：{err}");
    }
}

/// F-03：任务栏歌词条窗口允许调用的自定义命令白名单。
///
/// **这份名单必须与 `src/taskbar/` 里实际 `invoke(...)` 的命令逐一对应**——
/// 下面的 `taskbar_allowlist_covers_every_command_the_bar_invokes` 测试会去读
/// 前端源码做交叉核对。v0.5.7 的教训：名单是照着文档描述写的（"拉数据 + 唤起主窗口
/// 四个命令"），没核对真实代码，结果把播放/上一首/下一首/进度拖动/拖拽移动
/// 五个命令全拦掉了，歌词条控件整排失效。
///
/// 放行标准是「歌词条实际需要且无副作用面」：播放控制与窗口定位没有文件 IO、
/// 子进程或凭据接触面。仍然严禁的是文件读写（config/eq/m3u8 导入导出）、
/// 子进程（reveal/download_ffmpeg）、登录凭据与曲库写入命令。
///
/// 给歌词条新增命令时：先加进这里，测试才会过；给主窗口用的不要动这个名单。
const TASKBAR_LYRICS_ALLOWED_COMMANDS: &[&str] = &[
    // 数据拉取（只读）
    "get_playback_snapshot",
    "get_taskbar_track_info",
    // 播控按钮：播放/暂停、上一首、下一首、进度条拖动
    "toggle_play",
    "next_track",
    "prev_track",
    "seek",
    // 窗口：拖拽移动自身、⌂ 唤起主窗口
    "position_taskbar_bar",
    "focus_main_window",
    // REL-07：诊断日志（限长、单行化、按窗口限频，无文件路径 / 子进程接触面）
    "log_frontend",
];

fn command_allowed_for_window(label: &str, command: &str) -> bool {
    match label {
        "main" => true,
        "taskbar-lyrics" => TASKBAR_LYRICS_ALLOWED_COMMANDS.contains(&command),
        // 未知 label：应用只建这两个窗口，出现第三个即视为异常，一律拒绝
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taskbar_lyrics_window_cannot_reach_sensitive_commands() {
        // F-03：歌词条被攻破也不得触到文件读写 / 子进程 / 凭据命令
        for command in [
            "export_app_config",
            "import_app_config",
            "import_eq_preset",
            "export_eq_preset",
            "import_playlist_m3u8",
            "export_playlist_m3u8",
            "reveal_in_explorer",
            "download_ffmpeg",
            "import_tracks",
            "delete_track",
            "delete_tracks",
            "save_track_lyrics",
            "export_track_lyrics",
            "set_lyrics_display_options",
            "set_track_lyrics_pinned",
            "bilibili_login_qrcode",
            "clear_cache",
        ] {
            assert!(
                !command_allowed_for_window("taskbar-lyrics", command),
                "taskbar-lyrics must not be allowed to call {command}"
            );
            assert!(
                command_allowed_for_window("main", command),
                "main window must still be allowed to call {command}"
            );
        }
    }

    #[test]
    fn taskbar_lyrics_window_keeps_the_commands_it_actually_needs() {
        for command in TASKBAR_LYRICS_ALLOWED_COMMANDS {
            assert!(command_allowed_for_window("taskbar-lyrics", command));
        }
    }

    /// F-03 回归闸：白名单必须覆盖歌词条前端真实 `invoke` 的每一个命令。
    ///
    /// v0.5.7 的名单是照文档描述写的，漏了 toggle_play / next_track / prev_track /
    /// seek / position_taskbar_bar 五个，歌词条播控整排失效。人工比对靠不住，
    /// 这里直接扫 `src/taskbar/` 的源码做交叉核对。
    #[test]
    fn taskbar_allowlist_covers_every_command_the_bar_invokes() {
        let taskbar_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("workspace root")
            .join("src")
            .join("taskbar");
        assert!(
            taskbar_dir.is_dir(),
            "找不到歌词条前端源码目录: {}",
            taskbar_dir.display()
        );

        let mut invoked = std::collections::BTreeSet::new();
        let mut scanned = 0_usize;
        for entry in std::fs::read_dir(&taskbar_dir).expect("read taskbar dir") {
            let path = entry.expect("dir entry").path();
            if !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext == "ts" || ext == "tsx")
            {
                continue;
            }
            scanned += 1;
            let source = std::fs::read_to_string(&path).expect("read taskbar source");
            // 匹配 `invoke("cmd")` 与 `invoke<T>("cmd")`；命令名是 snake_case 字面量。
            for (index, _) in source.match_indices("invoke") {
                let rest = &source[index + "invoke".len()..];
                // 跳过可能的泛型参数
                let rest = match rest.strip_prefix('<') {
                    Some(after) => match after.find('>') {
                        Some(end) => &after[end + 1..],
                        None => continue,
                    },
                    None => rest,
                };
                let Some(rest) = rest.strip_prefix('(') else {
                    continue;
                };
                let rest = rest.trim_start();
                let Some(rest) = rest.strip_prefix('"') else {
                    continue;
                };
                let Some(end) = rest.find('"') else { continue };
                let name = &rest[..end];
                if !name.is_empty()
                    && name
                        .chars()
                        .all(|ch| ch.is_ascii_lowercase() || ch == '_' || ch.is_ascii_digit())
                {
                    invoked.insert(name.to_string());
                }
            }
        }

        assert!(scanned > 0, "没扫到任何歌词条源码文件");
        assert!(
            !invoked.is_empty(),
            "没从歌词条源码里解析出任何 invoke 命令，解析逻辑可能失效了"
        );

        let missing: Vec<_> = invoked
            .iter()
            .filter(|name| !TASKBAR_LYRICS_ALLOWED_COMMANDS.contains(&name.as_str()))
            .collect();
        assert!(
            missing.is_empty(),
            "歌词条会调用但白名单没放行的命令（运行期会被拒绝、控件失效）: {missing:?}\n\
             实际调用: {invoked:?}\n白名单: {TASKBAR_LYRICS_ALLOWED_COMMANDS:?}"
        );

        // 反向：名单里有前端根本不用的条目 = 白给的攻击面，也要清掉
        let unused: Vec<_> = TASKBAR_LYRICS_ALLOWED_COMMANDS
            .iter()
            .filter(|name| !invoked.contains(**name))
            .collect();
        assert!(
            unused.is_empty(),
            "白名单里有歌词条并不调用的命令，应删除以保持最小权限: {unused:?}"
        );
    }

    #[test]
    fn unknown_windows_are_denied_everything() {
        assert!(!command_allowed_for_window(
            "popup",
            "get_playback_snapshot"
        ));
        assert!(!command_allowed_for_window("", "play"));
    }
}

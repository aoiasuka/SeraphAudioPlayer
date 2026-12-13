//! 应用配置导出 / 导入 IPC（v0.4.8 设置备份）。
//!
//! 前端把全部持久化设置（播放偏好 / EQ 与 DSP / 声学分析设置）打包为一个
//! JSON 文本；这里只负责文件读写与基本防护，结构校验与应用由前端完成
//! （写回 localStorage 后重载水合）。文件 IO 走 spawn_blocking 不占主线程。

use super::error::{IpcError, IpcErrorCode, IpcResult};
use super::path_guard::{validate_export_path, validate_import_path};

/// 配置文件大小上限：全部 store 序列化通常 <100KB，2MB 足够宽裕，
/// 同时挡住误选巨型文件。
const MAX_CONFIG_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_PERSONAL_BACKUP_BYTES: usize = 32 * 1024 * 1024;

fn check_size(size: usize, personal: bool) -> IpcResult<()> {
    let (label, limit) = if personal {
        ("个人数据", MAX_PERSONAL_BACKUP_BYTES)
    } else {
        ("配置", MAX_CONFIG_FILE_BYTES)
    };
    if size > limit {
        return Err(IpcError::invalid_input(format!(
            "{label}文件过大，上限 {} MiB",
            limit / 1024 / 1024
        )));
    }
    Ok(())
}

#[tauri::command]
pub async fn export_app_config(
    path: String,
    content: String,
    personal_data: Option<bool>,
) -> IpcResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        export_app_config_inner(&path, &content, personal_data.unwrap_or(false))
    })
    .await
    .map_err(|err| IpcError::from(format!("export config task panicked: {err}")))?
}

fn export_app_config_inner(path: &str, content: &str, personal: bool) -> IpcResult<()> {
    check_size(content.len(), personal)?;
    if content.is_empty() {
        return Err(IpcError::invalid_input("没有可导出的配置内容"));
    }
    // F-02：命令边界不能相信渲染进程传来的路径（正常来自 dialog，但 IPC 可被绕过）
    let target = validate_export_path(path, &["json"])?;
    // SEC3-03：临时文件 + 改名，写到一半失败不会把已有的配置文件截断
    super::fs_util::write_atomic(&target, content.as_bytes())
        .map_err(|err| IpcError::new(IpcErrorCode::Io, format!("写入配置失败: {err}")))?;
    Ok(())
}

#[tauri::command]
pub async fn import_app_config(path: String, personal_data: Option<bool>) -> IpcResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        import_app_config_inner(&path, personal_data.unwrap_or(false))
    })
    .await
    .map_err(|err| IpcError::from(format!("import config task panicked: {err}")))?
}

fn import_app_config_inner(path: &str, personal: bool) -> IpcResult<String> {
    use std::io::Read;
    let path = validate_import_path(path, &["json"])?;
    let limit = if personal {
        MAX_PERSONAL_BACKUP_BYTES
    } else {
        MAX_CONFIG_FILE_BYTES
    };
    let mut bytes = Vec::new();
    std::fs::File::open(&path)
        .map_err(|_| IpcError::not_found(format!("文件不存在: {}", path.display())))?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| IpcError::new(IpcErrorCode::Io, format!("读取文件失败: {err}")))?;
    check_size(bytes.len(), personal)?;
    let text =
        String::from_utf8(bytes).map_err(|_| IpcError::invalid_input("文件不是有效的 UTF-8"))?;
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_path(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("seraph-app-config-{}-{name}", std::process::id()))
    }

    #[test]
    fn export_appends_json_extension_and_writes_content() {
        let base = temp_path("export-base");
        export_app_config_inner(&base.to_string_lossy(), "{\"version\":1}", false).unwrap();
        let target = base.with_extension("json");
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"version\":1}");
        let _ = fs::remove_file(target);
    }

    #[test]
    fn export_rejects_empty_path_or_content() {
        assert!(export_app_config_inner("", "x", false).is_err());
        assert!(export_app_config_inner("out.json", "", false).is_err());
    }

    #[test]
    fn import_round_trips_utf8_and_strips_bom() {
        let file = temp_path("import.json");
        fs::write(&file, "\u{feff}{\"stores\":{}}").unwrap();
        let text = import_app_config_inner(&file.to_string_lossy(), false).unwrap();
        assert_eq!(text, "{\"stores\":{}}");
        let _ = fs::remove_file(file);
    }

    #[test]
    fn personal_backup_uses_separate_byte_limit() {
        let file = temp_path("personal.json");
        let text = "歌".repeat(750_000);
        let path = file.to_string_lossy();
        assert!(export_app_config_inner(&path, &text, false).is_err());
        export_app_config_inner(&path, &text, true).unwrap();
        assert!(import_app_config_inner(&path, false).is_err());
        assert_eq!(import_app_config_inner(&path, true).unwrap(), text);
        assert!(check_size(MAX_PERSONAL_BACKUP_BYTES + 1, true).is_err());
        let _ = fs::remove_file(file);
    }

    #[test]
    fn import_rejects_missing_or_empty_path() {
        assert_eq!(
            import_app_config_inner("", false).unwrap_err().code,
            IpcErrorCode::InvalidInput
        );
        let missing = temp_path("missing.json");
        assert_eq!(
            import_app_config_inner(&missing.to_string_lossy(), false)
                .unwrap_err()
                .code,
            IpcErrorCode::NotFound
        );
    }
}

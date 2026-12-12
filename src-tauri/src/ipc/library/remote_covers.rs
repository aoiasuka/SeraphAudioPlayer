//! B 站封面下载到本地，前端不再直接访问外域图床。
use super::prelude::*;
use crate::ipc::url_guard::{is_https_url_with_host_suffix, BILIBILI_IMAGE_HOST_SUFFIXES};
use tauri::Emitter;

fn allowed(url: &str) -> bool {
    is_https_url_with_host_suffix(url, BILIBILI_IMAGE_HOST_SUFFIXES)
}

pub(crate) async fn cache_bilibili_cover(app: &AppHandle, url: &str) -> Result<String, String> {
    let url = if let Some(rest) = url.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        url.to_string()
    };
    if !allowed(&url) {
        return Err("不允许的 B 站封面地址".into());
    }
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    let client = super::online_lyrics::cached_client(&CLIENT, || {
        Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(guarded_redirect_policy(allowed))
            .build()
            .map_err(|err| err.to_string())
    })?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|err| err.to_string())?
        .error_for_status()
        .map_err(|err| err.to_string())?;
    let bytes = read_bytes_capped(response, 4 * 1024 * 1024).await?;
    let ext = cover_image_extension(None, &bytes).ok_or("无法识别封面图片")?;
    let art = CoverArt { data: bytes, ext };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let dir = covers_dir_path(&app)?;
        save_cover_art(&dir, &art).ok_or_else(|| "封面写入失败".to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

pub(crate) async fn backfill_remote_covers(app: &AppHandle) {
    let app_for_read = app.clone();
    let Ok(Ok(snapshot)) =
        tauri::async_runtime::spawn_blocking(move || read_library_snapshot(&app_for_read)).await
    else {
        return;
    };
    let urls: HashSet<String> = snapshot
        .tracks
        .iter()
        .filter(|track| track.cover.starts_with("http"))
        .map(|track| track.cover.clone())
        .collect();
    drop(snapshot);
    let urls: Vec<_> = urls.into_iter().collect();
    for batch in urls.chunks(32) {
        let mut covers = HashMap::new();
        for url in batch {
            match cache_bilibili_cover(app, url).await {
                Ok(cover) => {
                    covers.insert(url.clone(), cover);
                }
                Err(err) => tracing::warn!("存量封面迁移失败：{err}"),
            }
        }
        if covers.is_empty() {
            continue;
        }
        let app_for_write = app.clone();
        let result = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
            let _guard = LIBRARY_LOCK.lock();
            let mut tracks = read_cached_tracks_for_update(&app_for_write)?;
            let changed = apply_covers(&mut tracks, &covers);
            if changed {
                write_cached_tracks(&app_for_write, tracks)?;
            }
            Ok(changed)
        })
        .await;
        match result {
            Ok(Ok(true)) => {
                let _ = app.emit("seraph://library-updated", ());
            }
            Ok(Ok(false)) => {}
            Ok(Err(err)) => tracing::warn!("封面批量保存失败：{err}"),
            Err(err) => tracing::warn!("封面迁移任务异常：{err}"),
        }
    }
}

pub(super) fn apply_covers(tracks: &mut [ImportedTrack], covers: &HashMap<String, String>) -> bool {
    let mut changed = false;
    for track in tracks {
        // 仅替换仍引用旧 URL 的项，保留下载期间用户更新的封面。
        if let Some(cover) = covers.get(&track.cover) {
            track.cover.clone_from(cover);
            changed = true;
        }
    }
    changed
}

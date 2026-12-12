use super::prelude::*;

/// 审2-S5：ffmpeg 下载进行中标记。download_ffmpeg 命令可被前端重复触发，
/// 并发下载会互相覆盖/截断落盘文件，这里全局串行化为同时最多一个任务。
pub(crate) static FFMPEG_DOWNLOAD_IN_FLIGHT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 审2-S5：下载占位 guard——Drop 时复位标记，确保任何返回路径
/// （成功 / 失败 / panic 展开）都能释放，不会把标记卡死在 true。
pub(crate) struct FfmpegDownloadSlot;

impl Drop for FfmpegDownloadSlot {
    fn drop(&mut self) {
        FFMPEG_DOWNLOAD_IN_FLIGHT.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// 审2-S5：compare_exchange(false→true) 抢占下载权，已有任务在跑则直接报错。
pub(crate) fn acquire_ffmpeg_download_slot() -> Result<FfmpegDownloadSlot, String> {
    if FFMPEG_DOWNLOAD_IN_FLIGHT
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_err()
    {
        return Err("FFmpeg 正在下载中".into());
    }
    Ok(FfmpegDownloadSlot)
}

#[cfg(not(windows))]
pub(crate) async fn download_ffmpeg_inner(
    _app: &AppHandle,
) -> Result<BilibiliFfmpegStatus, String> {
    Err("自动下载暂仅支持 Windows，请手动安装 ffmpeg 并加入 PATH".into())
}

#[cfg(windows)]
pub(crate) async fn download_ffmpeg_inner(app: &AppHandle) -> Result<BilibiliFfmpegStatus, String> {
    let ffmpeg_dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录: {err}"))?
        .join("ffmpeg");
    fs::create_dir_all(&ffmpeg_dir)
        .map_err(|err| format!("无法创建 ffmpeg 目录 {}: {err}", ffmpeg_dir.display()))?;
    sweep_stale_ffmpeg_temps(&ffmpeg_dir);

    let client = ffmpeg_download_client()?;
    let archive_path = ffmpeg_dir.join("ffmpeg-download.zip");

    let mut last_error = String::from("没有可用的下载地址");
    for (index, source) in FFMPEG_DOWNLOADS.iter().enumerate() {
        emit_ffmpeg_progress(
            app,
            FfmpegDownloadProgress {
                stage: "download",
                downloaded: 0,
                total: 0,
                percent: 0.0,
                message: Some(format!(
                    "正在连接下载源 {}/{}…",
                    index + 1,
                    FFMPEG_DOWNLOADS.len()
                )),
            },
        );

        match download_to_file(&client, source.url, &archive_path, app).await {
            // S-01：解压前先校验 SHA-256——下载物与官方公布哈希不符
            // （上游被篡改 / TLS 中间人 / 传输损坏）一律拒绝执行。
            // FFDL-02：约 100 MB 的哈希与解压要跑几秒，放到阻塞线程。
            Ok(()) => match verify_and_extract_blocking(
                archive_path.clone(),
                ffmpeg_dir.clone(),
                source.sha256,
            )
            .await
            {
                Ok(()) => {
                    let _ = fs::remove_file(&archive_path);
                    // find_ffmpeg 会重新搜索工具目录并刷新解码器缓存。
                    if let Some(path) = find_ffmpeg(app) {
                        return Ok(BilibiliFfmpegStatus {
                            available: true,
                            path: Some(path.to_string_lossy().to_string()),
                        });
                    }
                    last_error = "下载完成但仍未能定位 ffmpeg 可执行文件".to_string();
                }
                Err(reason) => {
                    let _ = fs::remove_file(&archive_path);
                    last_error = reason;
                }
            },
            Err(reason) => {
                let _ = fs::remove_file(&archive_path);
                last_error = reason;
            }
        }
    }

    Err(format!(
        "ffmpeg 下载失败：{last_error}。可手动下载 ffmpeg.exe 与 ffprobe.exe 放入 {}",
        ffmpeg_dir.display()
    ))
}

pub(crate) fn emit_ffmpeg_progress(app: &AppHandle, progress: FfmpegDownloadProgress) {
    use tauri::Emitter as _;
    let _ = app.emit(FFMPEG_DOWNLOAD_EVENT, progress);
}

#[cfg(windows)]
pub(crate) fn ffmpeg_download_client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(30))
        // M-6：只设 connect_timeout 时，连接建立后服务端/网络静默停滞会让 chunk().await
        // 永不返回，download_ffmpeg 命令永久挂起且 in-flight 槽位不释放，后续重试全被拒。
        // 加两次读之间的空闲超时（与 bilibili_download_client_for_app 一致）打破挂死。
        .read_timeout(Duration::from_secs(30))
        // L-3（2026-08-16 审查）：逐跳复验重定向。下载物完整性另有 SHA-256 锚定，
        // 这里拦的是中间跳的盲 SSRF 探测面；GitHub release 资产 302 到
        // release-assets.githubusercontent.com（实测），白名单已覆盖。
        .redirect(guarded_redirect_policy(
            crate::ipc::url_guard::is_safe_ffmpeg_download_url,
        ))
        .user_agent(USER_AGENT_VALUE)
        .build()
        .map_err(|err| format!("无法创建下载客户端: {err}"))
}

/// 流式下载到文件，边写边推送进度。
/// 审2-S5：先写唯一临时名，完整落盘后 rename 到目标，失败路径清掉临时文件；
/// 防止下载中断 / 并发写残留半截 zip 被后续解压流程误用。
#[cfg(windows)]
pub(crate) async fn download_to_file(
    client: &Client,
    url: &str,
    dest: &Path,
    app: &AppHandle,
) -> Result<(), String> {
    let temp_path = unique_temp_path(dest);
    if let Err(err) = download_to_temp_file(client, url, &temp_path, app).await {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(err);
    }
    if let Err(err) = tokio::fs::rename(&temp_path, dest).await {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(format!("无法落盘下载文件 {}: {err}", dest.display()));
    }
    Ok(())
}

/// FFDL-02：校验与解压都是同步的重活（整包 SHA-256 + 解出两个约 100 MB 的可执行文件），
/// 放到阻塞线程，不占异步工作线程。
#[cfg(windows)]
pub(crate) async fn verify_and_extract_blocking(
    archive_path: PathBuf,
    dest_dir: PathBuf,
    expected_sha256: &'static str,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        verify_file_sha256(&archive_path, expected_sha256)
            .and_then(|()| extract_ffmpeg_tools(&archive_path, &dest_dir))
    })
    .await
    .map_err(|err| format!("ffmpeg 校验解压任务异常终止: {err}"))?
}

#[cfg(windows)]
pub(crate) async fn download_to_temp_file(
    client: &Client,
    url: &str,
    dest: &Path,
    app: &AppHandle,
) -> Result<(), String> {
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|err| format!("请求失败: {err}"))?
        .error_for_status()
        .map_err(|err| format!("下载源返回错误: {err}"))?;

    use tokio::io::AsyncWriteExt;

    let total = response.content_length().unwrap_or(0);
    // FFDL-02：写盘走 tokio::fs（与 import_audio.rs 的音频下载同一写法），
    // 每个数据块的落盘不再占住异步工作线程。
    let mut file = tokio::fs::File::create(dest)
        .await
        .map_err(|err| format!("无法写入临时文件: {err}"))?;
    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("下载中断: {err}"))?
    {
        downloaded += chunk.len() as u64;
        if downloaded > MAX_FFMPEG_DOWNLOAD_BYTES {
            // Tokio 文件可能还有在途的阻塞写；先 flush 再让调用方删临时文件。
            let _ = file.flush().await;
            return Err("下载内容超出体积上限，已中止".into());
        }
        if let Err(err) = file.write_all(&chunk).await {
            let _ = file.flush().await;
            return Err(format!("写入失败: {err}"));
        }

        // 每累积 ~1 MB 推送一次进度，避免事件风暴。
        if downloaded - last_emit >= 1024 * 1024 {
            last_emit = downloaded;
            let percent = if total > 0 {
                (downloaded as f64 / total as f64) * 100.0
            } else {
                -1.0
            };
            emit_ffmpeg_progress(
                app,
                FfmpegDownloadProgress {
                    stage: "download",
                    downloaded,
                    total,
                    percent,
                    message: None,
                },
            );
        }
    }

    file.flush()
        .await
        .map_err(|err| format!("刷新文件失败: {err}"))?;
    // 压缩包随后要整体校验哈希：落盘后再关闭。
    file.sync_all()
        .await
        .map_err(|err| format!("落盘下载文件失败: {err}"))?;
    Ok(())
}

/// S-01：流式计算文件 SHA-256 并与官方公布值比对（大小写不敏感）。
/// 不匹配即拒绝，调用方负责删除下载物。
#[cfg(windows)]
pub(crate) fn verify_file_sha256(path: &Path, expected_hex: &str) -> Result<(), String> {
    use sha2::{Digest, Sha256};

    let mut file = fs::File::open(path).map_err(|err| format!("无法读取下载文件校验: {err}"))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).map_err(|err| format!("计算下载文件哈希失败: {err}"))?;
    let actual = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    if actual.eq_ignore_ascii_case(expected_hex.trim()) {
        Ok(())
    } else {
        Err(format!(
            "下载文件完整性校验失败（SHA-256 不匹配，预期 {expected_hex}，实际 {actual}），已拒绝解压"
        ))
    }
}

/// S-06：单个条目解压后体积上限。ffmpeg.exe 本体 ~100 MB 量级，512 MB 已远超
/// 正常范围；恶意 zip 可构造「压缩后极小、解压后数十 GB」的条目写满磁盘。
#[cfg(windows)]
pub(crate) const MAX_FFMPEG_ENTRY_BYTES: u64 = 512 * 1024 * 1024;

/// 从 zip 包中提取 ffmpeg.exe 与 ffprobe.exe 到目标目录（忽略包内层级）。
#[cfg(windows)]
pub(crate) fn extract_ffmpeg_tools(archive_path: &Path, dest_dir: &Path) -> Result<(), String> {
    extract_ffmpeg_tools_with_limit(archive_path, dest_dir, MAX_FFMPEG_ENTRY_BYTES)
}

/// S-06：`entry_limit` 为单条目解压后字节上限。用 `Read::take` 在真实解压流上
/// 硬截断——zip 头部声明的 size 可被伪造，不作为依据。
#[cfg(windows)]
pub(crate) fn extract_ffmpeg_tools_with_limit(
    archive_path: &Path,
    dest_dir: &Path,
    entry_limit: u64,
) -> Result<(), String> {
    use std::io::Read as _;

    let file = fs::File::open(archive_path).map_err(|err| format!("无法打开压缩包: {err}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|err| format!("压缩包格式无效: {err}"))?;

    // F-08：条目数上限。官方 ffmpeg release zip 只有几十个条目；百万级条目的
    // 压缩包（zip 炸弹的另一种形态）会让下面的循环空转很久。
    // 注：zip 内容已被二进制内固化的 SHA-256 锚定，此项属纯防御性加固。
    const MAX_ARCHIVE_ENTRIES: usize = 4096;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(format!(
            "压缩包条目过多（{} > {MAX_ARCHIVE_ENTRIES}），疑似恶意压缩包，已中止",
            archive.len()
        ));
    }

    let wanted = ["ffmpeg.exe", "ffprobe.exe"];
    // FFDL-01：先解压到唯一临时名，全部写完并落盘后再改名成最终文件名。
    // find_ffmpeg 只看文件是否存在，直接写最终名的话，解压中途退出或断电会留下
    // 截断的 ffmpeg.exe 并被当成「已安装」，之后既不重新下载也无法解码。
    let mut staged: Vec<(&str, PathBuf)> = Vec::new();
    let result = (|| {
        for index in 0..archive.len() {
            // 两个目标都拿到就没必要继续遍历
            if staged.len() == wanted.len() {
                break;
            }
            let mut entry = archive
                .by_index(index)
                .map_err(|err| format!("读取压缩条目失败: {err}"))?;
            if !entry.is_file() {
                continue;
            }
            // zip 9：条目名解码可能失败（非法编码）；这种条目不可能是我们要的两个文件，跳过
            let Ok(entry_name) = entry.name().map(|name| name.to_ascii_lowercase()) else {
                continue;
            };
            let file_name = entry_name.rsplit(['/', '\\']).next().unwrap_or(&entry_name);
            let Some(target) = wanted.iter().find(|name| **name == file_name) else {
                continue;
            };
            if staged.iter().any(|(done, _)| done == target) {
                continue;
            }

            let temp_path = unique_temp_path(&dest_dir.join(target));
            let mut out_file =
                fs::File::create(&temp_path).map_err(|err| format!("无法写入 {target}: {err}"))?;
            staged.push((*target, temp_path));
            // 多读 1 字节以区分「恰好等于上限」与「超限被截断」。
            let copied = std::io::copy(&mut (&mut entry).take(entry_limit + 1), &mut out_file)
                .map_err(|err| format!("解压 {target} 失败: {err}"))?;
            if copied > entry_limit {
                return Err(format!(
                    "压缩条目 {target} 解压后超过 {entry_limit} 字节上限，疑似恶意压缩包，已中止"
                ));
            }
            out_file
                .sync_all()
                .map_err(|err| format!("落盘 {target} 失败: {err}"))?;
        }

        for name in wanted {
            if !staged.iter().any(|(done, _)| *done == name) {
                return Err(format!("压缩包内未找到 {name}"));
            }
        }
        // ffprobe 先就位、ffmpeg 最后：「ffmpeg.exe 存在」即代表两个文件都完整。
        for name in ["ffprobe.exe", "ffmpeg.exe"] {
            let (_, temp_path) = staged
                .iter()
                .find(|(done, _)| *done == name)
                .expect("checked above");
            fs::rename(temp_path, dest_dir.join(name))
                .map_err(|err| format!("无法安装 {name}: {err}"))?;
        }
        Ok(())
    })();
    if result.is_err() {
        for (_, temp_path) in &staged {
            let _ = fs::remove_file(temp_path);
        }
    }
    result
}

/// FFDL-01：清掉上次解压 / 下载中断留下的临时文件（`<名字>.<纳秒>-<序号>.tmp`）。
/// 调用方持有下载槽位，不会与正在进行的下载竞争。
#[cfg(windows)]
pub(crate) fn sweep_stale_ffmpeg_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        let stale = name.ends_with(".tmp")
            && ["ffmpeg.exe.", "ffprobe.exe.", "ffmpeg-download.zip."]
                .iter()
                .any(|prefix| name.starts_with(prefix));
        if stale && entry.file_type().is_ok_and(|kind| kind.is_file()) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn archive_hash_rejects_changed_bytes() {
        let file = std::env::temp_dir().join(format!("seraph-hash-{}.zip", std::process::id()));
        fs::write(&file, b"abc").unwrap();
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(verify_file_sha256(&file, expected).is_ok());
        fs::write(&file, b"tampered").unwrap();
        assert!(verify_file_sha256(&file, expected).is_err());
        fs::remove_file(file).unwrap();
    }
}

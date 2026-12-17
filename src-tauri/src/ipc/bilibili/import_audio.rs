use super::cancellation::ImportCancellation;
use super::prelude::*;

/// 只出一首的导入：重新缓存 / 重新加载，以及旧的单曲命令。下载、入库、按配额清理缓存。
///
/// BILI-05：输入里指定了分 P（曲目的来源链接带 `?p=N`）就取那一 P，否则取首 P——
/// `options.multi_page` 在这里不起作用。一次导入多个分 P 走 `import_bilibili_video`。
pub(crate) async fn import_bilibili_audio_inner(
    app: &AppHandle,
    client: &Client,
    input: &str,
    options: &BilibiliImportOptions,
    cancellation: &ImportCancellation,
) -> Result<ImportedTrack, String> {
    let target = cancellation.run(resolve_video_ref(input)).await?;
    // 同一来源的下载、缓存命中、入库与删除互斥，且跨音质/缓存目录/分 P 使用同一身份（BV 号）。
    // guard 只登记占用，不跨 await 持有 mutex；一直保留到入库完成。
    let operation = std::sync::Arc::new(acquire_audio_operation(&target.bvid)?);
    if let Some(track_id) = options.existing_track_id.clone() {
        let app_for_check = app.clone();
        let exists = tauri::async_runtime::spawn_blocking(move || {
            crate::ipc::library::read_cached_track(&app_for_check, &track_id)
        })
        .await
        .map_err(|err| format!("曲库检查任务异常终止: {err}"))??;
        if exists.is_none() {
            return Err("曲目已被移除，已取消重新缓存".into());
        }
    }
    let video = cancellation
        .run(fetch_video_data(client, &target.bvid))
        .await?;
    let page = select_pages(&video, target.page, MultiPageMode::First)?
        .into_iter()
        .next()
        .ok_or_else(|| "bilibili video has no playable page".to_string())?;
    let track = download_bilibili_track(
        app,
        client,
        &video,
        &page,
        options,
        cancellation,
        &operation,
    )
    .await?;
    let final_path = PathBuf::from(&track.path);
    // P1-3：合并曲库缓存是带锁的阻塞读改写，放进 spawn_blocking，
    // 避免在 async 上下文里持有 parking_lot 锁阻塞调度线程。
    let app_for_merge = app.clone();
    let existing_track_id = options.existing_track_id.clone();
    let imported = tauri::async_runtime::spawn_blocking(move || {
        // 即便上层异步请求结束，入库工作线程完成前也不能释放来源占用。
        let _operation = operation;
        if let Some(track_id) = existing_track_id {
            crate::ipc::library::replace_track_in_cache(&app_for_merge, &track_id, &track)
                .map(|track| vec![track])
        } else {
            merge_tracks_into_cache(&app_for_merge, &[track])
        }
    })
    .await
    .map_err(|err| format!("曲库合并任务异常终止: {err}"))??;
    // 必须在入库提交并释放来源占用后清理；否则会与自己的下载租约冲突。
    let app_for_cache = app.clone();
    let preserve = vec![final_path];
    match tauri::async_runtime::spawn_blocking(move || {
        enforce_cache_limit_preserving_many(&app_for_cache, &preserve)
    })
    .await
    {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => tracing::warn!("bilibili 导入后缓存清理跳过: {err}"),
        Err(err) => tracing::warn!("bilibili 导入后缓存清理任务异常终止: {err}"),
    }
    imported
        .into_iter()
        .next()
        .ok_or_else(|| "failed to import bilibili audio".to_string())
}

/// 下载视频的一个分 P 并生成曲目记录，**不入库**（BILI-01）。调用方已持有该来源的占用，
/// 并负责在入库完成之前一直持有它：单曲导入下载完立即入库，批量导入攒一批再写
/// （见 `batch.rs`）。返回的 `track.path` 是最终落盘路径（含 remux fallback）。
pub(crate) async fn download_bilibili_track(
    app: &AppHandle,
    client: &Client,
    video: &VideoData,
    page: &SelectedPage,
    options: &BilibiliImportOptions,
    cancellation: &ImportCancellation,
    operation: &std::sync::Arc<crate::ipc::cache::operations::AudioOperationSlot<'static>>,
) -> Result<ImportedTrack, String> {
    // 先确定 ffmpeg 是否可用：EAC3 / 杜比全景声流只能靠 ffmpeg 解码，
    // 缺少 ffmpeg 时必须在选流阶段就避开它们，否则会导入一个永远无法播放的文件。
    let ffmpeg_path = options
        .remux_with_ffmpeg
        .unwrap_or(true)
        .then(|| find_ffmpeg(app))
        .flatten();
    // BILI-05：按这一 P 自己的 cid 取流（此前一律用视频信息里的首个 cid）。
    let stream = cancellation
        .run(fetch_audio_stream(
            client,
            &video.bvid,
            page.cid,
            options,
            ffmpeg_path.is_some(),
        ))
        .await?;
    let cache_path = audio_cache_path(app, &video.bvid, page.cid, stream.output_extension())?;

    // P1-1：下载走专用 client（无总超时，仅连接/读空闲超时），
    // 避免大文件在 30 秒总超时下必然失败。
    let download_client = bilibili_download_client()?;
    // P2-4：EAC3 等必须 remux 的流，remux 失败时不允许 fallback 落盘。
    let must_remux = matches!(stream.kind, AudioKind::Dolby | AudioKind::DolbyAtmos);
    let final_path = ensure_audio_file(
        &download_client,
        &stream.audio_urls(),
        &cache_path,
        ffmpeg_path.as_deref(),
        must_remux,
        cancellation,
        operation,
    )
    .await?;
    cancellation.check()?;
    // BILI-02：落盘后读一次真实的采样率与声道数（此前写死 Unknown / Stereo，
    // 杜比 5.1 也显示成 Stereo）。探测要打开并解析文件，放到阻塞线程；失败不影响导入。
    let probe_path = final_path.clone();
    let (probed, replay_gain) = tauri::async_runtime::spawn_blocking(move || {
        (
            seraph_decoder::probe_stream_info(&probe_path).ok(),
            crate::ipc::library::read_replay_gain(&probe_path),
        )
    })
    .await
    .unwrap_or_default();
    let mut track = track_from_resolved_audio(
        &ResolvedAudio {
            video,
            page,
            stream,
        },
        &final_path,
        ffmpeg_path.is_some(),
        probed.as_ref(),
    )?;
    track.replay_gain = replay_gain;
    if !track.cover.is_empty() {
        track.cover = match crate::ipc::library::cache_bilibili_cover(app, &track.cover).await {
            Ok(cover) => cover,
            Err(err) => {
                tracing::warn!("B 站封面缓存失败：{err}");
                String::new()
            }
        };
    }
    Ok(track)
}

/// P0-1：仅允许 B 站官方域名，防止把请求（尤其是登录 Cookie）发往任意用户输入的 URL。
pub(crate) fn is_bilibili_host(url: &reqwest::Url) -> bool {
    url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("b23.tv")
            || host.eq_ignore_ascii_case("acg.tv")
            || host.eq_ignore_ascii_case("bilibili.com")
            || host
                .to_ascii_lowercase()
                .strip_suffix(".bilibili.com")
                .is_some_and(|prefix| !prefix.is_empty())
    })
}

pub(crate) use crate::ipc::url_guard::is_safe_bilibili_download_url;

/// 一条输入指向的视频：BV 号，以及输入里指定的分 P（没有指定为 None）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VideoRef {
    pub(crate) bvid: String,
    pub(crate) page: Option<u32>,
}

pub(crate) async fn resolve_video_ref(input: &str) -> Result<VideoRef, String> {
    if let Some(bvid) = extract_bvid(input) {
        return Ok(VideoRef {
            bvid,
            page: extract_page_number(input),
        });
    }

    let trimmed = input.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("没有找到有效的 B 站 BV 号或视频链接".into());
    }

    let url = reqwest::Url::parse(trimmed).map_err(|_| "无效的 B 站链接".to_string())?;
    if !is_bilibili_host(&url) {
        return Err("仅支持 B 站链接（b23.tv / acg.tv / bilibili.com）".into());
    }

    // P0-1：解析短链/网页一律使用无 Cookie 的裸 client，
    // 避免 SESSDATA 等登录凭据随 default_headers 发往非预期主机。
    let bare_client = bilibili_bare_client()?;
    let response = bare_client
        .get(url)
        .send()
        .await
        .map_err(|err| format!("无法打开 B 站链接: {err}"))?
        .error_for_status()
        .map_err(|err| format!("B 站链接不可访问: {err}"))?;

    let final_url = response.url().clone();
    // S-15：跟随重定向后复验最终主机——初始校验只覆盖用户输入的 URL，
    // 短链可重定向到任意主机（含 localhost 内网服务），不复验就成了盲 SSRF 探针。
    if !is_bilibili_host(&final_url) {
        return Err("B 站短链重定向到了非 B 站域名，已拒绝解析".into());
    }
    // BILI-05：短链自己带的分 P 优先，其次是它跳转到的地址里的。
    let page = extract_page_number(trimmed).or_else(|| extract_page_number(final_url.as_str()));
    if let Some(bvid) = extract_bvid(final_url.as_str()) {
        return Ok(VideoRef { bvid, page });
    }

    // 限制 HTML 抓取大小：避免恶意服务器/重定向到大文件导致内存爆炸。
    let body = read_bytes_capped(response, MAX_HTML_BYTES)
        .await
        .map_err(|err| format!("无法读取 B 站页面内容: {err}"))?;
    let body_str = String::from_utf8_lossy(&body);
    extract_bvid(&body_str)
        .map(|bvid| VideoRef { bvid, page })
        .ok_or_else(|| "链接中没有找到可解析的 BV 号".into())
}

pub(crate) async fn fetch_video_data(client: &Client, bvid: &str) -> Result<VideoData, String> {
    let response = client
        .get(VIEW_API)
        .query(&[("bvid", bvid)])
        .send()
        .await
        .map_err(|err| format!("failed to fetch bilibili video info: {err}"))?
        .error_for_status()
        .map_err(|err| format!("bilibili video info request failed: {err}"))?;

    let api =
        parse_json_response::<ApiResponse<VideoData>>(response, "bilibili video info").await?;
    api.into_data("bilibili video info")
}

pub(crate) async fn fetch_audio_stream(
    client: &Client,
    bvid: &str,
    cid: i64,
    options: &BilibiliImportOptions,
    ffmpeg_available: bool,
) -> Result<AudioStream, String> {
    let response = client
        .get(PLAY_URL_API)
        .query(&[
            ("fnval", PLAY_URL_FNVAL),
            ("fnver", "0"),
            ("fourk", "1"),
            ("high_quality", "1"),
            ("platform", "pc"),
            ("bvid", bvid),
            ("cid", &cid.to_string()),
        ])
        .send()
        .await
        .map_err(|err| format!("failed to fetch bilibili play url: {err}"))?
        .error_for_status()
        .map_err(|err| format!("bilibili play url request failed: {err}"))?;

    let api =
        parse_json_response::<ApiResponse<PlayUrlData>>(response, "bilibili play url").await?;
    let play_url = api.into_data("bilibili play url")?;
    let dash = play_url
        .dash
        .ok_or_else(|| "bilibili response has no dash audio streams".to_string())?;

    select_audio_stream(
        dash,
        options.prefer_flac.unwrap_or(true),
        options.prefer_dolby_atmos.unwrap_or(true),
        ffmpeg_available,
    )
}

pub(crate) fn select_audio_stream(
    dash: DashData,
    prefer_flac: bool,
    prefer_dolby_atmos: bool,
    ffmpeg_available: bool,
) -> Result<AudioStream, String> {
    let mut streams = Vec::new();

    // 杜比 / 全景声（EAC3）流 Symphonia 无法原生解码，必须依赖 ffmpeg fallback。
    // 没有 ffmpeg 时即便用户勾选了 prefer_dolby_atmos 也跳过，避免下载一个永远播不了的文件。
    if prefer_dolby_atmos && ffmpeg_available {
        if let Some(dolby) = dash.dolby {
            let container_kind = dolby.kind;
            if let Some(audio) = dolby.audio {
                streams.extend(audio.into_iter().filter_map(|value| {
                    let kind = dolby_audio_kind(&value, container_kind);
                    audio_stream_from_value(value, kind)
                }));
            }
        }
    }

    if prefer_flac {
        if let Some(audio) = dash.flac.and_then(|flac| flac.audio) {
            if let Some(stream) = audio_stream_from_value(audio, AudioKind::Flac) {
                streams.push(stream);
            }
        }
    }

    if let Some(audio) = dash.audio {
        streams.extend(
            audio
                .into_iter()
                .filter_map(|value| audio_stream_from_value(value, AudioKind::Normal)),
        );
    }

    streams
        .into_iter()
        .max_by_key(|stream| (stream.kind_rank(), stream.bandwidth.unwrap_or_default()))
        .ok_or_else(|| {
            if ffmpeg_available {
                "bilibili response has no usable audio stream".to_string()
            } else {
                "未找到可直接播放的音频流（仅有杜比/全景声 EAC3 流，需要安装 ffmpeg 才能解码）"
                    .to_string()
            }
        })
}

pub(crate) fn dolby_audio_kind(value: &Value, container_kind: Option<u32>) -> AudioKind {
    if is_dolby_atmos_stream(value, container_kind) {
        AudioKind::DolbyAtmos
    } else {
        AudioKind::Dolby
    }
}

pub(crate) fn is_dolby_atmos_stream(value: &Value, container_kind: Option<u32>) -> bool {
    // L-12：dash.dolby.type 语义为 1=普通杜比（EAC3 5.1）、2=杜比全景声。
    // 旧判定 `kind > 0` 把普通 EAC3 也当 Atmos，「优先杜比全景声」用户会
    // 拿到有损 EAC3 压过无损 FLAC 的排序。
    if container_kind.is_some_and(|kind| kind >= 2) {
        return true;
    }

    let quality = value
        .get("id")
        .or_else(|| value.get("quality"))
        .or_else(|| value.get("audio_quality"))
        .and_then(Value::as_u64)
        .unwrap_or_default();
    if matches!(quality, 30250 | 30255) {
        return true;
    }

    let mut haystack = String::new();
    for key in [
        "codecs",
        "desc",
        "description",
        "display_desc",
        "displayDesc",
        "quality_desc",
        "qualityDesc",
    ] {
        if let Some(text) = value.get(key).and_then(Value::as_str) {
            haystack.push_str(text);
            haystack.push(' ');
        }
    }
    let haystack = haystack.to_ascii_lowercase();
    haystack.contains("atmos")
        || haystack.contains("dolby")
        || haystack.contains("eac3")
        || haystack.contains("ec-3")
        || haystack.contains("ac-4")
        || haystack.contains("杜比")
        || haystack.contains("全景声")
}

pub(crate) fn audio_stream_from_value(value: Value, kind: AudioKind) -> Option<AudioStream> {
    let base_url = value
        .get("baseUrl")
        .or_else(|| value.get("base_url"))
        .and_then(Value::as_str)?
        .trim()
        .to_string();
    if base_url.is_empty() {
        return None;
    }

    let mut backup_urls = Vec::new();
    for key in ["backupUrl", "backup_url"] {
        if let Some(urls) = value.get(key).and_then(Value::as_array) {
            for url in urls.iter().filter_map(Value::as_str) {
                let url = url.trim();
                if !url.is_empty() && !backup_urls.iter().any(|item| item == url) {
                    backup_urls.push(url.to_string());
                }
            }
        }
    }

    let bandwidth = value
        .get("bandwidth")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok());
    let codecs = value
        .get("codecs")
        .and_then(Value::as_str)
        .map(str::to_string);

    Some(AudioStream {
        base_url,
        backup_urls,
        bandwidth,
        codecs,
        kind,
    })
}

pub(crate) async fn fetch_favorite_bvids(
    client: &Client,
    media_id: &str,
    max_items: usize,
) -> Result<Vec<FavMedia>, String> {
    let mut all = Vec::new();
    let mut page = 1usize;

    while all.len() < max_items {
        let response = client
            .get(FAV_RESOURCE_LIST_API)
            .query(&[
                ("media_id", media_id),
                ("pn", &page.to_string()),
                ("ps", &FAV_PAGE_SIZE.to_string()),
                ("platform", "web"),
            ])
            .send()
            .await
            .map_err(|err| format!("failed to fetch bilibili favorite list: {err}"))?
            .error_for_status()
            .map_err(|err| format!("bilibili favorite list request failed: {err}"))?;
        let api =
            parse_json_response::<ApiResponse<FavListData>>(response, "bilibili favorite list")
                .await?;
        let data = api.into_data("bilibili favorite list")?;
        let medias = data.medias.unwrap_or_default();
        let count_before = all.len();
        for media in medias {
            if media
                .bvid
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty())
            {
                all.push(media);
                if all.len() >= max_items {
                    break;
                }
            }
        }

        if !data.has_more || all.len() == count_before {
            break;
        }
        page += 1;
    }

    Ok(all)
}

pub(crate) async fn parse_json_response<T: DeserializeOwned>(
    response: reqwest::Response,
    label: &str,
) -> Result<T, String> {
    // S-03：外部 JSON 一律 capped 读取，防上游异常/被攻破时的无界响应撑爆内存。
    let bytes = read_bytes_capped(response, MAX_EXTERNAL_JSON_BYTES)
        .await
        .map_err(|err| format!("failed to read {label} response body: {err}"))?;
    serde_json::from_slice(&bytes).map_err(|err| {
        let preview = String::from_utf8_lossy(&bytes);
        let preview = preview.chars().take(240).collect::<String>();
        format!("failed to parse {label} json: {err}; body preview: {preview}")
    })
}

pub(crate) fn acquire_audio_operation(
    source: &str,
) -> Result<crate::ipc::cache::operations::AudioOperationSlot<'static>, String> {
    crate::ipc::cache::operations::OPERATIONS.acquire_source(source)
}

pub(crate) async fn ensure_audio_file(
    client: &Client,
    audio_urls: &[String],
    path: &Path,
    ffmpeg_path: Option<&Path>,
    must_remux: bool,
    cancellation: &ImportCancellation,
    operation: &std::sync::Arc<crate::ipc::cache::operations::AudioOperationSlot<'static>>,
) -> Result<PathBuf, String> {
    cancellation.check()?;
    // BILI-04：缓存命中检查、残留清理、建目录都是同步文件操作，合成一步放到阻塞线程，
    // 缓存目录在慢盘上时不占住异步工作线程。来源占用随任务一起持有。
    let prepare_target = path.to_path_buf();
    let prepare_operation = std::sync::Arc::clone(operation);
    let cached = tauri::async_runtime::spawn_blocking(move || {
        let _operation = prepare_operation;
        prepare_audio_cache_slot(&prepare_target)
    })
    .await
    .map_err(|err| format!("缓存检查任务异常终止: {err}"))??;
    if let Some(cached) = cached {
        return Ok(cached);
    }

    let mut last_error = None;
    for audio_url in audio_urls {
        cancellation.check()?;
        let temp_path = temp_download_path(path);
        match download_audio_to_file(client, audio_url, &temp_path, cancellation).await {
            Ok(()) => {
                // M-16：finalize 含同步 ffmpeg remux（大 FLAC 1-3 秒），
                // 不能阻塞 tokio worker，挪进 spawn_blocking。
                let temp = temp_path.clone();
                let target = path.to_path_buf();
                let ffmpeg = ffmpeg_path.map(Path::to_path_buf);
                let cancel = cancellation.clone();
                let operation = std::sync::Arc::clone(operation);
                let outcome = tauri::async_runtime::spawn_blocking(move || {
                    // 丢弃异步调用不等于阻塞任务已结束，写盘线程退出前必须保留来源占用。
                    let _operation = operation;
                    let final_path = finalize_audio_file(
                        &temp,
                        &target,
                        ffmpeg.as_deref(),
                        must_remux,
                        &cancel,
                    )?;
                    // BILI-04：完成标记与落盘在同一个阻塞任务里写。
                    write_ok_sentinel(&final_path);
                    Ok(final_path)
                })
                .await
                .unwrap_or_else(|err| Err(format!("finalize task panicked: {err}")));
                match outcome {
                    Ok(final_path) => return Ok(final_path),
                    Err(err) => {
                        let _ = tokio::fs::remove_file(&temp_path).await;
                        cancellation.check()?;
                        last_error = Some(err);
                    }
                }
            }
            Err(err) => {
                let _ = tokio::fs::remove_file(&temp_path).await;
                cancellation.check()?;
                last_error = Some(err);
            }
        }
    }

    Err(last_error.unwrap_or_else(|| "bilibili response has no audio download url".into()))
}

/// 下载前的同步准备：命中有效缓存则返回其路径；否则清掉上次留下的不完整文件与
/// 旧完成标记，并确保缓存目录存在。全是文件操作，调用方放在阻塞线程里执行。
pub(crate) fn prepare_audio_cache_slot(path: &Path) -> Result<Option<PathBuf>, String> {
    // 同时存在 path 和 path.ok sentinel 才认为缓存有效；
    // 否则是上一次 remux/写入半途崩溃留下的不完整文件，需要重下。
    if cached_audio_file_is_valid(path) {
        return Ok(Some(path.to_path_buf()));
    }

    // 审2-S8：上次 remux 失败 fallback 落的 fMP4 也参与缓存命中检查，
    // 否则同 BV 重复导入时只查原扩展名路径，会绕过 fallback 缓存重新下载。
    let fallback_path = remux_fallback_cache_path(path);
    if fallback_path != path && cached_audio_file_is_valid(&fallback_path) {
        return Ok(Some(fallback_path));
    }

    // 清理可能残留的不完整文件 + 旧 sentinel
    let _ = fs::remove_file(ok_sentinel_path(path));
    if path.is_file() {
        let _ = fs::remove_file(path);
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create bilibili cache dir: {err}"))?;
    }
    Ok(None)
}

/// 写一个零字节 sentinel 标记缓存完整可用；下次只要看到音频存在但 sentinel 不存在，
/// 就视为坏缓存重下。写失败时文件本身可用，但下次导入会因缺少标记重新下载，
/// 留一条日志方便定位「为什么每次都重下」。
pub(crate) fn write_ok_sentinel(final_path: &Path) {
    if let Err(err) = fs::write(ok_sentinel_path(final_path), b"") {
        tracing::warn!(
            "failed to write cache completion marker for {}: {err}",
            final_path.display()
        );
    }
}

/// remux 失败时的 fMP4 fallback 缓存路径：在完整文件名后追加 `.m4a`
/// （`BV-cid.flac` → `BV-cid.flac.m4a`）。不能用 with_extension——那会得到
/// `BV-cid.m4a`，与普通 AAC 流的正主缓存路径冲突（M-14）：先导 AAC 再开
/// 大会员导 FLAC 时，旧 AAC 文件被当 FLAC fallback 命中，曲目以 FLAC 元数据
/// 标注有损数据且除非清缓存永不自愈；反向场景同理。
pub(crate) fn remux_fallback_cache_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("bilibili-audio");
    path.with_file_name(format!("{file_name}.m4a"))
}

pub(crate) fn ok_sentinel_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("bilibili-audio");
    path.with_file_name(format!(".{file_name}.ok"))
}

/// 审2-S8：缓存有效性判定收敛到一处——文件存在且非空、且对应 ok sentinel
/// 存在，供原扩展名路径与 remux fallback `.m4a` 路径共用。
pub(crate) fn cached_audio_file_is_valid(path: &Path) -> bool {
    path.is_file()
        && ok_sentinel_path(path).is_file()
        && fs::metadata(path)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
}

/// 增量读取响应体，超出上限即截断并报错；
/// 避免恶意服务器或异常重定向把进程内存撑爆。
/// S-03：实现挪到 `crate::ipc::http_util`（library/update 模块共用），此处经 prelude 复用。
/// S-02：头像 URL 白名单——头像必须是 B 站官方图床/主站域名的 https 地址。
/// `face` 字段来自外部 API 响应，未校验就用携带 Cookie 的 client 请求，
/// 一旦上游被攻破返回恶意 URL，登录 Cookie 会被发往任意主机。
pub(crate) fn is_safe_avatar_url(raw: &str) -> bool {
    // N-03：host 白名单收敛到 `ipc::url_guard` 单一事实来源，
    // 避免新增图片源时各写一份判断再漏一处（N-02 就是这么漏的）。
    crate::ipc::url_guard::is_https_url_with_host_suffix(
        raw,
        crate::ipc::url_guard::BILIBILI_IMAGE_HOST_SUFFIXES,
    )
}

/// P2-8：头像 data URL 按源 URL 内存缓存，避免前端周期性查询登录状态时
/// 每次都重新下载头像并 base64 编码。
pub(crate) static AVATAR_DATA_URL_CACHE: parking_lot::Mutex<BTreeMap<String, String>> =
    parking_lot::Mutex::new(BTreeMap::new());
pub(crate) const MAX_AVATAR_CACHE_ENTRIES: usize = 8;

pub(crate) async fn resolve_avatar_data_url(
    client: &Client,
    url: &str,
) -> Result<Option<String>, String> {
    let url = normalize_url(url);
    if url.trim().is_empty() || url.starts_with("data:") {
        return Ok((!url.trim().is_empty()).then_some(url));
    }

    if let Some(cached) = AVATAR_DATA_URL_CACHE.lock().get(&url).cloned() {
        return Ok(Some(cached));
    }

    // S-02：非官方图床域名不发起请求（调用方即便传入带 Cookie 的 client 也不外泄）。
    if !is_safe_avatar_url(&url) {
        return Ok(None);
    }

    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("failed to download bilibili avatar: {err}"))?
        .error_for_status()
        .map_err(|err| format!("bilibili avatar download failed: {err}"))?;
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(avatar_mime_type)
        .unwrap_or("image/jpeg")
        .to_string();
    // L-12：增量读取并在超限时立即中止，避免重定向到大文件时白白吃内存。
    let bytes = match read_bytes_capped(response, MAX_AVATAR_BYTES as u64).await {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    if bytes.is_empty() {
        return Ok(None);
    }

    let data_url = format!("data:{};base64,{}", content_type, BASE64.encode(bytes));
    {
        let mut cache = AVATAR_DATA_URL_CACHE.lock();
        if cache.len() >= MAX_AVATAR_CACHE_ENTRIES {
            cache.clear();
        }
        cache.insert(url, data_url.clone());
    }
    Ok(Some(data_url))
}

pub(crate) fn avatar_mime_type(value: &str) -> Option<&'static str> {
    let value = value.split(';').next()?.trim().to_ascii_lowercase();
    match value.as_str() {
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        _ => None,
    }
}

pub(crate) fn finalize_audio_file(
    temp_path: &Path,
    path: &Path,
    ffmpeg_path: Option<&Path>,
    must_remux: bool,
    cancellation: &ImportCancellation,
) -> Result<PathBuf, String> {
    cancellation.check()?;
    // temp_path 已由 download_audio_to_file 流式写好；这里只做 remux 或就地改名。
    if let Some(ffmpeg_path) = ffmpeg_path {
        match remux_audio(ffmpeg_path, temp_path, path, cancellation) {
            Ok(()) => {
                let _ = fs::remove_file(temp_path);
                return Ok(path.to_path_buf());
            }
            Err(err) => {
                let _ = fs::remove_file(path);
                cancellation.check()?;
                // 超时、启动失败或无法确认退出时不把任务包装成成功的格式回退。
                if matches!(err, RemuxError::Process(_)) {
                    return Err(err.to_string());
                }
                // P2-4：EAC3 等必须 remux 的流不允许把原始 fMP4 字节冠以
                // .eac3 落盘——Symphonia 无法解码，会永久缓存一个不可播文件。
                if must_remux {
                    return Err(format!("音频流必须经 ffmpeg 重封装，但重封装失败: {err}"));
                }
            }
        }
    }

    // P2-4：remux 失败（或无 ffmpeg）时按实际容器（fMP4）落 .m4a 扩展名，
    // 而不是沿用 .flac 等可能与内容不符的扩展名。fallback 路径带原文件名
    // 后缀（M-14），不与普通 AAC 流正主缓存路径冲突。
    let fallback_path = if ffmpeg_path.is_some() {
        remux_fallback_cache_path(path)
    } else {
        path.to_path_buf()
    };
    fs::rename(temp_path, &fallback_path)
        .map_err(|err| format!("failed to finalize bilibili audio file: {err}"))?;
    Ok(fallback_path)
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum RemuxError {
    #[error("ffmpeg 进程未安全完成：{0}")]
    Process(String),
    #[error("{0}")]
    Format(String),
}

pub(crate) fn remux_audio(
    ffmpeg_path: &Path,
    input: &Path,
    output: &Path,
    cancellation: &ImportCancellation,
) -> Result<(), RemuxError> {
    cancellation.check().map_err(RemuxError::Process)?;
    let mut command = Command::new(ffmpeg_path);
    hide_console_window(&mut command);
    command
        .arg("-y")
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(input)
        .arg("-vn")
        .arg("-c:a")
        .arg("copy")
        .arg(output);
    // 重封装不重新编码，但慢盘也不能无限占住导入槽位；运行最长五分钟，
    // stderr 排空与终止回收各有独立上限，取消仍每 25 ms 检查一次。
    let result =
        crate::ipc::process_util::run_bounded(&mut command, Duration::from_secs(5 * 60), || {
            cancellation.is_cancelled()
        })
        .map_err(|err| RemuxError::Process(err.to_string()))?;
    if !result.status.success() {
        let stderr = String::from_utf8_lossy(&result.stderr);
        return Err(RemuxError::Format(format!("ffmpeg remux failed: {stderr}")));
    }

    if !output.is_file()
        || fs::metadata(output)
            .map(|meta| meta.len() == 0)
            .unwrap_or(true)
    {
        return Err(RemuxError::Format(
            "ffmpeg did not create a usable output file".into(),
        ));
    }

    Ok(())
}

pub(crate) fn track_from_resolved_audio(
    resolved: &ResolvedAudio<'_>,
    path: &Path,
    remuxed: bool,
    probed: Option<&seraph_decoder::StreamInfo>,
) -> Result<ImportedTrack, String> {
    let (video, page) = (resolved.video, resolved.page);
    let metadata =
        fs::metadata(path).map_err(|err| format!("failed to read cached audio metadata: {err}"))?;
    // 只用来挑配色；与本地曲目一样用算法固定的哈希，重新缓存后配色不变（LIB-01）
    let hash = seraph_core::stable_hash::hash_str(&format!("{}:{}", video.bvid, page.cid));
    let bitrate = resolved.stream.bandwidth.map(|value| value / 1000);
    let (glow1, glow2) = color_pair(hash);
    let format = resolved.stream.format_label().to_string();

    Ok(ImportedTrack {
        added_at: None,
        content_fingerprint: None,
        audio_spec: Some(crate::ipc::library::AudioSpec {
            bit_depth: probed
                .map(|info| info.bit_depth.0)
                .filter(|&value| value > 0),
            sample_rate: probed
                .map(|info| info.sample_rate.0)
                .filter(|&value| value > 0),
            bitrate_bps: resolved.stream.bandwidth,
            channels: probed
                .map(|info| info.channels.0)
                .filter(|&value| value > 0),
            size_bytes: metadata.len(),
        }),
        id: format!("bilibili-{}-{}", video.bvid.to_ascii_lowercase(), page.cid),
        // BILI-05：标题、专辑、音轨号、来源身份都按分 P 给（规则见 `pages.rs`）。
        title: page_title(video, page),
        artist: video.owner.name.clone(),
        album: page_album(video, page),
        album_year: None,
        track_number: (page.naming == PageNaming::Part).then_some(page.number),
        disc_number: None,
        album_artist: None,
        replay_gain: None,
        cover: video.pic.clone().unwrap_or_default(),
        format: format.clone(),
        bitdepth: format_bilibili_quality(&format, bitrate, &resolved.stream.kind, remuxed),
        sample_rate: crate::ipc::library::format_sample_rate(
            &format,
            probed.map(|info| info.sample_rate.0),
        ),
        bitrate: format_bitrate(bitrate),
        // 探测不到时沿用旧默认值 Stereo（B 站普通流都是双声道）
        channels: match probed.map(|info| info.channels.0) {
            Some(count) if count > 0 => {
                crate::ipc::library::format_channels(Some(count.min(u16::from(u8::MAX)) as u8))
            }
            _ => "Stereo".into(),
        },
        size: format_file_size(metadata.len()),
        path: path.to_string_lossy().to_string(),
        source_url: Some(page_source_url(&video.bvid, page)),
        source_id: Some(page_source_id(&video.bvid, page)),
        cache_missing: false,
        duration: page_duration(video, page),
        glow_color: glow1.clone(),
        glow1,
        glow2,
        lyrics: crate::ipc::library::LyricDocument::EMPTY,
    })
}

pub(crate) fn audio_cache_path(
    app: &AppHandle,
    bvid: &str,
    cid: i64,
    extension: &str,
) -> Result<PathBuf, String> {
    Ok(cache_dir(app)?.join(format!(
        "{}-{cid}.{}",
        sanitize_file_component(bvid),
        extension.trim_start_matches('.')
    )))
}

/// P2-1：临时文件名带进程内计数器 + 时间纳秒的唯一后缀，
/// 保证并发下载即便命中同一目标也不会互相截断/交错写。
pub(crate) fn temp_download_path(path: &Path) -> PathBuf {
    static TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("bilibili-audio");
    let counter = TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or_default();
    path.with_file_name(format!("{file_name}.{nanos}-{counter}.download"))
}

#[cfg(test)]
mod regression_tests {
    use super::*;
    #[test]
    fn flac_is_selected_with_all_preferences_enabled() {
        let dash = serde_json::from_value(serde_json::json!({
            "flac": { "audio": { "baseUrl": "https://example.org/audio.flac", "codecs": "fLaC", "bandwidth": 800000 } },
            "dolby": { "type": 2, "audio": [{ "baseUrl": "https://example.org/atmos.eac3", "codecs": "ec-3", "bandwidth": 1000000 }] }
        })).unwrap();
        assert!(matches!(
            select_audio_stream(dash, true, true, true).unwrap().kind,
            AudioKind::Flac
        ));
    }
}

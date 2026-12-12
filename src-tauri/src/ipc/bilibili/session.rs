use super::prelude::*;

/// SESS-01：读会话是同步 IO（读文件 + Windows 凭据管理器，旧文件迁移分支还会启动
/// `icacls`，最长等 10 秒），放到阻塞线程，不占异步工作线程；client 按 Cookie 内容
/// 缓存——扫码期间反复轮询的 `bilibili_poll_login` 不再每次重新握手。
pub(crate) async fn bilibili_client_for_app(app: &AppHandle) -> Result<Client, String> {
    let app = app.clone();
    let cookie = tauri::async_runtime::spawn_blocking(move || {
        load_session(&app).map(|session| session.and_then(|session| session.cookie_header()))
    })
    .await
    .map_err(|err| format!("读取 B 站登录会话任务异常: {err}"))??;
    bilibili_client_cached(cookie.as_deref())
}

/// 带登录态的 client（Cookie 为空即未登录）。同一份 Cookie 复用同一个 client。
pub(crate) fn bilibili_client_cached(cookie: Option<&str>) -> Result<Client, String> {
    SESSION_CLIENT.get_or_build(cookie, bilibili_client_with_cookie)
}

/// 退出登录时调用：带旧 Cookie 的 client 不留在缓存里。
pub(crate) fn clear_bilibili_client_cache() {
    SESSION_CLIENT.clear();
}

/// 不带 Cookie 的 API / 短链 client（S-02 / P0-1 的「裸 client」）。配置固定，进程内复用。
/// 与带登录态的缓存分开存放：两者交替使用时互不挤占，也绝不会把登录态 client 当裸的用。
pub(crate) fn bilibili_bare_client() -> Result<Client, String> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    cached_client(&CLIENT, || bilibili_client_with_cookie(None))
}

static SESSION_CLIENT: CookieClientCache = CookieClientCache::new();

/// 缓存键：Cookie 头（去首尾空白）的 SHA-256。用摘要而不是原文作键，
/// 静态量里不再多留一份 Cookie 明文。
pub(crate) fn cookie_cache_key(cookie: Option<&str>) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(cookie.map(str::trim).unwrap_or_default().as_bytes()).into()
}

/// 单槽缓存：只保留最近一份 Cookie 对应的 client。登录态同一时刻只有一份，
/// Cookie 变化（登录、过期、退出）后旧 client 立刻被替换，不会累积。
pub(crate) struct CookieClientCache(parking_lot::Mutex<Option<([u8; 32], Client)>>);

impl CookieClientCache {
    pub(crate) const fn new() -> Self {
        Self(parking_lot::Mutex::new(None))
    }

    /// 构建失败不写入缓存，下次调用重试。构建只做内存里的 TLS 配置初始化，
    /// 不涉及网络与 await，持锁完成即可（并发调用也只建一次）。
    pub(crate) fn get_or_build(
        &self,
        cookie: Option<&str>,
        build: impl FnOnce(Option<&str>) -> Result<Client, String>,
    ) -> Result<Client, String> {
        let key = cookie_cache_key(cookie);
        let mut slot = self.0.lock();
        if let Some((cached_key, client)) = slot.as_ref() {
            if *cached_key == key {
                return Ok(client.clone());
            }
        }
        let client = build(cookie)?;
        *slot = Some((key, client.clone()));
        Ok(client)
    }

    pub(crate) fn clear(&self) {
        *self.0.lock() = None;
    }
}

pub(crate) fn bilibili_client_with_cookie(cookie: Option<&str>) -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(30))
        .no_gzip()
        .no_brotli()
        .no_zstd()
        .no_deflate()
        // L-3（2026-08-16 审查）：API/短链 client 也逐跳复验重定向。b23.tv 短链的
        // 合法跳转目标只有 B 站主站；带 Cookie 变体（bilibili_client_for_app）走
        // 同一构造，凭据只发往 B 站域的基线对重定向同样成立。resolve_bvid 的
        // S-15 最终复验保留为纵深，但中间跳从此不再出站到白名单外。
        .redirect(guarded_redirect_policy(
            crate::ipc::url_guard::is_safe_bilibili_site_url,
        ))
        .default_headers(bilibili_headers(cookie)?)
        .build()
        .map_err(|err| format!("failed to create http client: {err}"))
}

/// P1-1：音频下载专用 client。不设总超时（`Client::timeout` 是连接到 body
/// 读完的整体上限，大文件必然超时），只用连接超时 + 两次读之间的空闲超时。
///
/// F-01：**逐跳**复验重定向目标。首个 URL 过了 `is_safe_bilibili_download_url`
/// 不代表后续跳也安全——CDN 返回的 302 可指向任意主机，不拦的话既是盲 SSRF 探针，
/// 下载物还会被写进缓存直接交给解码器。
/// CDN 是第三方分发域，下载客户端不读取会话、不携带 Cookie；登录态只用于 API
/// 获取可访问的音频地址。若某 CDN 要求额外认证，应报错而不是回退外发凭据。
/// SESS-01：配置固定，进程内复用——批量导入几百首时连接池与 TLS 会话可以跨曲目复用。
pub(crate) fn bilibili_download_client() -> Result<Client, String> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    cached_client(&CLIENT, build_bilibili_download_client)
}

fn build_bilibili_download_client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .redirect(guarded_redirect_policy(is_safe_bilibili_download_url))
        .no_gzip()
        .no_brotli()
        .no_zstd()
        .no_deflate()
        .default_headers(bilibili_headers(None)?)
        .build()
        .map_err(|err| format!("failed to create download http client: {err}"))
}

/// F-07：头像下载专用 client。裸 client（无 Cookie），同样逐跳复验重定向目标。
/// SESS-01：配置固定，进程内复用。
pub(crate) fn bilibili_avatar_client() -> Result<Client, String> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    cached_client(&CLIENT, build_bilibili_avatar_client)
}

fn build_bilibili_avatar_client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(guarded_redirect_policy(is_safe_avatar_url))
        .no_gzip()
        .no_brotli()
        .no_zstd()
        .no_deflate()
        .default_headers(bilibili_headers(None)?)
        .build()
        .map_err(|err| format!("failed to create avatar http client: {err}"))
}

pub(crate) fn bilibili_headers(cookie: Option<&str>) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, header_value(USER_AGENT_VALUE)?);
    headers.insert(REFERER, header_value(BILIBILI_REFERER)?);
    headers.insert(ORIGIN, header_value(BILIBILI_REFERER)?);
    headers.insert(ACCEPT, header_value("*/*")?);
    headers.insert(ACCEPT_ENCODING, header_value("identity")?);
    headers.insert(
        ACCEPT_LANGUAGE,
        header_value("zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7")?,
    );
    if let Some(cookie) = cookie.map(str::trim).filter(|value| !value.is_empty()) {
        headers.insert(COOKIE, header_value(cookie)?);
    }
    Ok(headers)
}

pub(crate) fn header_value(value: &str) -> Result<HeaderValue, String> {
    HeaderValue::from_str(value).map_err(|err| format!("invalid http header: {err}"))
}

pub(crate) fn session_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("failed to resolve app data dir: {err}"))?;
    Ok(dir.join("bilibili-session.json"))
}

pub(crate) fn load_session(app: &AppHandle) -> Result<Option<BilibiliSession>, String> {
    let path = session_path(app)?;
    if !path.is_file() {
        return Ok(None);
    }

    let bytes = fs::read(&path)
        .map_err(|err| format!("failed to read bilibili session {}: {err}", path.display()))?;
    // 审2-S1c：session 文件存在但解析失败时不再直接 Err（那会让所有 B 站功能
    // 永久瘫痪且无法自愈）——备份坏文件为 .corrupt 留现场，然后按“无 session
    // 文件”处理返回未登录状态；下次登录成功会重建文件。仅解析失败分支的行为
    // 变化，解析成功后的 Credential Manager cookie 迁移逻辑保持不变。
    let mut session: BilibiliSession = match serde_json::from_slice(&bytes) {
        Ok(session) => session,
        Err(err) => {
            tracing::warn!(
                "bilibili session {} corrupt, treating as logged out: {err}",
                path.display()
            );
            let backup = PathBuf::from(format!("{}.corrupt", path.display()));
            let _ = fs::copy(&path, &backup);
            return Ok(None);
        }
    };
    if let Some(cookies) = load_secure_bilibili_cookies()? {
        session.cookies = cookies;
        session.has_secure_cookies = true;
    } else if !session.cookies.is_empty() {
        save_secure_bilibili_cookies(&session.cookies)?;
        session.has_secure_cookies = true;
        write_session_file(app, &session, false)?;
    }
    Ok(Some(session))
}

pub(crate) fn save_session(app: &AppHandle, session: &BilibiliSession) -> Result<(), String> {
    if !session.cookies.is_empty() {
        save_secure_bilibili_cookies(&session.cookies)?;
    }
    write_session_file(app, session, false)
}

/// 审2-S1a：session 文件写路径互斥锁。bilibili_poll_login 与
/// bilibili_login_status 可能并发触发写（save_session / load_session 的
/// 旧文件迁移路径都汇聚到 write_session_file），持锁串行化整个
/// “序列化 → 临时文件 → rename → 收权限”序列。
pub(crate) static SESSION_FILE_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

pub(crate) fn write_session_file(
    app: &AppHandle,
    session: &BilibiliSession,
    include_cookies: bool,
) -> Result<(), String> {
    // 审2-S1a：所有写路径都经过这里，锁在此处覆盖即可（调用方不持锁，无重入）。
    let _guard = SESSION_FILE_LOCK.lock();
    let path = session_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create bilibili session dir: {err}"))?;
    }
    let disk_session = BilibiliSessionFile {
        saved_at: session.saved_at,
        username: &session.username,
        mid: session.mid,
        face: &session.face,
        has_secure_cookies: session.has_secure_cookies || !session.cookies.is_empty(),
        cookies: include_cookies.then_some(&session.cookies),
        cookie_expires: &session.cookie_expires,
    };
    let bytes = serde_json::to_vec(&disk_session)
        .map_err(|err| format!("failed to serialize bilibili session: {err}"))?;
    // 审2-S1b：唯一临时名 + rename 原子写（参考 media_library.rs 的
    // write_json_atomic 模式，但临时名唯一化，防并发写交错截断）。
    // S-11：先建空临时文件并收窄 ACL，再写入内容——原先「默认 ACL 写完再收窄」
    // 在写入与收窄之间留有其他本地用户可读的窗口。同卷 rename 保留 DACL，
    // rename 后再收窄一次作幂等兜底。
    let tmp = unique_temp_path(&path);
    fs::File::create(&tmp).map_err(|err| {
        format!(
            "failed to create bilibili session temp {}: {err}",
            tmp.display()
        )
    })?;
    // SESS-02：收窄失败（icacls 超时等）时不留下空的临时文件。
    restrict_session_file_permissions(&tmp).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })?;
    fs::write(&tmp, bytes).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!(
            "failed to write bilibili session temp {}: {err}",
            tmp.display()
        )
    })?;
    fs::rename(&tmp, &path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!("failed to write bilibili session {}: {err}", path.display())
    })?;
    restrict_session_file_permissions(&path)?;
    Ok(())
}

pub(crate) const BILIBILI_CREDENTIAL_TARGET: &str = "SeraphAudioPlayer/BilibiliSession";
pub(crate) const BILIBILI_CREDENTIAL_USER: &str = "bilibili";

pub(crate) fn load_secure_bilibili_cookies() -> Result<Option<BTreeMap<String, String>>, String> {
    let Some(bytes) = windows_read_credential(BILIBILI_CREDENTIAL_TARGET)? else {
        return Ok(None);
    };
    let cookies = serde_json::from_slice(&bytes)
        .map_err(|err| format!("failed to parse secure bilibili cookies: {err}"))?;
    Ok(Some(cookies))
}

pub(crate) fn save_secure_bilibili_cookies(
    cookies: &BTreeMap<String, String>,
) -> Result<(), String> {
    if cookies.is_empty() {
        return delete_secure_bilibili_cookies();
    }
    let bytes = serde_json::to_vec(cookies)
        .map_err(|err| format!("failed to serialize secure bilibili cookies: {err}"))?;
    windows_write_credential(BILIBILI_CREDENTIAL_TARGET, BILIBILI_CREDENTIAL_USER, &bytes)
}

pub(crate) fn delete_secure_bilibili_cookies() -> Result<(), String> {
    windows_delete_credential(BILIBILI_CREDENTIAL_TARGET)
}

#[cfg(windows)]
pub(crate) fn windows_read_credential(target: &str) -> Result<Option<Vec<u8>>, String> {
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_NOT_FOUND},
        Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC},
    };

    let target = wide_null(target);
    let mut credential: *mut CREDENTIALW = ptr::null_mut();
    let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        if err == ERROR_NOT_FOUND {
            return Ok(None);
        }
        return Err(format!("failed to read bilibili credential: {err}"));
    }

    let bytes = unsafe {
        let credential_ref = &*credential;
        // S-10：CredentialBlob 可能为 null / 零长（凭据存在但无 blob），
        // `from_raw_parts` 要求指针非空，此处判空后按「无凭据」处理。
        let bytes =
            if credential_ref.CredentialBlob.is_null() || credential_ref.CredentialBlobSize == 0 {
                Vec::new()
            } else {
                slice::from_raw_parts(
                    credential_ref.CredentialBlob,
                    credential_ref.CredentialBlobSize as usize,
                )
                .to_vec()
            };
        CredFree(credential.cast());
        bytes
    };
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(Some(bytes))
}

#[cfg(not(windows))]
pub(crate) fn windows_read_credential(_target: &str) -> Result<Option<Vec<u8>>, String> {
    Ok(None)
}

#[cfg(windows)]
pub(crate) fn windows_write_credential(
    target: &str,
    user: &str,
    secret: &[u8],
) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::GetLastError,
        Security::Credentials::{
            CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        },
    };

    let mut target = wide_null(target);
    let mut user = wide_null(user);
    let mut secret = secret.to_vec();
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: target.as_mut_ptr(),
        UserName: user.as_mut_ptr(),
        CredentialBlobSize: secret.len() as u32,
        CredentialBlob: secret.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };

    let ok = unsafe { CredWriteW(&credential, 0) };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        return Err(format!("failed to write bilibili credential: {err}"));
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn windows_write_credential(
    _target: &str,
    _user: &str,
    _secret: &[u8],
) -> Result<(), String> {
    Err("secure credential storage is only implemented on Windows".into())
}

#[cfg(windows)]
pub(crate) fn windows_delete_credential(target: &str) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_NOT_FOUND},
        Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC},
    };

    let target = wide_null(target);
    let ok = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        if err != ERROR_NOT_FOUND {
            return Err(format!("failed to delete bilibili credential: {err}"));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn windows_delete_credential(_target: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
pub(crate) fn wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(all(test, windows))]
#[test]
fn acl_failure_prevents_session_write() {
    let path = std::env::temp_dir().join(format!(
        "seraph-missing-session-{}-{}.json",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    assert!(!path.exists());
    assert!(restrict_session_file_permissions(&path).is_err());
}

/// 从当前进程访问令牌读取 SID，不信任可被修改的 USERNAME 环境变量。
#[cfg(windows)]
fn current_user_sid() -> Result<String, String> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, LocalFree},
        Security::{
            Authorization::ConvertSidToStringSidW, GetTokenInformation, TokenUser, TOKEN_QUERY,
            TOKEN_USER,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };
    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err("无法读取当前用户令牌，已中止会话写入".into());
        }
        let result = (|| {
            let mut size = 0;
            GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut size);
            if size == 0 {
                return Err("无法读取当前用户 SID".into());
            }
            // 保证 TOKEN_USER 对齐，系统填充的 SID 指针在此缓冲区存活期间有效。
            let mut buffer = vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
            if GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                size,
                &mut size,
            ) == 0
            {
                return Err("无法读取当前用户 SID".into());
            }
            let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
            let mut text = std::ptr::null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
                return Err("无法转换当前用户 SID".into());
            }
            let mut len = 0;
            while *text.add(len) != 0 {
                len += 1;
            }
            let sid = String::from_utf16(std::slice::from_raw_parts(text, len));
            LocalFree(text.cast());
            sid.map_err(|_| "当前用户 SID 格式无效".into())
        })();
        CloseHandle(token);
        result
    }
}

#[cfg(all(test, windows))]
#[test]
fn session_acl_uses_current_token_sid_on_a_real_temporary_file() {
    let sid = current_user_sid().unwrap();
    assert!(sid.starts_with("S-1-"));
    let file = std::env::temp_dir().join(format!("seraph-acl-{}.json", std::process::id()));
    fs::write(&file, b"{}").unwrap();
    let result = restrict_session_file_permissions(&file);
    fs::remove_file(file).unwrap();
    result.unwrap();
}

pub(crate) fn restrict_session_file_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
            format!(
                "failed to restrict bilibili session permissions {}: {err}",
                path.display()
            )
        })?;
    }

    #[cfg(windows)]
    {
        // 参数不经 shell；找不到当前用户时拒绝写盘，不回退授予整个 Users 组。
        let user = current_user_sid()?;
        // SEC3-02：系统目录取不到时同样拒绝写盘，不回退到按搜索顺序找 icacls
        let icacls = crate::ipc::path_guard::system32_tool("icacls.exe")
            .map_err(|err| format!("无法收窄会话文件权限，已中止写入：{err}"))?;
        let mut command = Command::new(icacls);
        hide_console_window(&mut command);
        command
            .arg(path)
            .arg("/inheritance:r")
            .arg("/grant:r")
            .arg(format!("*{user}:F"))
            .arg("/remove:g")
            // 使用 SID，不依赖系统本地化后的组名。
            .arg("*S-1-5-32-545")
            .arg("*S-1-1-0");
        let output =
            crate::ipc::process_util::run_bounded(&mut command, Duration::from_secs(10), || false)
                .map_err(|err| format!("无法收窄会话文件权限，已中止写入：{err}"))?;
        if !output.status.success() {
            return Err(format!(
                "无法收窄会话文件权限，已中止写入：{}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
    }

    Ok(())
}

/// S-05：允许持久化的 B 站 Cookie 名称白名单。
/// 登录态五件套 + buvid 系风控标识；名单外的 Set-Cookie 一律不落盘，
/// 防止任意响应头把无关/恶意 Cookie 注入 Credential Manager 并随后续请求外发。
pub(crate) const BILIBILI_COOKIE_ALLOWLIST: &[&str] = &[
    "SESSDATA",
    "bili_jct",
    "DedeUserID",
    "DedeUserID__ckMd5",
    "sid",
    "buvid3",
    "buvid4",
    "b_nut",
    "b_lsid",
];

pub(crate) fn merge_set_cookie_headers(
    headers: &HeaderMap,
    cookies: &mut BTreeMap<String, String>,
    expires: &mut BTreeMap<String, u64>,
) {
    let now = now_secs();
    for value in headers.get_all(SET_COOKIE).iter() {
        let Ok(value) = value.to_str() else {
            continue;
        };
        // Set-Cookie: <name>=<value>; Expires=...; Max-Age=...; Path=/; ...
        let mut parts = value.split(';');
        let Some((name, cookie_value)) = parts.next().and_then(|part| part.split_once('=')) else {
            continue;
        };
        let name = name.trim();
        let cookie_value = cookie_value.trim();
        if name.is_empty() || cookie_value.is_empty() {
            continue;
        }
        // S-05：名称白名单（Cookie 名大小写敏感，精确匹配）。
        if !BILIBILI_COOKIE_ALLOWLIST.contains(&name) {
            continue;
        }

        // 解析 Max-Age / Expires 任意一项
        let mut expire_at: Option<u64> = None;
        for attr in parts {
            let attr = attr.trim();
            let lower = attr.to_ascii_lowercase();
            if let Some(rest) = lower.strip_prefix("max-age=") {
                if let Ok(seconds) = rest.trim().parse::<i64>() {
                    if seconds <= 0 {
                        // 立即过期：跳过这个 cookie
                        cookies.remove(name);
                        expires.remove(name);
                        expire_at = Some(0);
                        break;
                    }
                    expire_at = Some(now.saturating_add(seconds as u64));
                }
            } else if let Some(rest) = lower.strip_prefix("expires=") {
                // 仅在没有 Max-Age 时考虑（Max-Age 优先）；这里如果已设过则跳过
                if expire_at.is_some() {
                    continue;
                }
                if let Some(timestamp) = parse_http_date_to_unix(rest.trim()) {
                    expire_at = Some(timestamp);
                }
            }
        }

        match expire_at {
            Some(0) => {
                // 已被立即过期处理掉了
            }
            Some(ts) if ts <= now => {
                // 显式已过期：清掉
                cookies.remove(name);
                expires.remove(name);
            }
            Some(ts) => {
                cookies.insert(name.to_string(), cookie_value.to_string());
                expires.insert(name.to_string(), ts);
            }
            None => {
                // session cookie，无过期时间
                cookies.insert(name.to_string(), cookie_value.to_string());
                expires.remove(name);
            }
        }
    }
}

/// 解析 RFC 7231 IMF-fixdate / RFC 850 / asctime 三种 HTTP 日期为 Unix 秒。
/// 这里仅做最小可用实现（IMF-fixdate 走 chrono-free 手解析）。失败返回 None。
pub(crate) fn parse_http_date_to_unix(text: &str) -> Option<u64> {
    // 例：Sun, 06 Nov 1994 08:49:37 GMT
    let mut iter = text.split_whitespace();
    let _weekday = iter.next()?;
    let day: u32 = iter.next()?.trim_end_matches(',').parse().ok()?;
    let month_str = iter.next()?;
    let year: i32 = iter.next()?.parse().ok()?;
    let time = iter.next()?;
    let mut t = time.split(':');
    let h: u32 = t.next()?.parse().ok()?;
    let m: u32 = t.next()?.parse().ok()?;
    let s: u32 = t.next()?.parse().ok()?;
    // P1-5：月份匹配必须大小写不敏感——上游把整段属性 to_ascii_lowercase 后
    // 才传进来，大小写敏感匹配 "Nov" 会恒失败。
    let month = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ]
    .iter()
    .position(|name| month_str.eq_ignore_ascii_case(name))? as u32
        + 1;
    // 计算自 1970-01-01 起的天数（Howard Hinnant 算法）
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u32;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era as i64 * 146097 + doe as i64 - 719468;
    if days < 0 {
        return None;
    }
    let secs = days as u64 * 86_400 + h as u64 * 3600 + m as u64 * 60 + s as u64;
    Some(secs)
}

pub(crate) fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or_default()
}

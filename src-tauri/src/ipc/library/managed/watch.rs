use super::*;
use std::time::Instant;

#[cfg(windows)]
mod native {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::{
        Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Storage::FileSystem::{
            FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
            FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
            FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
        },
        System::Threading::WaitForSingleObject,
    };

    pub(super) struct Watch(HANDLE);
    impl Watch {
        pub(super) fn open(dir: &Path) -> Option<Self> {
            let name: Vec<_> = dir.as_os_str().encode_wide().chain([0]).collect();
            // SAFETY: 路径已以 NUL 结尾。返回的句柄仅由本线程持有，Drop 负责关闭。
            let handle = unsafe {
                FindFirstChangeNotificationW(
                    name.as_ptr(),
                    1,
                    FILE_NOTIFY_CHANGE_DIR_NAME
                        | FILE_NOTIFY_CHANGE_FILE_NAME
                        | FILE_NOTIFY_CHANGE_LAST_WRITE
                        | FILE_NOTIFY_CHANGE_SIZE,
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                None
            } else {
                Some(Self(handle))
            }
        }
        pub(super) fn poll(&self) -> Option<bool> {
            // SAFETY: 只对仍持有的通知句柄执行零等待查询，收到信号后重新布防。
            unsafe {
                match WaitForSingleObject(self.0, 0) {
                    WAIT_TIMEOUT => Some(false),
                    WAIT_OBJECT_0 if FindNextChangeNotification(self.0) != 0 => Some(true),
                    _ => None,
                }
            }
        }
    }
    impl Drop for Watch {
        fn drop(&mut self) {
            // SAFETY: open 已排除无效句柄，且不存在第二个所有者。
            unsafe {
                FindCloseChangeNotification(self.0);
            }
        }
    }
}

const QUIET: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Batch(Option<Instant>);
impl Batch {
    fn ready(&mut self, changed: bool, now: Instant) -> bool {
        if changed {
            self.0 = Some(now);
        }
        self.0
            .is_some_and(|since| now.duration_since(since) >= QUIET)
    }
}

pub(super) fn start(app: AppHandle) {
    let _ = std::thread::Builder::new()
        .name("music-folders".into())
        .spawn(move || {
            let Ok(file) = config(&app) else {
                return;
            };
            let mut batch = Batch::default();
            #[cfg(windows)]
            let mut handles: HashMap<String, native::Watch> = HashMap::new();
            let mut fallback = Instant::now();
            let mut folders = Folders::default();
            let mut revision = 0;
            loop {
                std::thread::sleep(Duration::from_millis(600));
                let current = CONFIG_REVISION.load(Ordering::Acquire);
                let mut changed = current != revision;
                if changed {
                    let Ok(config) = read_file::<Folders>(&file) else {
                        continue;
                    };
                    folders = config;
                    revision = current;
                }
                let active: Vec<_> = folders
                    .roots
                    .iter()
                    .filter(|r| folders.automatic && !r.paused)
                    .collect();
                #[cfg(windows)]
                handles.retain(|path, _| active.iter().any(|r| &r.path == path));
                if active.is_empty() {
                    batch.0 = None;
                    continue;
                }
                let now = Instant::now();
                let mut needs_poll = false;
                for root in active {
                    let path = Path::new(&root.path);
                    if !local(path) {
                        continue;
                    }
                    #[cfg(windows)]
                    {
                        if !path.is_dir() {
                            changed |= handles.remove(&root.path).is_some();
                            continue;
                        }
                        if let Some(handle) = handles.get(&root.path) {
                            if let Some(event) = handle.poll() {
                                changed |= event;
                                continue;
                            }
                            handles.remove(&root.path);
                        }
                        if let Some(handle) = native::Watch::open(path) {
                            handles.insert(root.path.clone(), handle);
                            changed = true;
                            continue;
                        }
                    }
                    needs_poll = true;
                }
                if needs_poll && now.duration_since(fallback) > Duration::from_secs(60) {
                    changed = true;
                    fallback = now;
                }
                if !batch.ready(changed, now) {
                    continue;
                }
                let Ok(task) = Job::start("auto".into()) else {
                    continue;
                };
                let result = scan::prepare(&app, &task).and_then(|(report, plan)| {
                    let count = scan::commit(&app, &task, plan)?;
                    if report.len() > 0 {
                        let _ = app.emit("seraph://scan-finished", (count, report.len() - count));
                    }
                    Ok(())
                });
                batch.0 = None;
                if let Err(e) = result {
                    tracing::warn!("目录补扫失败：{e}");
                    batch.0 = Some(Instant::now() + Duration::from_secs(15));
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn waits_for_quiet_period_after_last_event() {
        let mut batch = Batch::default();
        let start = Instant::now();
        for i in 0..20 {
            assert!(!batch.ready(true, start + Duration::from_millis(i * 200)));
        }
        assert!(!batch.ready(false, start + Duration::from_secs(5)));
        assert!(batch.ready(false, start + Duration::from_secs(6)));
    }

    #[cfg(windows)]
    #[test]
    fn native_watch_observes_nested_creation_and_rename() {
        let dir = temp_audio_path("seraph-watch", "dir");
        let sub = dir.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let watch = native::Watch::open(&dir).unwrap();
        let received = || {
            (0..100).any(|_| {
                std::thread::sleep(Duration::from_millis(10));
                watch.poll() == Some(true)
            })
        };
        fs::write(sub.join("a.flac"), b"test").unwrap();
        assert!(received());
        fs::rename(sub.join("a.flac"), sub.join("b.flac")).unwrap();
        assert!(received());
        drop(watch);
        fs::remove_dir_all(dir).unwrap();
    }
}

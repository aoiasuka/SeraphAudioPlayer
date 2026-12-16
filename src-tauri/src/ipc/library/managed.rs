//! 受管目录。预览只驻留内存，提交时核对曲库版本和文件状态。
use super::{prelude::*, storage::write_json_atomic};
use crate::ipc::path_guard::{path_location, PathLocation};
use parking_lot::Mutex;
use std::sync::{atomic::AtomicBool, Arc};
use tauri::Emitter;

mod maintenance;
mod scan;
mod watch;
pub use maintenance::*;
use scan::{Plan, Report};

#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
pub struct Folders {
    roots: Vec<Root>,
    automatic: bool,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct Root {
    path: String,
    paused: bool,
}

fn key(path: &str) -> String {
    let normalized = normalize_cover_key(path);
    normalized
        .trim_start_matches(r"\\?\")
        .trim_end_matches('\\')
        .to_lowercase()
}

fn within(path: &str, root: &str) -> bool {
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('\\'))
}

fn local(path: &Path) -> bool {
    path.is_absolute() && matches!(path_location(path), PathLocation::Local)
}

fn read_file<T: serde::de::DeserializeOwned + Default>(file: &Path) -> Result<T, String> {
    match fs::read(file) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|e| format!("读取 {} 失败：{e}", file.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e.to_string()),
    }
}

fn save_file(file: &Path, value: &impl Serialize) -> Result<(), String> {
    write_json_atomic(file, &serde_json::to_vec(value).map_err(|e| e.to_string())?)
}

fn config(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(library_cache_path(app)?.with_file_name("music-folders.json"))
}

#[derive(Default)]
struct Session {
    active: Option<(String, Arc<AtomicBool>)>,
    preview: Option<(String, Plan)>,
}

static SESSION: Mutex<Session> = Mutex::new(Session {
    active: None,
    preview: None,
});
static CONFIG: Mutex<()> = Mutex::new(());
static CONFIG_REVISION: AtomicU64 = AtomicU64::new(1);

struct Job {
    id: String,
    cancelled: Arc<AtomicBool>,
}

impl Job {
    fn start(id: String) -> Result<Self, String> {
        let mut state = SESSION.lock();
        Self::reserve(id, &mut state)
    }
    fn reserve(id: String, state: &mut Session) -> Result<Self, String> {
        if state.active.is_some() || state.preview.is_some() {
            return Err("已有扫描或待确认的预览，请稍后再试".into());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        state.active = Some((id.clone(), cancelled.clone()));
        Ok(Self { id, cancelled })
    }
    fn active(&self) -> bool {
        !self.cancelled.load(Ordering::Acquire)
    }
    fn check(&self) -> Result<(), String> {
        self.active()
            .then_some(())
            .ok_or_else(|| "扫描已取消".into())
    }
    fn progress(&self, app: &AppHandle, checked: usize, total: usize) {
        if self.id != "auto" && (checked.is_multiple_of(64) || checked == total) {
            let _ = app.emit("seraph://scan-progress", (&self.id, checked, total));
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        SESSION.lock().active = None;
    }
}

#[tauri::command]
pub async fn managed_folders(
    app: AppHandle,
    action: String,
    path: Option<String>,
) -> Result<Folders, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = CONFIG.lock();
        let file = config(&app)?;
        let mut folders: Folders = read_file(&file)?;
        let path = path.unwrap_or_default();
        match action.as_str() {
            "list" => return Ok(folders),
            "add" => {
                let dir = Path::new(&path);
                if !local(dir) || !dir.is_dir() || dir.parent().is_none() || path.contains('\0') {
                    return Err("请选择本地磁盘上的音乐文件夹".into());
                }
                let real = dir.canonicalize().map_err(|e| e.to_string())?;
                if !local(&real) || key(&real.to_string_lossy()) != key(&path) {
                    return Err("请选择实际目录，不能使用链接或映射路径".into());
                }
                let new = key(&path);
                if folders
                    .roots
                    .iter()
                    .any(|r| within(&new, &key(&r.path)) || within(&key(&r.path), &new))
                {
                    return Err("该目录与已管理的目录重叠".into());
                }
                folders.roots.push(Root {
                    path,
                    paused: false,
                });
            }
            "remove" => folders.roots.retain(|r| r.path != path),
            "pause" | "resume" => {
                let root = folders
                    .roots
                    .iter_mut()
                    .find(|r| r.path == path)
                    .ok_or("目录已移除")?;
                root.paused = action == "pause";
            }
            "enable" | "disable" => folders.automatic = action == "enable",
            _ => return Err("未知目录操作".into()),
        }
        save_file(&file, &folders)?;
        CONFIG_REVISION.fetch_add(1, Ordering::Release);
        let mut state = SESSION.lock();
        state.preview = None;
        if let Some((_, cancel)) = &state.active {
            cancel.store(true, Ordering::Release);
        }
        Ok(folders)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_library_scan(job: String) {
    let mut state = SESSION.lock();
    if let Some((id, flag)) = &state.active {
        if id == &job {
            flag.store(true, Ordering::Release);
        }
    }
    if state.preview.as_ref().is_some_and(|(id, _)| *id == job) {
        state.preview = None;
    }
}

#[tauri::command]
pub async fn preview_library_scan(app: AppHandle, job: String) -> Result<Report, String> {
    let task = Job::start(job)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (report, plan) = scan::prepare(&app, &task)?;
        let mut state = SESSION.lock();
        task.check()?;
        state.preview = Some((task.id.clone(), plan));
        Ok(report)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn apply_library_scan(app: AppHandle, job: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (task, plan) = {
            let mut state = SESSION.lock();
            if state.preview.as_ref().is_none_or(|(id, _)| *id != job) {
                return Err("预览已失效，请重新扫描".into());
            }
            let plan = state.preview.take().unwrap().1;
            (Job::reserve(job, &mut state)?, plan)
        };
        scan::commit(&app, &task, plan)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn start_folder_watch(app: &AppHandle) {
    watch::start(app.clone());
}

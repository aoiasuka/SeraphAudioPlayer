//! 收藏与自建歌单存于应用数据目录；只接受固定文件名，原子提交并保留上一版。
use super::error::{IpcError, IpcResult};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::Path};
use tauri::Manager;

const MAX_BYTES: usize = 16 * 1024 * 1024;
static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PersonalData {
    liked: BTreeMap<String, bool>,
    liked_at: BTreeMap<String, u64>,
    user_playlists: Vec<UserPlaylist>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UserPlaylist {
    id: String,
    name: String,
    track_ids: Vec<String>,
    created_at: u64,
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    version: u32,
    data: PersonalData,
}

fn read_one(path: &Path) -> Result<Option<PersonalData>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("读取个人数据失败：{err}")),
    };
    use std::io::Read;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("个人数据超出大小上限".into());
    }
    let envelope: Envelope =
        serde_json::from_slice(&bytes).map_err(|err| format!("个人数据损坏：{err}"))?;
    if envelope.version != 1 {
        return Err("不支持的个人数据版本".into());
    }
    Ok(Some(envelope.data))
}

fn load(dir: &Path) -> Result<Option<PersonalData>, String> {
    let path = dir.join("personal-data.json");
    match read_one(&path) {
        Ok(Some(data)) => Ok(Some(data)),
        primary => match read_one(&dir.join("personal-data.previous.json")) {
            Ok(Some(data)) => Ok(Some(data)),
            Ok(None) => primary,
            Err(err) => Err(err),
        },
    }
}

fn save(dir: &Path, data: PersonalData) -> Result<(), String> {
    let bytes =
        serde_json::to_vec(&Envelope { version: 1, data }).map_err(|err| err.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("个人数据超出大小上限".into());
    }
    fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    let path = dir.join("personal-data.json");
    // 损坏的主文件不能覆盖有效的上一版；读取失败同样中止写入。
    let previous = match read_one(&path) {
        Ok(previous) => previous,
        Err(primary_error) => match read_one(&dir.join("personal-data.previous.json")) {
            Ok(Some(_)) => None, // 保留有效备份，用新档修复主档。
            _ => return Err(primary_error),
        },
    };
    if let Some(previous) = previous {
        let backup = serde_json::to_vec(&Envelope {
            version: 1,
            data: previous,
        })
        .map_err(|err| err.to_string())?;
        super::fs_util::write_atomic(&dir.join("personal-data.previous.json"), &backup)
            .map_err(|err| err.to_string())?;
    }
    super::fs_util::write_atomic(&path, &bytes).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn load_personal_data(app: tauri::AppHandle) -> IpcResult<Option<PersonalData>> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock();
        let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
        load(&dir)
    })
    .await
    .map_err(|err| IpcError::from(err.to_string()))?
    .map_err(IpcError::from)
}

#[tauri::command]
pub async fn save_personal_data(app: tauri::AppHandle, data: PersonalData) -> IpcResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock();
        let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
        save(&dir, data)
    })
    .await
    .map_err(|err| IpcError::from(err.to_string()))?
    .map_err(IpcError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_recovery_preserve_personal_data() {
        let dir = std::env::temp_dir().join(format!("seraph-personal-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let first = PersonalData {
            liked: BTreeMap::from([("a".into(), true)]),
            ..Default::default()
        };
        save(&dir, first.clone()).unwrap();
        assert_eq!(load(&dir).unwrap(), Some(first.clone()));
        save(&dir, PersonalData::default()).unwrap();
        fs::write(dir.join("personal-data.json"), b"broken").unwrap();
        assert_eq!(load(&dir).unwrap(), Some(first));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn incomplete_snapshot_cannot_be_treated_as_an_explicit_clear() {
        assert!(serde_json::from_str::<PersonalData>(r#"{}"#).is_err());
        let empty = r#"{"liked":{},"likedAt":{},"userPlaylists":[]}"#;
        assert_eq!(
            serde_json::from_str::<PersonalData>(empty).unwrap(),
            PersonalData::default()
        );
    }

    #[test]
    fn corruption_without_backup_is_an_error() {
        let dir =
            std::env::temp_dir().join(format!("seraph-personal-corrupt-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("personal-data.json"), b"broken").unwrap();
        assert!(load(&dir).is_err());
        assert!(save(&dir, PersonalData::default()).is_err());
        assert_eq!(fs::read(dir.join("personal-data.json")).unwrap(), b"broken");
        fs::remove_dir_all(&dir).unwrap();
    }
}

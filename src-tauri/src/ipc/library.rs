//! Library IPC handlers.
//!
//! 原先用 `include!` 把子文件拼成单一巨型模块，rust-analyzer 无法正常
//! 索引且可见性没有边界；现改为真模块树，跨模块共享项收敛到 [`prelude`]。

mod amll;
#[cfg(test)]
mod audit_tests;
mod commands;
mod deletion;
mod display;
mod dsd_tags;
mod exclude;
mod fingerprint;
mod local_lyrics;
mod managed;
pub use managed::*;
mod lrc_export;
mod lyrics;
#[cfg(test)]
mod lyrics_bench;
mod media_library;
mod metadata;
mod online_covers;
mod online_lyrics;
mod prelude;
mod qq_des;
mod remote_covers;
mod repair;
pub use repair::*;
mod snapshot;
mod storage;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod tests;
mod track_merge;
mod ttml;
mod types;
mod wav_id3;
mod zh;

// 兄弟 ipc 模块（cache/bilibili）沿用 `super::library::xxx` 路径
pub use commands::*;
// playlist_io 复用歌词模块的编码探测链（UTF-16 → UTF-8 → GBK）解码 .m3u
pub(crate) use lyrics::decode_lyric_bytes;
// B 站分 P 的回归测试要核对「各分 P 的曲库键互不相同」
#[cfg(test)]
pub(crate) use media_library::import_track_key;
pub(crate) use media_library::{
    library_network_servers, library_references_path, mark_tracks_cache_missing_by_paths,
    merge_tracks_into_cache, playback_replay_gain, read_cached_track, replace_track_in_cache,
};
pub(crate) use metadata::{
    color_pair, format_bitrate, format_channels, format_file_size, format_sample_rate,
    read_replay_gain,
};
pub use online_covers::*;
pub(crate) use remote_covers::cache_bilibili_cover;
pub use types::{AudioSpec, ImportedTrack, LyricDocument};

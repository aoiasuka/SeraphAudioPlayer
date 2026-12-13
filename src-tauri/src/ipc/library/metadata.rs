use super::prelude::*;

pub(crate) fn parse_replay_gain<'a>(get: impl Fn(ItemKey) -> Option<&'a str>) -> ReplayGainTags {
    let parse = |key, gain: bool| {
        let text = get(key)?.trim_matches('\0').trim();
        let number = if gain
            && text
                .get(text.len().saturating_sub(2)..)
                .is_some_and(|unit| unit.eq_ignore_ascii_case("db"))
        {
            text[..text.len() - 2].trim_end()
        } else {
            text
        };
        number.parse::<f32>().ok()
    };
    ReplayGainTags {
        track_gain: parse(ItemKey::ReplayGainTrackGain, true),
        track_peak: parse(ItemKey::ReplayGainTrackPeak, false),
        album_gain: parse(ItemKey::ReplayGainAlbumGain, true),
        album_peak: parse(ItemKey::ReplayGainAlbumPeak, false),
    }
    .validated()
}

pub(crate) fn replay_gain_from_tags(tags: &[Tag]) -> ReplayGainTags {
    parse_replay_gain(|key| tags.iter().find_map(|tag| tag.get_string(key)))
}

pub(crate) fn read_replay_gain(path: &Path) -> Option<ReplayGainTags> {
    use lofty::{config::ParseOptions, probe::Probe};
    let options = ParseOptions::new()
        .read_properties(false)
        .read_cover_art(false);
    match Probe::open(path)
        .ok()?
        .options(options)
        .guess_file_type()
        .ok()?
        .read()
    {
        Ok(file) => Some(replay_gain_from_tags(file.tags())),
        Err(_) if seraph_decoder::is_dsd_file(path) => Some(
            dsd_tags_from_path(path)
                .map(|tags| tags.replay_gain)
                .unwrap_or_default(),
        ),
        Err(_) => None,
    }
}

pub(crate) fn parse_filename_metadata(stem: &str) -> FilenameMetadata {
    let normalized = strip_track_number_prefix(stem);
    let parts: Vec<String> = normalized
        .split(" - ")
        .filter_map(clean_metadata_text)
        .collect();

    match parts.as_slice() {
        [artist, title] => FilenameMetadata {
            artist: Some(artist.clone()),
            title: Some(title.clone()),
            album: None,
        },
        [artist, album, title] => FilenameMetadata {
            artist: Some(artist.clone()),
            album: Some(album.clone()),
            title: Some(title.clone()),
        },
        [artist, middle @ .., title] if !middle.is_empty() => FilenameMetadata {
            artist: Some(artist.clone()),
            album: Some(middle.join(" - ")),
            title: Some(title.clone()),
        },
        [title] => FilenameMetadata {
            title: Some(title.clone()),
            ..FilenameMetadata::default()
        },
        _ => FilenameMetadata::default(),
    }
}

pub(crate) fn strip_track_number_prefix(value: &str) -> &str {
    let trimmed = value.trim();
    let digit_end = trimmed
        .char_indices()
        .take_while(|(_, ch)| ch.is_ascii_digit())
        .map(|(index, ch)| index + ch.len_utf8())
        .last()
        .unwrap_or(0);

    if (1..=3).contains(&digit_end) {
        // M-10：数字后必须紧跟分隔符（"01 - x"、"01. x"、"01_x"、"01 x"）才算
        // 曲号；否则 "365天的思念"、"24K Magic" 这类数字开头的标题会被误剥。
        let after = &trimmed[digit_end..];
        if after.starts_with([' ', '-', '.', '_']) {
            let rest = after
                .trim_start()
                .trim_start_matches(['-', '.', '_', ' '])
                .trim_start();
            if !rest.is_empty() {
                return rest;
            }
        }
    }

    trimmed
}

pub(crate) fn clean_metadata_text(value: &str) -> Option<String> {
    let text = value
        .trim_matches('\0')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    (!text.is_empty()).then_some(text)
}

pub(crate) fn format_audio_quality(
    format: &str,
    bit_depth: Option<u8>,
    sample_rate: Option<u32>,
) -> String {
    let mut label = match bit_depth {
        Some(bits) if bits > 0 => format!("{format} {bits}-bit"),
        _ => format!("{format} Local"),
    };

    if let Some(sample_rate) = sample_rate.and_then(sample_rate_label) {
        label.push_str(" / ");
        label.push_str(&sample_rate);
        if is_dsd_format(format) {
            label.push_str(" PCM");
        }
    }

    label
}

pub(crate) fn format_sample_rate(format: &str, sample_rate: Option<u32>) -> String {
    match sample_rate.and_then(sample_rate_label) {
        Some(mut label) => {
            if is_dsd_format(format) {
                label.push_str(" PCM");
            }
            label
        }
        None => "Unknown".into(),
    }
}

pub(crate) fn sample_rate_label(sample_rate: u32) -> Option<String> {
    if sample_rate == 0 {
        return None;
    }

    if sample_rate >= 1000 {
        let mut khz = if sample_rate.is_multiple_of(1000) {
            format!("{}", sample_rate / 1000)
        } else if sample_rate.is_multiple_of(100) {
            format!("{:.1}", sample_rate as f64 / 1000.0)
        } else {
            format!("{:.3}", sample_rate as f64 / 1000.0)
                .trim_end_matches('0')
                .trim_end_matches('.')
                .to_string()
        };
        khz.push_str(" kHz");
        return Some(khz);
    }

    Some(format!("{sample_rate} Hz"))
}

pub(crate) fn format_bitrate(bitrate: Option<u32>) -> String {
    match bitrate {
        Some(value) if value > 0 => format!("{value} kbps"),
        _ => "Unknown".into(),
    }
}

pub(crate) fn format_channels(channels: Option<u8>) -> String {
    match channels {
        Some(1) => "Mono".into(),
        Some(2) => "Stereo".into(),
        Some(6) => "5.1".into(),
        Some(8) => "7.1".into(),
        Some(value) if value > 0 => format!("{value} ch"),
        _ => "Unknown".into(),
    }
}

pub(crate) fn format_file_size(bytes: u64) -> String {
    let mb = bytes as f64 / 1024.0 / 1024.0;
    format!("{mb:.1} MB")
}

pub(crate) fn color_pair(hash: u64) -> (String, String) {
    const PAIRS: [(&str, &str); 6] = [
        ("#67e8f9", "#a5b4fc"),
        ("#7dd3fc", "#f0abfc"),
        ("#5eead4", "#93c5fd"),
        ("#f9a8d4", "#86efac"),
        ("#fde68a", "#67e8f9"),
        ("#c4b5fd", "#fda4af"),
    ];
    let pair = PAIRS[(hash as usize) % PAIRS.len()];
    (pair.0.into(), pair.1.into())
}

//! ReplayGain 只处理解码后的 PCM，峰值和增益必须来自同一组标签。
use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[repr(u8)]
pub enum ReplayGainMode {
    #[default]
    Off,
    Track,
    Album,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReplayGainTags {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_gain: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_peak: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album_gain: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album_peak: Option<f32>,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedGain {
    pub mode: ReplayGainMode,
    pub source: Option<ReplayGainMode>,
    pub db: f32,
    pub limited: bool,
    pub missing_peak: bool,
    #[serde(skip)]
    scale: f32,
}

impl ReplayGainTags {
    // 防止损坏的标签导致极端增益。浮点音源和有损编码的峰值可能超过 1。
    pub fn validated(self) -> Self {
        let gain = |v: &f32| (-60.0..=30.0).contains(v);
        let peak = |v: &f32| *v > 0.0 && *v <= 8.0;
        Self {
            track_gain: self.track_gain.filter(gain),
            album_gain: self.album_gain.filter(gain),
            track_peak: self.track_peak.filter(peak),
            album_peak: self.album_peak.filter(peak),
        }
    }

    pub fn resolve(self, mode: ReplayGainMode) -> AppliedGain {
        use ReplayGainMode::*;
        let tags = self.validated();
        let mut result = AppliedGain {
            mode,
            source: None,
            db: 0.0,
            limited: false,
            missing_peak: false,
            scale: 1.0,
        };
        let (source, db, peak) = match (mode, tags.album_gain, tags.track_gain) {
            (Album, Some(db), _) => (Album, db, tags.album_peak),
            (Track | Album, _, Some(db)) => (Track, db, tags.track_peak),
            _ => return result,
        };
        let requested = 10_f32.powf(db / 20.0);
        let scale = requested.min(peak.map_or(1.0, f32::recip));
        result.source = Some(source);
        result.missing_peak = peak.is_none();
        result.limited = scale < requested;
        result.scale = scale;
        result.db = if result.limited {
            20.0 * scale.log10()
        } else {
            db
        };
        result
    }
}

impl AppliedGain {
    pub(crate) fn apply(self, samples: &mut [f32]) {
        if self.scale != 1.0 {
            for sample in samples {
                *sample *= self.scale;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ReplayGainMode::*;

    #[test]
    fn invalid_tags_and_missing_peaks_never_authorize_boost() {
        let mut tags = ReplayGainTags {
            track_gain: Some(6.0),
            track_peak: None,
            album_gain: Some(f32::NAN),
            album_peak: Some(0.2),
        };
        for peak in [None, Some(0.0), Some(-1.0), Some(f32::INFINITY), Some(999.)] {
            tags.track_peak = peak;
            let gain = tags.resolve(Album);
            assert_eq!(gain.source, Some(Track));
            assert!(gain.limited && gain.missing_peak);
            assert_eq!(gain.scale, 1.);
        }
        tags.track_gain = Some(-6.);
        assert_eq!(tags.resolve(Album).db, -6.);
        tags.track_gain = Some(100.);
        assert_eq!(tags.resolve(Album).source, None);
        tags.album_gain = Some(2.);
        tags.album_peak = None;
        tags.track_peak = Some(0.1);
        assert_eq!(tags.resolve(Album).scale, 1.);
        assert_eq!(tags.resolve(Track).source, None);
        tags.album_peak = Some(1.25);
        assert_eq!(tags.resolve(Album).scale, 0.8);
        assert_eq!(tags.resolve(Off).scale, 1.);
    }
}

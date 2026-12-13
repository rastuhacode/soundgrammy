//! Per-band onset detection. A kick over a sustained bass note barely changes
//! the band's level, so hits come from spectral change instead of level jumps.

use super::normalization::percentile;

/// Analysis hop. Short enough to place a hit within a display frame or so.
pub(super) const HOP_MS: usize = 10;

/// How to split the spectrum, and how the resulting hits are numbered.
pub(super) struct Split {
    edges: &'static [f32],
    /// Each band competes with its own peak, down to this share of the loudest.
    /// Low bins normally carry the most energy, so a faint low band is leakage.
    floors: &'static [f32],
    first_band: u8,
}

/// Kick and sub, body and voice, then snare noise and hats. Moves the artwork.
pub(super) const DRUMS: Split = Split {
    edges: &[30.0, 160.0, 3_000.0, 16_000.0],
    floors: &[0.2, 0.06, 0.015],
    first_band: 0,
};
/// The color zones, from sub at the bottom of the screen to air at the top.
pub(super) const ZONES: Split = Split {
    edges: &super::ZONE_EDGES,
    floors: &[0.2, 0.15, 0.06, 0.03, 0.015],
    first_band: 3,
};
const LOOKBACK_HOPS: usize = 2;
const PEAK_RADIUS_HOPS: usize = 4;
const CONTEXT_RADIUS_HOPS: usize = 40;
const MIN_SALIENCE: f32 = 0.08;
const MIN_STRENGTH: f32 = 0.12;
/// A track without an attack this clear gets soft hits, not amplified ones.
const FULL_HIT_SALIENCE: f32 = 0.45;
/// The flux peaks while an attack is still entering the centered window.
const DETECTION_LEAD_HOPS: f32 = 0.2;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Hit {
    pub time_ms: u32,
    pub band: u8,
    pub strength: f32,
}

/// Magnitudes of a few dozen narrow bands, one row per analysis hop.
pub(super) struct HitDetector {
    split: Split,
    /// FFT bins and owning band of each narrow band.
    layout: Vec<(std::ops::Range<usize>, usize)>,
    rows: Vec<f32>,
}

impl HitDetector {
    pub fn new(split: Split, sample_rate: usize, fft_size: usize) -> Self {
        let hz_per_bin = sample_rate as f32 / fft_size as f32;
        let mut layout = Vec::new();
        for (band, edge) in split.edges.windows(2).enumerate() {
            let end = ((edge[1] / hz_per_bin) as usize).min(fft_size / 2);
            let mut start = (edge[0] / hz_per_bin).ceil() as usize;
            while start < end {
                // Single bins resolve a kick's sweep; higher up, quarter octaves.
                let width = (start / 6).max(1);
                let stop = (start + width).min(end);
                layout.push((start..stop, band));
                start = stop;
            }
        }
        Self {
            split,
            layout,
            rows: Vec::new(),
        }
    }

    pub fn push(&mut self, power_spectrum: &[f32]) {
        self.rows.extend(self.layout.iter().map(|(bins, _)| {
            (power_spectrum[bins.clone()].iter().sum::<f32>() / bins.len() as f32).sqrt()
        }));
    }

    /// `first_center_ms` is the middle of the first analysis window.
    pub fn finish(self, first_center_ms: f32, hop_ms: f32) -> Vec<Hit> {
        let width = self.layout.len();
        if width == 0 || self.rows.len() < width * (LOOKBACK_HOPS + 1) {
            return Vec::new();
        }
        let references = self.references(width);
        let Self {
            split,
            layout,
            rows,
        } = self;
        let level = |magnitude: f32, band: usize| (1.0 + 60.0 * magnitude / references[band]).ln();
        let mut counts = vec![0.0_f32; split.floors.len()];
        for (_, band) in &layout {
            counts[*band] += 1.0;
        }
        let hops = rows.len() / width;
        let mut novelty = vec![vec![0.0_f32; hops]; split.floors.len()];
        for (hop, pair) in rows
            .windows(width * (LOOKBACK_HOPS + 1))
            .step_by(width)
            .enumerate()
        {
            let (before, now) = (&pair[..width], &pair[width * LOOKBACK_HOPS..]);
            for (index, (_, band)) in layout.iter().enumerate() {
                // Comparing with neighbors, across band edges too, keeps vibrato,
                // wobbles and glides from reading as a stream of attacks.
                let previous = before[index.saturating_sub(1)..(index + 2).min(width)]
                    .iter()
                    .copied()
                    .fold(0.0_f32, f32::max);
                if now[index] > previous {
                    novelty[*band][hop + LOOKBACK_HOPS] +=
                        (level(now[index], *band) - level(previous, *band)) / counts[*band];
                }
            }
        }
        novelty
            .iter()
            .enumerate()
            .flat_map(|(band, curve)| {
                pick_hits(
                    curve,
                    split.first_band + band as u8,
                    first_center_ms,
                    hop_ms,
                )
            })
            .collect()
    }

    fn references(&self, width: usize) -> Vec<f32> {
        let mut peaks = vec![0.0_f32; self.split.floors.len()];
        for row in self.rows.chunks_exact(width) {
            for (value, (_, band)) in row.iter().zip(&self.layout) {
                peaks[*band] = peaks[*band].max(*value);
            }
        }
        let loudest = peaks.iter().copied().fold(1.0e-6, f32::max);
        peaks
            .iter()
            .zip(self.split.floors)
            .map(|(peak, floor)| peak.max(loudest * floor))
            .collect()
    }
}

fn pick_hits(novelty: &[f32], band: u8, first_center_ms: f32, hop_ms: f32) -> Vec<Hit> {
    let mut candidates = Vec::new();
    for index in 1..novelty.len().saturating_sub(1) {
        let value = novelty[index];
        if value < MIN_SALIENCE {
            continue;
        }
        let start = index.saturating_sub(PEAK_RADIUS_HOPS);
        let end = (index + PEAK_RADIUS_HOPS + 1).min(novelty.len());
        // Ties go to the earlier hop, so a plateau yields one hit.
        if novelty[start..index].iter().any(|other| *other >= value)
            || novelty[index + 1..end].iter().any(|other| *other > value)
        {
            continue;
        }
        let start = index.saturating_sub(CONTEXT_RADIUS_HOPS);
        let end = (index + CONTEXT_RADIUS_HOPS + 1).min(novelty.len());
        let mut context = novelty[start..end].to_vec();
        context.sort_by(f32::total_cmp);
        let salience = value - percentile(&context, 0.6);
        if salience < MIN_SALIENCE {
            continue;
        }
        let (left, right) = (novelty[index - 1], novelty[index + 1]);
        let curvature = left - 2.0 * value + right;
        let offset = if curvature < 0.0 {
            (0.5 * (left - right) / curvature).clamp(-0.5, 0.5)
        } else {
            0.0
        };
        let position = index as f32 + offset + DETECTION_LEAD_HOPS;
        candidates.push((first_center_ms + position * hop_ms, salience));
    }
    let mut ranked: Vec<f32> = candidates.iter().map(|(_, salience)| *salience).collect();
    ranked.sort_by(f32::total_cmp);
    // Rank against the track's own strong hits, so masters of any punch fill the
    // range. A few hits out of silence must not shrink those over a full mix.
    let ceiling = percentile(&ranked, 0.85).max(FULL_HIT_SALIENCE);
    candidates
        .into_iter()
        .map(|(time_ms, salience)| Hit {
            time_ms: time_ms.max(0.0).round() as u32,
            band,
            strength: (salience / ceiling).min(1.0).powf(0.8),
        })
        .filter(|hit| hit.strength >= MIN_STRENGTH)
        .collect()
}

/// Fade hits in a zone that holds next to no energy. Those are a neighbor's.
pub(super) fn fade_leakage(hits: Vec<Hit>, zones: &[Vec<u8>], frame_ms: u32) -> Vec<Hit> {
    hits.into_iter()
        .filter_map(|mut hit| {
            let lane = &zones[usize::from(hit.band - ZONES.first_band)];
            let start = (hit.time_ms / frame_ms) as usize;
            let level = lane.iter().skip(start).take(4).max().copied().unwrap_or(0);
            hit.strength *= (f32::from(level) / 80.0).min(1.0);
            (hit.strength >= MIN_STRENGTH).then_some(hit)
        })
        .collect()
}

/// Little-endian records: time in ms (4 bytes), band, strength.
pub(super) fn pack(mut hits: Vec<Hit>) -> Vec<u8> {
    hits.sort_by_key(|hit| (hit.time_ms, hit.band));
    hits.iter()
        .flat_map(|hit| {
            let [a, b, c, d] = hit.time_ms.to_le_bytes();
            let strength = (hit.strength.clamp(0.0, 1.0) * 255.0).round() as u8;
            [a, b, c, d, hit.band, strength]
        })
        .collect()
}

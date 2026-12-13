//! Whole-track, genre-agnostic motion profiles for fullscreen artwork.

use std::collections::VecDeque;
use std::fs::File;
use std::path::Path;
use std::sync::atomic::Ordering;

use base64::Engine;
use rustfft::num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use serde::Serialize;
use symphonia::core::audio::sample::Sample;
use symphonia::core::codecs::audio::{well_known::CODEC_ID_OPUS, AudioDecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use tauri::{Emitter, Manager};

use crate::cache;
use crate::db::TrackBounceProfileRecord;
use crate::state::AppState;

mod hits;
mod normalization;
#[cfg(test)]
mod tests;

use hits::{fade_leakage, HitDetector, DRUMS, HOP_MS, ZONES};
use normalization::{normalize_band, normalize_loudness, quantize};

/// Since version 3 the onset blob holds packed hits (see `hits::pack`). Since
/// version 4 the band blobs hold the five zone lanes back to back: sub and bass,
/// low and high mids, then air. Version 5 keeps them aligned at 44.1 kHz.
pub const ALGORITHM_VERSION: i64 = 5;
pub const FRAME_MS: i64 = 25;
const PROGRESS_STEP: f32 = 0.02;
const ZONE_COUNT: usize = 5;
const ZONE_EDGES: [f32; ZONE_COUNT + 1] = [30.0, 100.0, 250.0, 1_000.0, 4_000.0, 16_000.0];

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum BounceProfileResponse {
    Ready {
        #[serde(rename = "algorithmVersion")]
        algorithm_version: i64,
        #[serde(rename = "frameMs")]
        frame_ms: i64,
        #[serde(rename = "durationMs")]
        duration_ms: i64,
        #[serde(rename = "loudnessData")]
        loudness_data: String,
        #[serde(rename = "hitData")]
        hit_data: String,
        #[serde(rename = "bassData")]
        bass_data: String,
        #[serde(rename = "midData")]
        mid_data: String,
        #[serde(rename = "trebleData")]
        treble_data: String,
    },
    Unavailable,
}

/// How much of a track the analyzer has heard, from 0 to 1.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BounceProgress {
    track_id: i64,
    progress: f32,
}

impl BounceProfileResponse {
    fn from_record(record: TrackBounceProfileRecord) -> Self {
        let encoder = base64::engine::general_purpose::STANDARD;
        Self::Ready {
            algorithm_version: record.algorithm_version,
            frame_ms: record.frame_ms,
            duration_ms: record.duration_ms,
            loudness_data: encoder.encode(record.loudness),
            hit_data: encoder.encode(record.onset),
            bass_data: encoder.encode(record.bass),
            mid_data: encoder.encode(record.mid),
            treble_data: encoder.encode(record.treble),
        }
    }
}

pub async fn profile_for_track(
    state: &AppState,
    app: &tauri::AppHandle,
    track_id: i64,
) -> BounceProfileResponse {
    state
        .bounce_requested_track
        .store(track_id, Ordering::Relaxed);
    let track = match cache::require_track(state, track_id) {
        Ok(track) => track,
        Err(_) => return BounceProfileResponse::Unavailable,
    };

    if let Ok(Some(record)) = state.db.track_bounce_profile(track_id) {
        if record.algorithm_version == ALGORITHM_VERSION && record.file_size == track.file_size {
            return BounceProfileResponse::from_record(record);
        }
    }

    let track_lock = state.bounce_lock_for(track_id).await;
    let _track_guard = track_lock.lock().await;
    if let Ok(Some(record)) = state.db.track_bounce_profile(track_id) {
        if record.algorithm_version == ALGORITHM_VERSION && record.file_size == track.file_size {
            return BounceProfileResponse::from_record(record);
        }
    }

    // Playback owns the same deduplicated download, so waiting here never
    // blocks entering fullscreen or the media element itself.
    let path = match cache::ensure_audio_leased(state, app, track_id).await {
        Ok(path) => path,
        Err(error) => {
            tracing::warn!(track_id, "bounce profile download unavailable: {error}");
            return BounceProfileResponse::Unavailable;
        }
    };

    let _analysis_guard = state.bounce_analysis_slot.lock().await;
    if state.bounce_requested_track.load(Ordering::Relaxed) != track_id {
        return BounceProfileResponse::Unavailable;
    }
    let worker = app.clone();
    let seconds = track.duration;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = worker.state::<AppState>();
        analyze_file(
            &path,
            seconds,
            |progress| {
                let _ = worker.emit("bounce:progress", BounceProgress { track_id, progress });
            },
            || state.bounce_requested_track.load(Ordering::Relaxed) == track_id,
        )
    })
    .await;
    let analyzed = match result {
        Ok(Ok(Some(profile))) => profile,
        Ok(Ok(None)) => return BounceProfileResponse::Unavailable,
        Ok(Err(error)) => {
            tracing::warn!(track_id, "bounce profile analysis failed: {error}");
            return BounceProfileResponse::Unavailable;
        }
        Err(error) => {
            tracing::warn!(track_id, "bounce profile worker failed: {error}");
            return BounceProfileResponse::Unavailable;
        }
    };

    let record = TrackBounceProfileRecord {
        track_id,
        algorithm_version: ALGORITHM_VERSION,
        frame_ms: FRAME_MS,
        duration_ms: analyzed.duration_ms,
        file_size: track.file_size,
        loudness: analyzed.loudness,
        onset: analyzed.hits,
        bass: analyzed.bass,
        mid: analyzed.mid,
        treble: analyzed.treble,
    };
    if let Err(error) = state.db.save_track_bounce_profile(&record) {
        tracing::warn!(track_id, "could not cache bounce profile: {error}");
    }
    BounceProfileResponse::from_record(record)
}

#[derive(Debug)]
struct AnalyzedProfile {
    duration_ms: i64,
    loudness: Vec<u8>,
    hits: Vec<u8>,
    bass: Vec<u8>,
    mid: Vec<u8>,
    treble: Vec<u8>,
}

/// Returns nothing once the track is no longer wanted, so a skipped mix does not
/// hold up the next track.
fn analyze_file(
    path: &Path,
    seconds: Option<i64>,
    mut on_progress: impl FnMut(f32),
    is_wanted: impl Fn() -> bool,
) -> anyhow::Result<Option<AnalyzedProfile>> {
    let file = Box::new(File::open(path)?);
    let stream = MediaSourceStream::new(file, Default::default());
    let mut hint = Hint::new();
    if let Some(extension) = path.extension().and_then(|value| value.to_str()) {
        hint.with_extension(extension);
    }
    let mut format = symphonia::default::get_probe().probe(
        &hint,
        stream,
        FormatOptions::default(),
        MetadataOptions::default(),
    )?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| anyhow::anyhow!("file has no audio track"))?;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|params| params.audio())
        .ok_or_else(|| anyhow::anyhow!("audio track has no codec parameters"))?
        .clone();
    let track_id = track.id;
    let channels = params
        .channels
        .as_ref()
        .map(|value| value.count())
        .unwrap_or(2)
        .max(1);
    let is_opus = params.codec == CODEC_ID_OPUS;
    if is_opus && channels > 2 {
        anyhow::bail!("multichannel Opus profiles are not supported");
    }
    let sample_rate = if is_opus {
        48_000
    } else {
        params.sample_rate.unwrap_or(48_000)
    };
    let mut extractor = FeatureExtractor::new(sample_rate, channels);
    let expected_frames = seconds.unwrap_or(0).max(0) as f32 * sample_rate as f32;
    let mut reported = 0.0;
    let mut report = |frames: usize| {
        let progress = (frames as f32 / expected_frames).min(1.0);
        if expected_frames > 0.0 && progress - reported >= PROGRESS_STEP {
            reported = progress;
            on_progress(progress);
        }
    };

    if is_opus {
        let mut decoder = ruopus::OpusDecoder::new(channels);
        while let Some(packet) = format.next_packet()? {
            if !is_wanted() {
                return Ok(None);
            }
            if packet.track_id != track_id {
                continue;
            }
            match decoder.decode_packet(&packet.data) {
                Ok(samples) => {
                    extractor.push_interleaved(&samples);
                    report(extractor.total_frames);
                }
                Err(error) => tracing::debug!("skipping malformed Opus packet: {error}"),
            }
        }
    } else {
        let mut decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&params, &AudioDecoderOptions::default())?;
        let mut samples = Vec::<f32>::new();
        loop {
            let packet = match format.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => break,
                Err(SymphoniaError::ResetRequired) => {
                    decoder.reset();
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            if !is_wanted() {
                return Ok(None);
            }
            if packet.track_id != track_id {
                continue;
            }
            match decoder.decode(&packet) {
                Ok(buffer) => {
                    samples.resize(buffer.samples_interleaved(), f32::MID);
                    buffer.copy_to_slice_interleaved(&mut samples);
                    extractor.push_interleaved(&samples);
                    report(extractor.total_frames);
                }
                Err(SymphoniaError::DecodeError(_)) => continue,
                Err(SymphoniaError::ResetRequired) => decoder.reset(),
                Err(error) => return Err(error.into()),
            }
        }
    }

    extractor.finish().map(Some)
}

#[derive(Clone, Copy, Default)]
struct BiquadState {
    x1: f32,
    x2: f32,
    y1: f32,
    y2: f32,
}

#[derive(Clone, Copy)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl Biquad {
    fn process(self, state: &mut BiquadState, input: f32) -> f32 {
        let output = self.b0 * input + self.b1 * state.x1 + self.b2 * state.x2
            - self.a1 * state.y1
            - self.a2 * state.y2;
        state.x2 = state.x1;
        state.x1 = input;
        state.y2 = state.y1;
        state.y1 = output;
        output
    }

    fn high_pass(sample_rate: f32, frequency: f32, q: f32) -> Self {
        let omega = 2.0 * std::f32::consts::PI * frequency / sample_rate;
        let cos = omega.cos();
        let alpha = omega.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos) / 2.0) / a0,
            b1: (-(1.0 + cos)) / a0,
            b2: ((1.0 + cos) / 2.0) / a0,
            a1: (-2.0 * cos) / a0,
            a2: (1.0 - alpha) / a0,
        }
    }

    fn high_shelf(sample_rate: f32, frequency: f32, gain_db: f32) -> Self {
        let a = 10.0_f32.powf(gain_db / 40.0);
        let omega = 2.0 * std::f32::consts::PI * frequency / sample_rate;
        let cos = omega.cos();
        let sin = omega.sin();
        let alpha = sin / 2.0 * 2.0_f32.sqrt();
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let a0 = (a + 1.0) - (a - 1.0) * cos + two_sqrt_a_alpha;
        Self {
            b0: a * ((a + 1.0) + (a - 1.0) * cos + two_sqrt_a_alpha) / a0,
            b1: -2.0 * a * ((a - 1.0) + (a + 1.0) * cos) / a0,
            b2: a * ((a + 1.0) + (a - 1.0) * cos - two_sqrt_a_alpha) / a0,
            a1: 2.0 * ((a - 1.0) - (a + 1.0) * cos) / a0,
            a2: ((a + 1.0) - (a - 1.0) * cos - two_sqrt_a_alpha) / a0,
        }
    }
}

struct FeatureExtractor {
    sample_rate: usize,
    channels: usize,
    total_frames: usize,
    frame_power: f64,
    frame_count: usize,
    power_frames: Vec<f32>,
    fft_size: usize,
    fft_hop: usize,
    spectrum_count: Vec<u16>,
    zone_power: Vec<[f32; ZONE_COUNT]>,
    shelf: Biquad,
    high_pass: Biquad,
    shelf_state: Vec<BiquadState>,
    high_pass_state: Vec<BiquadState>,
    fft: std::sync::Arc<dyn Fft<f32>>,
    fft_window: Vec<f32>,
    fft_buffers: Vec<VecDeque<f32>>,
    fft_scratch: Vec<Complex32>,
    spectrum: Vec<f32>,
    drum_hits: HitDetector,
    zone_hits: HitDetector,
    samples_until_fft: usize,
}

impl FeatureExtractor {
    fn new(sample_rate: u32, channels: usize) -> Self {
        let sample_rate = sample_rate as usize;
        let mut planner = FftPlanner::<f32>::new();
        // About 43 ms at common rates, and no coarser in frequency above them.
        let fft_size = (sample_rate / 24).next_power_of_two().max(256);
        let fft = planner.plan_fft_forward(fft_size);
        let fft_window = (0..fft_size)
            .map(|index| {
                0.5 - 0.5 * (2.0 * std::f32::consts::PI * index as f32 / fft_size as f32).cos()
            })
            .collect();
        Self {
            sample_rate,
            channels,
            total_frames: 0,
            frame_power: 0.0,
            frame_count: 0,
            power_frames: Vec::new(),
            fft_size,
            fft_hop: (sample_rate * HOP_MS / 1000).max(1),
            spectrum_count: Vec::new(),
            zone_power: Vec::new(),
            shelf: Biquad::high_shelf(sample_rate as f32, 1_500.0, 4.0),
            high_pass: Biquad::high_pass(sample_rate as f32, 60.0, 0.5),
            shelf_state: vec![BiquadState::default(); channels],
            high_pass_state: vec![BiquadState::default(); channels],
            fft,
            fft_window,
            fft_buffers: (0..channels)
                .map(|_| VecDeque::with_capacity(fft_size * 2))
                .collect(),
            fft_scratch: vec![Complex32::default(); fft_size],
            spectrum: vec![0.0; fft_size / 2],
            drum_hits: HitDetector::new(DRUMS, sample_rate, fft_size),
            zone_hits: HitDetector::new(ZONES, sample_rate, fft_size),
            samples_until_fft: fft_size,
        }
    }

    fn push_interleaved(&mut self, samples: &[f32]) {
        for frame in samples.chunks_exact(self.channels) {
            let mut power = 0.0_f64;
            for (channel, sample) in frame.iter().enumerate() {
                let weighted = self.shelf.process(&mut self.shelf_state[channel], *sample);
                let weighted = self
                    .high_pass
                    .process(&mut self.high_pass_state[channel], weighted);
                power += f64::from(weighted) * f64::from(weighted);
            }
            self.frame_power += power / self.channels as f64;
            self.frame_count += 1;
            self.total_frames += 1;

            // Analyze channel power independently: neither anti-phase audio nor
            // a hard-panned instrument should disappear from the visual profile.
            for (buffer, sample) in self.fft_buffers.iter_mut().zip(frame) {
                buffer.push_back(*sample);
            }
            self.samples_until_fft = self.samples_until_fft.saturating_sub(1);
            if self.samples_until_fft == 0 && self.fft_buffers[0].len() >= self.fft_size {
                self.compute_spectrum();
                self.samples_until_fft = self.fft_hop;
                for buffer in &mut self.fft_buffers {
                    buffer.drain(..self.fft_hop);
                }
            }

            if self.profile_frame(self.total_frames) > self.power_frames.len() {
                self.flush_power_frame();
            }
        }
    }

    /// Derived from the position every time. A frame is rarely a whole number of
    /// samples, and a rounded length would drift away from the hits.
    fn profile_frame(&self, sample_position: usize) -> usize {
        (sample_position as u64 * 1000 / (FRAME_MS as u64 * self.sample_rate as u64)) as usize
    }

    fn flush_power_frame(&mut self) {
        if self.frame_count == 0 {
            return;
        }
        self.power_frames
            .push((self.frame_power / self.frame_count as f64) as f32);
        self.frame_power = 0.0;
        self.frame_count = 0;
    }

    fn compute_spectrum(&mut self) {
        self.spectrum.fill(0.0);
        // Two real channels share one complex transform. Their cross terms cancel
        // in the sum of mirrored bins, which leaves exactly the summed power.
        for pair in self.fft_buffers.chunks(2) {
            let right = pair.get(1);
            for (index, left) in pair[0].iter().take(self.fft_size).enumerate() {
                self.fft_scratch[index] =
                    Complex32::new(*left, right.map_or(0.0, |buffer| buffer[index]))
                        * self.fft_window[index];
            }
            self.fft.process(&mut self.fft_scratch);
            for (index, power) in self.spectrum.iter_mut().enumerate().skip(1) {
                *power += 0.5
                    * (self.fft_scratch[index].norm_sqr()
                        + self.fft_scratch[self.fft_size - index].norm_sqr())
                    / self.channels as f32;
            }
        }
        let hz_per_bin = self.sample_rate as f32 / self.fft_size as f32;
        self.drum_hits.push(&self.spectrum);
        self.zone_hits.push(&self.spectrum);
        let mut zones = [0.0; ZONE_COUNT];
        for index in 1..self.fft_size / 2 {
            let frequency = index as f32 * hz_per_bin;
            let Some(zone) = ZONE_EDGES
                .windows(2)
                .position(|edge| (edge[0]..edge[1]).contains(&frequency))
            else {
                continue;
            };
            // Hann-window power, scaled back into the sample-power domain.
            zones[zone] +=
                self.spectrum[index] * 16.0 / (3.0 * (self.fft_size * self.fft_size) as f32);
        }
        let sample_position = self.total_frames.saturating_sub(self.fft_size / 2);
        let profile_index = self.profile_frame(sample_position);
        if self.spectrum_count.len() <= profile_index {
            self.spectrum_count.resize(profile_index + 1, 0);
            self.zone_power.resize(profile_index + 1, [0.0; ZONE_COUNT]);
        }
        self.spectrum_count[profile_index] = self.spectrum_count[profile_index].saturating_add(1);
        for (output, power) in self.zone_power[profile_index].iter_mut().zip(zones) {
            *output += power;
        }
    }

    fn finish(mut self) -> anyhow::Result<AnalyzedProfile> {
        self.flush_power_frame();
        if self.power_frames.is_empty() {
            anyhow::bail!("decoded track contains no samples");
        }
        let frame_count = self.power_frames.len();
        let loudness = normalize_loudness(&self.power_frames);
        let ms_per_sample = 1000.0 / self.sample_rate as f32;
        let first_center_ms = (self.fft_size / 2) as f32 * ms_per_sample;
        let hop_ms = self.fft_hop as f32 * ms_per_sample;
        let zones = [0, 1, 2, 3, 4].map(|zone| {
            let power: Vec<f32> = (0..frame_count)
                .map(|index| {
                    self.zone_power.get(index).map_or(0.0, |zones| {
                        zones[zone] / self.spectrum_count[index].max(1) as f32
                    })
                })
                .collect();
            quantize(&normalize_band(&power, &self.power_frames))
        });
        let mut hits = self.drum_hits.finish(first_center_ms, hop_ms);
        let zone_hits = self.zone_hits.finish(first_center_ms, hop_ms);
        hits.extend(fade_leakage(zone_hits, &zones, FRAME_MS as u32));
        Ok(AnalyzedProfile {
            duration_ms: ((self.total_frames as u128 * 1000) / self.sample_rate as u128) as i64,
            loudness: quantize(&loudness),
            hits: hits::pack(hits),
            bass: zones[..2].concat(),
            mid: zones[2..4].concat(),
            treble: zones[4].clone(),
        })
    }
}

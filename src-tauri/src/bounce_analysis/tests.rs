use super::normalization::quantize;
use super::{analyze_file, FeatureExtractor};

fn sine(amplitude: f32, frequency: f32, seconds: f32) -> Vec<f32> {
    let sample_rate = 48_000.0;
    (0..(seconds * sample_rate) as usize)
        .map(|index| {
            amplitude * (2.0 * std::f32::consts::PI * frequency * index as f32 / sample_rate).sin()
        })
        .collect()
}

#[test]
fn loud_sustained_section_outweighs_quiet_intro() {
    let mut extractor = FeatureExtractor::new(48_000, 1);
    extractor.push_interleaved(&sine(0.04, 220.0, 3.0));
    extractor.push_interleaved(&sine(0.75, 220.0, 3.0));
    let profile = extractor.finish().unwrap();
    let midpoint = profile.loudness.len() / 2;
    let intro = profile.loudness[..midpoint]
        .iter()
        .map(|v| *v as f32)
        .sum::<f32>()
        / midpoint as f32;
    let drop = profile.loudness[midpoint..]
        .iter()
        .map(|v| *v as f32)
        .sum::<f32>()
        / (profile.loudness.len() - midpoint) as f32;
    assert!(drop > intro + 60.0, "intro={intro}, drop={drop}");
}

#[test]
fn anti_phase_stereo_retains_loudness() {
    let mono = sine(0.5, 440.0, 1.0);
    let mut stereo = Vec::with_capacity(mono.len() * 2);
    for sample in mono {
        stereo.extend([sample, -sample]);
    }
    let mut extractor = FeatureExtractor::new(48_000, 2);
    extractor.push_interleaved(&stereo);
    let profile = extractor.finish().unwrap();
    assert!(profile.loudness.iter().any(|value| *value > 0));
}

#[test]
fn silence_is_zero_and_short_input_is_safe() {
    let mut extractor = FeatureExtractor::new(48_000, 1);
    extractor.push_interleaved(&vec![0.0; 4_800]);
    let profile = extractor.finish().unwrap();
    assert!(profile.loudness.iter().all(|value| *value == 0));
    assert!(profile.hits.is_empty());
}

/// 25 ms are not a whole number of samples at 44.1 kHz and its fractions. Rounding
/// them drifts the levels away from the hits, which then look like leakage and
/// disappear. A quarter of the rate shows it four times sooner.
#[test]
fn hits_and_levels_stay_together_when_frames_are_not_whole_samples() {
    let sample_rate = 11_025;
    let minutes = 3;
    let mut extractor = FeatureExtractor::new(sample_rate as u32, 1);
    let mut noise = 1_u32;
    for half_second in 0..minutes * 120 {
        let samples: Vec<f32> = (0..sample_rate / 2)
            .map(|index| {
                noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let seconds = (half_second * sample_rate / 2 + index) as f32 / sample_rate as f32;
                let pad = 0.1 * (2.0 * std::f32::consts::PI * 220.0 * seconds.fract()).sin();
                let burst = if index < sample_rate / 50 { 0.5 } else { 0.0 };
                pad + burst * (noise as f32 / u32::MAX as f32 - 0.5)
            })
            .collect();
        extractor.push_interleaved(&samples);
    }
    let profile = extractor.finish().unwrap();
    assert_eq!(profile.loudness.len(), minutes * 60 * 40);
    let mut per_minute = vec![0; minutes];
    for hit in profile.hits.chunks(6).filter(|hit| hit[4] == 7) {
        let time_ms = u32::from_le_bytes([hit[0], hit[1], hit[2], hit[3]]);
        per_minute[time_ms as usize / 60_000] += 1;
    }
    assert!(
        per_minute.iter().all(|count| *count >= 115),
        "{per_minute:?}"
    );
}

#[test]
fn analysis_reports_steady_progress_up_to_the_end() {
    let samples = sine(0.5, 220.0, 4.0);
    let size = samples.len() as u32 * 2;
    let mut wav = Vec::new();
    wav.extend(b"RIFF");
    wav.extend((36 + size).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16_u32.to_le_bytes());
    wav.extend([1_u16, 1].map(u16::to_le_bytes).concat());
    wav.extend([48_000_u32, 96_000].map(u32::to_le_bytes).concat());
    wav.extend([2_u16, 16].map(u16::to_le_bytes).concat());
    wav.extend(b"data");
    wav.extend(size.to_le_bytes());
    for sample in samples {
        wav.extend(((sample * 32_767.0) as i16).to_le_bytes());
    }
    let path = std::env::temp_dir().join(format!("bounce-progress-{}.wav", std::process::id()));
    std::fs::write(&path, wav).unwrap();

    let mut steps = Vec::new();
    let profile = analyze_file(&path, Some(4), |progress| steps.push(progress), || true);
    let mut without_duration = 0;
    let unknown = analyze_file(&path, None, |_| without_duration += 1, || true);
    let skipped = analyze_file(&path, Some(4), |_| {}, || false);
    std::fs::remove_file(&path).unwrap();

    assert!(profile.unwrap().is_some() && unknown.unwrap().is_some());
    assert!(skipped.unwrap().is_none());
    assert!((20..=50).contains(&steps.len()), "{steps:?}");
    assert!(steps.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(*steps.last().unwrap() > 0.95 && *steps.last().unwrap() <= 1.0);
    assert_eq!(without_duration, 0);
}

#[test]
fn quantization_stays_bounded() {
    assert_eq!(quantize(&[-1.0, 0.5, 2.0]), vec![0, 128, 255]);
}

fn mean(lane: &[u8]) -> f32 {
    lane.iter().map(|value| *value as f32).sum::<f32>() / lane.len() as f32
}

/// Sub, bass, low mids, high mids, air.
fn zones(profile: &super::AnalyzedProfile) -> Vec<&[u8]> {
    let length = profile.loudness.len();
    [&profile.bass, &profile.mid, &profile.treble]
        .into_iter()
        .flat_map(|blob| blob.chunks(length))
        .collect()
}

#[test]
fn every_frequency_lights_its_own_zone() {
    for (expected, frequency) in [55.0, 160.0, 500.0, 2_000.0, 8_000.0].iter().enumerate() {
        let mut extractor = FeatureExtractor::new(48_000, 1);
        extractor.push_interleaved(&sine(0.4, *frequency, 2.0));
        let profile = extractor.finish().unwrap();
        let zones = zones(&profile);
        assert_eq!(zones.len(), 5);
        let dominant = mean(zones[expected]);
        assert!(
            dominant > 100.0,
            "frequency={frequency}, dominant={dominant}"
        );
        for (index, lane) in zones.iter().enumerate() {
            assert_eq!(lane.len(), profile.loudness.len());
            assert!(
                index == expected || mean(lane) < dominant * 0.2,
                "frequency={frequency}, other zone={index}, mean={}",
                mean(lane)
            );
        }
    }
}

#[test]
fn right_only_and_anti_phase_audio_keep_spectral_energy() {
    for anti_phase in [false, true] {
        let mono = sine(0.4, 150.0, 1.0);
        let stereo: Vec<f32> = mono
            .iter()
            .flat_map(|value| [if anti_phase { -*value } else { 0.0 }, *value])
            .collect();
        let mut extractor = FeatureExtractor::new(48_000, 2);
        extractor.push_interleaved(&stereo);
        let profile = extractor.finish().unwrap();
        assert!(mean(zones(&profile)[1]) > 100.0);
    }
}

#[test]
fn steady_compressed_master_stays_active_and_silence_stays_dark() {
    let mut extractor = FeatureExtractor::new(48_000, 1);
    extractor.push_interleaved(&sine(0.5, 110.0, 3.0));
    extractor.push_interleaved(&vec![0.0; 48_000]);
    let profile = extractor.finish().unwrap();
    let zones = zones(&profile);
    assert!(mean(&zones[1][40..100]) > 100.0);
    let tail = profile.loudness.len() - 10;
    for lane in zones.into_iter().chain([profile.loudness.as_slice()]) {
        assert!(lane[tail..].iter().all(|value| *value == 0));
    }
}

#[test]
fn response_is_stable_across_mastering_levels() {
    let analyze = |amplitude| {
        let mut extractor = FeatureExtractor::new(48_000, 1);
        extractor.push_interleaved(&sine(amplitude, 90.0, 1.0));
        extractor.push_interleaved(&sine(amplitude * 0.2, 90.0, 1.0));
        extractor.finish().unwrap()
    };
    let loud = analyze(0.8);
    let quiet = analyze(0.008);
    for (left, right) in loud.bass.iter().zip(quiet.bass) {
        assert!((*left as i32 - right as i32).abs() <= 2);
    }
}

const KICK_TIMES: [f32; 6] = [0.5, 1.0, 1.5, 2.0, 2.5, 3.0];

/// A pitch-swept drum over a bass note that never lets go.
fn kicks_over_bass(kick: f32, bass: f32) -> Vec<f32> {
    let mut samples = sine(bass, 55.0, 4.0);
    for time in KICK_TIMES {
        let start = (time * 48_000.0) as usize;
        let mut phase = 0.0_f32;
        for index in 0..12_000 {
            let elapsed = index as f32 / 48_000.0;
            phase += (48.0 + 140.0 * (-elapsed * 35.0).exp()) / 48_000.0;
            samples[start + index] +=
                kick * (2.0 * std::f32::consts::PI * phase).sin() * (-elapsed * 11.0).exp();
        }
    }
    samples
}

/// Time in seconds, band and strength of every packed hit.
fn hits(samples: &[f32], channels: usize) -> Vec<(f32, u8, u8)> {
    let mut extractor = FeatureExtractor::new(48_000, channels);
    extractor.push_interleaved(samples);
    let packed = extractor.finish().unwrap().hits;
    packed
        .as_chunks()
        .0
        .iter()
        .map(|[a, b, c, d, band, strength]| {
            let time = u32::from_le_bytes([*a, *b, *c, *d]);
            (time as f32 / 1000.0, *band, *strength)
        })
        .collect()
}

#[test]
fn kicks_register_on_time_over_sustained_bass() {
    let found = hits(&kicks_over_bass(0.5, 0.4), 1);
    for time in KICK_TIMES {
        let strength = found
            .iter()
            .filter(|hit| hit.1 == 0 && (hit.0 - time).abs() < 0.03)
            .map(|hit| hit.2)
            .max();
        assert!(
            strength.is_some_and(|value| value > 100),
            "kick at {time}: {found:?}"
        );
    }
}

#[test]
fn hit_strength_does_not_depend_on_mastering_level() {
    let loud = hits(&kicks_over_bass(0.5, 0.4), 1);
    let quiet = hits(&kicks_over_bass(0.005, 0.004), 1);
    assert_eq!(loud.len(), quiet.len());
    for (left, right) in loud.iter().zip(&quiet) {
        assert!((left.0 - right.0).abs() <= 0.002 && left.2.abs_diff(right.2) <= 2);
    }
}

#[test]
fn vibrato_does_not_read_as_a_stream_of_hits() {
    let mut phase = 0.0_f32;
    let samples: Vec<f32> = (0..48_000 * 4)
        .map(|index| {
            let elapsed = index as f32 / 48_000.0;
            let vibrato = (2.0 * std::f32::consts::PI * 5.5 * elapsed).sin();
            phase = (phase + 330.0 * (1.0 + 0.025 * vibrato) / 48_000.0).fract();
            let harmonics = (1..8).map(|n| (2.0 * std::f32::consts::PI * phase * n as f32).sin());
            0.3 * harmonics
                .enumerate()
                .map(|(n, v)| v / (n + 1) as f32)
                .sum::<f32>()
        })
        .collect();
    let sustained = hits(&samples, 1)
        .into_iter()
        .filter(|hit| hit.0 > 0.2)
        .count();
    assert!(sustained <= 2, "{sustained} false hits");
}

#[test]
fn stereo_channels_keep_separate_spectra() {
    let stereo: Vec<f32> = sine(0.4, 150.0, 2.0)
        .into_iter()
        .zip(sine(0.4, 7_000.0, 2.0))
        .flat_map(|(left, right)| [left, right])
        .collect();
    let mut extractor = FeatureExtractor::new(48_000, 2);
    extractor.push_interleaved(&stereo);
    let profile = extractor.finish().unwrap();
    let levels: Vec<f32> = zones(&profile).into_iter().map(mean).collect();
    assert!(levels[1] > 100.0 && levels[4] > 100.0, "{levels:?}");
    assert!(levels[2] < 15.0 && levels[3] < 15.0, "{levels:?}");
}

#[test]
fn a_kick_lights_the_low_zones_and_a_hat_the_top_one() {
    let mut samples = kicks_over_bass(0.5, 0.0);
    let mut noise = 1_u32;
    for time in KICK_TIMES {
        let start = ((time + 0.25) * 48_000.0) as usize;
        let mut last = 0.0;
        for index in 0..2_400 {
            noise = noise.wrapping_mul(48_271) % 2_147_483_647;
            let value = noise as f32 / 1_073_741_823.5 - 1.0;
            let decay = (-(index as f32) / 600.0).exp();
            samples[start + index] += 0.2 * (value - last) * decay;
            last = value;
        }
    }
    let found = hits(&samples, 1);
    let lit = |time: f32, zone: u8| {
        found
            .iter()
            .any(|hit| hit.1 == 3 + zone && (hit.0 - time).abs() < 0.04 && hit.2 > 80)
    };
    for time in KICK_TIMES {
        assert!(lit(time, 0) && lit(time, 1), "kick at {time}: {found:?}");
        assert!(lit(time + 0.25, 4), "hat after {time}: {found:?}");
        assert!(!lit(time + 0.25, 0), "hat after {time}: {found:?}");
    }
}

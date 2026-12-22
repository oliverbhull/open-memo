// The existing CPAL callback feeds a bounded queue. All gating, conversion and
// protocol output run off the audio threads.
#[path = "system_audio.rs"]
mod system_audio;
use crate::transcription_engine::StreamingResampler;
#[cfg(not(test))]
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};
use std::{
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};

use std::sync::atomic::{AtomicBool, Ordering};
static PREVIEWS: AtomicBool = AtomicBool::new(true);
pub fn set_previews(enabled: bool) {
    PREVIEWS.store(enabled, Ordering::Relaxed);
}

#[derive(Default)]
struct Meter {
    silent_ticks: u64,
}
impl Meter {
    fn should_send(&mut self, mic: f32, system: f32) -> bool {
        // Keep a second of silence for decay/calibration, then a 1 Hz heartbeat.
        if mic > 0.0 || system > 0.0 {
            self.silent_ticks = 0;
        } else {
            self.silent_ticks += 1;
        }
        self.silent_ticks <= 25 || self.silent_ticks % 25 == 0
    }
}

static OVERFLOW: AtomicBool = AtomicBool::new(false);
type Frame = (bool, Vec<i16>, u32);
static MIC: Mutex<Option<mpsc::SyncSender<Frame>>> = Mutex::new(None);
static SESSION: Mutex<Option<(mpsc::Sender<()>, thread::JoinHandle<()>)>> = Mutex::new(None);

pub fn submit(samples: &[i16], rate: u32) {
    if let Ok(slot) = MIC.try_lock() {
        if let Some(tx) = slot.as_ref() {
            if tx.try_send((false, samples.to_vec(), rate)).is_err() {
                OVERFLOW.store(true, Ordering::Release);
            }
        }
    }
}
fn emit(event: serde_json::Value) {
    println!("CAPTURE_EVENT:{}", event);
}
pub fn start(mic: bool, system: bool) {
    let mut slot = SESSION.lock().unwrap();
    if slot.is_some() {
        return;
    }
    OVERFLOW.store(false, Ordering::Release);
    let (tx, rx) = mpsc::sync_channel::<Frame>(256);
    let (halt, stop) = mpsc::channel();
    if mic {
        *MIC.lock().unwrap() = Some(tx.clone());
    }
    let handle = thread::spawn(move || {
        let (notify, status) = mpsc::channel();
        let (end, tap_stop) = mpsc::channel();
        let tap = if system {
            Some(thread::spawn(move || {
                system_audio::run(tap_stop, notify, move |data, rate| {
                    if tx.try_send((true, data.to_vec(), rate)).is_err() {
                        OVERFLOW.store(true, Ordering::Release);
                    }
                })
            }))
        } else {
            emit(json!({"type":"ready"}));
            None
        };
        let mut gates = [Gate::new(false), Gate::new(true)];
        let interval = Duration::from_millis(40);
        let mut meter = Meter::default();
        let mut tick = Instant::now() + interval;
        while stop.try_recv().is_err() {
            if OVERFLOW.load(Ordering::Acquire) {
                emit(
                    json!({"type":"error","message":"Audio queue overflow. Some speech could not be saved."}),
                );
                break;
            }
            if system {
                match status.try_recv() {
                    Ok(Ok(())) => emit(json!({"type":"ready"})),
                    Ok(Err(message)) => {
                        emit(json!({"type":"error","message":message}));
                        break;
                    }
                    Err(mpsc::TryRecvError::Disconnected) => {
                        emit(json!({"type":"error","message":"System audio stopped."}));
                        break;
                    }
                    _ => {}
                }
            }
            let now = Instant::now();
            if now >= tick {
                gates[1].flush_if_idle(now);
                let (mic, system) = (gates[0].level(), gates[1].level());
                if meter.should_send(mic, system) {
                    emit(json!({"type":"levels","mic":mic,"system":system}));
                }
                tick = now + interval;
            }
            match rx.recv_timeout(tick.saturating_duration_since(now)) {
                Ok((source, data, rate)) => gates[source as usize].push(&data, rate),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    thread::sleep(Duration::from_millis(20))
                }
                _ => {}
            }
        }
        let _ = end.send(());
        if let Some(tap) = tap {
            let _ = tap.join();
        }
        for (source, data, rate) in rx.try_iter() {
            gates[source as usize].push(&data, rate);
        }
        for gate in &mut gates {
            gate.flush();
        }
    });
    *slot = Some((halt, handle));
}
pub fn stop() {
    *MIC.lock().unwrap() = None;
    if let Some((halt, handle)) = SESSION.lock().unwrap().take() {
        let _ = halt.send(());
        let _ = handle.join();
    }
    emit(json!({"type":"stopped"}));
}

struct Gate {
    system: bool,
    rate: u32,
    converter: StreamingResampler,
    samples: Vec<i16>,
    silence: usize,
    active: bool,
    peak: f32,
    started_at: u64,
    next_preview: usize,
    #[cfg(test)]
    previews: Vec<(u64, usize)>,
    last_system_frame: Option<Instant>,
    #[cfg(test)]
    emitted: Vec<Vec<i16>>,
}
impl Gate {
    fn new(system: bool) -> Self {
        Self {
            system,
            rate: 16000,
            converter: StreamingResampler::new(16000, 16000),
            samples: vec![],
            silence: 0,
            active: false,
            peak: 0.0,
            started_at: 0,
            next_preview: 16000,
            #[cfg(test)]
            previews: vec![],
            last_system_frame: None,
            #[cfg(test)]
            emitted: vec![],
        }
    }
    fn push(&mut self, pcm: &[i16], rate: u32) {
        self.push_with_previews(pcm, rate, PREVIEWS.load(Ordering::Relaxed));
    }
    fn push_with_previews(&mut self, pcm: &[i16], rate: u32, previews: bool) {
        if rate == 0 || pcm.is_empty() {
            return;
        }
        if self.system {
            self.last_system_frame = Some(Instant::now());
        }
        if rate != self.rate {
            self.converter = StreamingResampler::new(rate, 16000);
            self.rate = rate;
        }
        let data = self.converter.push(pcm, false);
        for frame in data.chunks(320) {
            self.samples.extend_from_slice(frame);
            let rms = crate::compute_rms(frame);
            self.peak = self.peak.max(rms);
            if rms > if self.system { 55.0 } else { 220.0 } {
                if !self.active {
                    self.started_at = (SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as u64)
                        .saturating_sub((self.samples.len() / 16) as u64);
                    self.next_preview = self.samples.len() - frame.len() + 16000;
                }
                self.active = true;
                self.silence = 0;
            } else {
                self.silence += frame.len();
            }
            if !self.active {
                let excess = self.samples.len().saturating_sub(4800);
                self.samples.drain(..excess);
            } else if self.silence >= 12800 {
                self.flush();
            } else if self.samples.len() >= 92_800 {
                // At 5.8s split at the quietest 20ms window between 5 and
                // 5.6s. Keep at least 200ms, enough for even an immediate stop.
                let index = self.samples[80_000..89_600]
                    .chunks_exact(320)
                    .enumerate()
                    .min_by(|(_, a), (_, b)| {
                        crate::compute_rms(a).total_cmp(&crate::compute_rms(b))
                    })
                    .unwrap()
                    .0;
                self.send_prefix(80_000 + index * 320 + 160);
                self.silence = self.silence.min(self.samples.len());
            } else if self.samples.len() >= self.next_preview {
                if previews {
                    self.snapshot(self.samples.len(), true);
                }
                self.next_preview += 20000;
            }
        }
    }
    // Capture's WaveformInput.meterLevel curve. The renderer owns decay.
    fn level(&mut self) -> f32 {
        let rms = std::mem::take(&mut self.peak);
        ((rms - 150.0) / 4350.0).clamp(0.0, 1.0).powf(0.7)
    }

    fn flush_if_idle(&mut self, now: Instant) {
        if self
            .last_system_frame
            .is_some_and(|last| now.duration_since(last) >= Duration::from_millis(800))
        {
            self.flush();
            self.last_system_frame = None;
        }
    }

    fn snapshot(&mut self, count: usize, preview: bool) {
        #[cfg(test)]
        if preview {
            self.previews.push((self.started_at, count));
        } else {
            self.emitted.push(self.samples[..count].to_vec());
        }
        #[cfg(not(test))]
        {
            let (app, title) = if preview {
                (String::new(), String::new())
            } else {
                crate::app_detection::get_application_context()
            };
            let bytes: Vec<u8> = self.samples[..count]
                .iter()
                .flat_map(|s| s.to_le_bytes())
                .collect();
            emit(
                json!({"type":if preview{"preview"}else{"utterance"},"source":if self.system{"system"}else{"mic"},"pcm":STANDARD.encode(bytes),"startedAt":self.started_at,"app":app,"title":title}),
            );
        }
    }

    fn send_prefix(&mut self, count: usize) {
        self.snapshot(count, false);
        self.samples.drain(..count);
        self.started_at += (count / 16) as u64;
        self.next_preview = 16000;
    }

    fn flush(&mut self) {
        if self.system {
            self.samples.extend(self.converter.push(&[], true));
        }
        if self.active && self.samples.len() >= 1600 {
            self.send_prefix(self.samples.len());
        }
        self.samples.clear();
        self.active = false;
        self.silence = 0;
    }
}
#[test]
fn silence_is_bounded_and_sources_are_independent() {
    let mut mic = Gate::new(false);
    mic.push(&[0; 48000], 48000);
    assert!(mic.samples.len() <= 4800 && !mic.active);
    mic.push(&[100; 320], 16000);
    assert!(!mic.active);
    let mut system = Gate::new(true);
    system.push(&[100; 320], 16000);
    assert!(system.active);
}

#[test]
fn levels_are_independent_bounded_and_decay_without_callbacks() {
    let mut mic = Gate::new(false);
    let mut system = Gate::new(true);
    mic.push(&[i16::MIN; 320], 16000);
    mic.push(&[0; 320], 16000);
    assert_eq!(mic.level(), 1.0);
    assert_eq!(system.level(), 0.0);
    system.push(&[1000; 320], 16000);
    let level = system.level();
    assert!((level - (850.0_f32 / 4350.0).powf(0.7)).abs() < 1e-5);
    assert!(system.level() < level);
    for _ in 0..25 {
        mic.level();
    }
    assert_eq!(mic.level(), 0.0);
}

#[test]
fn continuous_system_audio_splits_at_quiet_window_and_preserves_tail() {
    let mut gate = Gate::new(true);
    let mut pcm: Vec<i16> = (0..300_000).map(|i| 900 + (i % 321) as i16).collect();
    pcm[83_200..83_520].fill(100);
    gate.push(&pcm[..92_799], 16_000);
    assert!(gate.emitted.is_empty());
    gate.push(&pcm[92_799..92_800], 16_000);
    assert_eq!(gate.emitted[0].len(), 83_360);
    for part in pcm[92_800..].chunks(471) {
        gate.push(part, 16_000);
    }
    gate.flush();
    assert_eq!(gate.emitted.len(), 4);
    assert_eq!(gate.emitted.concat(), pcm);
}

#[test]
fn only_system_flushes_after_callback_gap() {
    let mut gate = Gate::new(true);
    let pcm = vec![880; 9600];
    gate.push(&pcm, 16_000);
    let last = gate.last_system_frame.unwrap();
    gate.flush_if_idle(last + Duration::from_millis(799));
    assert!(gate.emitted.is_empty());
    gate.flush_if_idle(last + Duration::from_millis(800));
    gate.flush_if_idle(last + Duration::from_secs(2));
    assert_eq!(gate.emitted, vec![pcm]);
    let mut mic = Gate::new(false);
    mic.push(&vec![880; 48_000], 16_000);
    mic.flush_if_idle(Instant::now() + Duration::from_secs(2));
    assert!(mic.emitted.is_empty());
}

#[test]
fn rolling_previews_share_segment_start_and_never_consume_samples() {
    for system in [true, false] {
        let mut gate = Gate::new(system);
        let pcm = vec![880; 110_000];
        gate.push(&pcm[..15999], 16000);
        assert!(gate.previews.is_empty());
        let start = gate.started_at;
        gate.push(&pcm[15999..], 16000);
        assert_eq!(gate.previews.len(), 5);
        for (i, &(time, count)) in gate.previews[..4].iter().enumerate() {
            assert_eq!(time, start);
            assert!((16000 + i * 20000..16320 + i * 20000).contains(&count));
        }
        assert!(gate.previews[4].0 > start);
        gate.flush();
        assert_eq!(gate.emitted.concat(), pcm);
    }
}

#[test]
fn hidden_previews_skip_snapshots_without_moving_deadlines_or_finals() {
    for system in [true, false] {
        let mut hidden = Gate::new(system);
        let mut visible = Gate::new(system);
        let pcm = vec![880; 110_000];
        for gate in [&mut hidden, &mut visible] {
            gate.push_with_previews(&pcm[..32_000], 16000, false);
            assert!(gate.previews.is_empty());
            assert_eq!(gate.next_preview, 36_000);
        }
        hidden.push_with_previews(&pcm[32_000..], 16000, false);
        visible.push_with_previews(&pcm[32_000..], 16000, true);
        assert!(hidden.previews.is_empty());
        assert!((36_000..36_320).contains(&visible.previews[0].1));
        hidden.flush();
        visible.flush();
        assert_eq!(hidden.emitted, visible.emitted);
        assert_eq!(hidden.emitted.concat(), pcm);
    }
}

#[test]
fn quiet_meter_sends_tail_then_heartbeat_and_resumes_on_either_source() {
    let mut meter = Meter::default();
    for (mic, system) in [(0.1, 0.0), (0.0, 0.1)] {
        for tick in 1..=76 {
            assert_eq!(
                meter.should_send(0.0, 0.0),
                tick <= 25 || tick == 50 || tick == 75
            );
        }
        assert!(meter.should_send(mic, system));
    }
}

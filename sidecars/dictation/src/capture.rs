// The existing CPAL callback feeds a bounded queue. All gating, conversion and
// protocol output run off the audio threads.
#[path = "system_audio.rs"]
mod system_audio;
use crate::transcription_engine::StreamingResampler;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::{
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use std::sync::atomic::{AtomicBool, Ordering};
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
                emit(json!({"type":"levels","mic":gates[0].level(),"system":gates[1].level()}));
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
    displayed: f32,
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
            displayed: 0.0,
        }
    }
    fn push(&mut self, pcm: &[i16], rate: u32) {
        if rate == 0 || pcm.is_empty() {
            return;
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
                self.active = true;
                self.silence = 0;
            } else {
                self.silence += frame.len();
            }
            if !self.active {
                let excess = self.samples.len().saturating_sub(4800);
                self.samples.drain(..excess);
            } else if self.silence >= 12800 || self.samples.len() >= 320000 {
                self.flush();
            }
        }
    }
    // Log-scale the strongest frame since the previous tick. Decay even
    // when a device suspends callbacks entirely during silence.
    fn level(&mut self) -> f32 {
        let normalized = ((self.peak / 32.0).max(1.0).log10() / 3.0).min(1.0);
        self.peak = 0.0;
        self.displayed = normalized.max(self.displayed * 0.75);
        if self.displayed < 0.001 {
            self.displayed = 0.0;
        }
        self.displayed
    }

    fn flush(&mut self) {
        if self.active && self.samples.len() >= 1600 {
            let (app, title) = crate::app_detection::get_application_context();
            let started = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .saturating_sub((self.samples.len() / 16) as u128);
            let bytes: Vec<u8> = self.samples.iter().flat_map(|s| s.to_le_bytes()).collect();
            emit(
                json!({"type":"utterance","source":if self.system{"system"}else{"mic"},"pcm":STANDARD.encode(bytes),"startedAt":started as u64,"app":app,"title":title}),
            );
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
    assert!(level > 0.0 && level < 1.0);
    assert!(system.level() < level);
    for _ in 0..25 {
        mic.level();
    }
    assert_eq!(mic.level(), 0.0);
}

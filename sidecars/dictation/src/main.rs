//! Memo-owned native dictation sidecar.
//!
//! It owns microphone capture, trigger handling, and transcription.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use rdev::{listen, Event, EventType, Key};
use serde_json::json;
use std::collections::VecDeque;
use std::sync::mpsc;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::Instant;
mod recording_hotkey;
use recording_hotkey::{parse_shortcut, ShortcutListener, ShortcutAction};
mod app_detection;
mod audio_levels;
#[cfg(target_os = "macos")]
mod capture;
#[cfg(target_os = "macos")]
mod notch_geometry;
use audio_levels::calculate_speech_audio_levels;
mod parent_watchdog;
mod transcription_engine;
mod nemotron_engine;
mod whisper_engine;
mod windows_commands;
use transcription_engine::TranscriptionEngine;
static NEXT_RECORDING_ID: AtomicU64 = AtomicU64::new(1);

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn CGPreflightListenEventAccess() -> bool;
    fn CGRequestListenEventAccess() -> bool;
    fn CGEventSourceKeyState(state_id: i32, key: u16) -> bool;
}

/// When stdout is a pipe (Electron), Rust uses a block buffer — lines can sit until the buffer fills.
/// Flush so the UI overlay sees recording / stopped state immediately.
macro_rules! println_ui_flush {
    ($($arg:tt)*) => {{
        println!($($arg)*);
        let _ = std::io::Write::flush(&mut std::io::stdout());
    }};
}

#[cfg(target_os = "macos")]
fn require_input_monitoring() -> Result<(), Box<dyn std::error::Error>> {
    let authorized =
        unsafe { CGPreflightListenEventAccess() } || unsafe { CGRequestListenEventAccess() };
    if authorized {
        println_ui_flush!("HOTKEY_READY");
        Ok(())
    } else {
        println_ui_flush!("HOTKEY_PERMISSION_REQUIRED");
        Err("Input Monitoring permission is required for the dictation hotkey".into())
    }
}

#[cfg(target_os = "macos")]
fn input_monitoring_authorized(request: bool) -> bool {
    (unsafe { CGPreflightListenEventAccess() })
        || request && unsafe { CGRequestListenEventAccess() }
}

#[cfg(not(target_os = "macos"))]
fn input_monitoring_authorized(_request: bool) -> bool {
    true
}

#[cfg(not(target_os = "macos"))]
fn require_input_monitoring() -> Result<(), Box<dyn std::error::Error>> {
    println_ui_flush!("HOTKEY_READY");
    Ok(())
}

/// Fn/Globe's macOS flags events can be duplicated or accompanied by system
/// keys during a quick double tap. Read its physical HID state independently,
/// preserving every sampled edge while recording/model work happens elsewhere.
fn listen_shortcut_keys(mut callback: impl FnMut(Key, bool, Instant) + Send + 'static) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<Result<(Key, bool, Instant), String>>();
    let stopped = Arc::new(AtomicBool::new(false));
    #[cfg(target_os = "macos")]
    {
        let tx = tx.clone(); let stopped = stopped.clone();
        std::thread::spawn(move || {
            let keys = [(Key::Function, 0x3f), (Key::ControlLeft, 0x3b), (Key::ControlRight, 0x3e),
                (Key::Alt, 0x3a), (Key::AltGr, 0x3d), (Key::ShiftLeft, 0x38), (Key::ShiftRight, 0x3c),
                (Key::MetaLeft, 0x37), (Key::MetaRight, 0x36)];
            let mut previous = keys.map(|(_, code)| unsafe { CGEventSourceKeyState(1, code) });
            while !stopped.load(Ordering::Acquire) {
                for (index, (key, code)) in keys.iter().enumerate() {
                    let down = unsafe { CGEventSourceKeyState(1, *code) };
                    if down != previous[index] {
                        previous[index] = down;
                        if tx.send(Ok((*key, down, Instant::now()))).is_err() { return; }
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        });
    }
    std::thread::spawn(move || {
        let events = tx.clone();
        let result = listen(move |event: Event| {
            let (key, down) = match event.event_type {
                EventType::KeyPress(key) => (key, true),
                EventType::KeyRelease(key) => (key, false),
                _ => return,
            };
            #[cfg(target_os = "macos")]
            if matches!(key, Key::Function | Key::ControlLeft | Key::ControlRight | Key::Alt | Key::AltGr
                | Key::ShiftLeft | Key::ShiftRight | Key::MetaLeft | Key::MetaRight) { return; }
            // Modifier authority is physical HID, so synthetic paste chords
            // cannot disarm a simultaneous Fn gesture.
            let _ = events.send(Ok((key, down, Instant::now())));
        });
        if let Err(error) = result { let _ = tx.send(Err(format!("{:?}", error))); }
    });
    for event in rx {
        match event {
            Ok((key, down, at)) => callback(key, down, at),
            Err(error) => { stopped.store(true, Ordering::Release); return Err(error); }
        }
    }
    stopped.store(true, Ordering::Release);
    Err("Keyboard monitor closed".into())
}

/// Minimum interval between `AUDIO_LEVELS:` lines (ms). `0` = no throttle (emit every callback / decoded frame).
/// Set `MEMO_AUDIO_LEVELS_INTERVAL_MS` (e.g. `33` for ~30 fps) if stdout/IPC cannot keep up.
static MEMO_AUDIO_LEVELS_INTERVAL_MS: std::sync::OnceLock<u64> = std::sync::OnceLock::new();

fn memo_audio_levels_interval_ms() -> u64 {
    *MEMO_AUDIO_LEVELS_INTERVAL_MS.get_or_init(|| {
        std::env::var("MEMO_AUDIO_LEVELS_INTERVAL_MS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    })
}

fn should_emit_audio_levels_throttled(last_sent: &mut Option<Instant>, interval_ms: u64) -> bool {
    if interval_ms == 0 {
        return true;
    }
    let now = Instant::now();
    match last_sent {
        None => {
            *last_sent = Some(now);
            true
        }
        Some(prev) if now.duration_since(*prev).as_millis() >= u128::from(interval_ms) => {
            *last_sent = Some(now);
            true
        }
        Some(_) => false,
    }
}

/// Strip common hallucinated sign-offs from the end of a transcript.
const SIGN_OFF_PHRASES: &[&str] = &[
    "thank you",
    "thanks",
    "thanks for watching",
    "bye",
    "goodbye",
];

/// Strip trailing sign-off phrases (e.g. "Thank you.", "Bye", "Thanks for watching") from transcript.
fn strip_trailing_signoffs(text: &str) -> String {
    let mut out = text.trim().to_string();
    if out.is_empty() {
        return out;
    }
    loop {
        let prev_len = out.len();
        let out_trimmed =
            out.trim_end_matches(|c: char| c == '.' || c == ',' || c == ' ' || c == '!');
        let out_lower = out_trimmed.to_lowercase();
        for phrase in SIGN_OFF_PHRASES {
            if out_lower.ends_with(phrase) {
                let n = out_trimmed.chars().count();
                let p_len = phrase.chars().count();
                if n >= p_len {
                    let cut = n - p_len;
                    out = out_trimmed.chars().take(cut).collect::<String>();
                    out = out
                        .trim_end_matches(|c: char| c == ' ' || c == '.' || c == ',')
                        .to_string();
                    break;
                }
            }
        }
        if out.len() == prev_len {
            break;
        }
    }
    out.trim_end_matches(|c: char| c == ' ' || c == ',')
        .to_string()
}

/// Strip trailing period from short final phrase (<4 words).
/// Internal sentence-ending punctuation is always preserved to maintain readability.
fn strip_periods_from_short_phrases(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let last_char = trimmed.chars().last().unwrap();
    if last_char != '.' && last_char != '!' && last_char != '?' {
        return trimmed.to_string();
    }

    let without_final = &trimmed[..trimmed.len() - last_char.len_utf8()];
    let last_delim = without_final.rfind(|c: char| c == '.' || c == '!' || c == '?');
    let last_sentence = match last_delim {
        Some(pos) => &without_final[pos + 1..],
        None => without_final,
    };
    let word_count = last_sentence.trim().split_whitespace().count();
    if word_count < 4 {
        return without_final.to_string();
    }

    trimmed.to_string()
}

/// Strip leading dash and following space(s) from transcript (e.g. bullet-style "- Can you...").
fn strip_leading_dash_space(text: &str) -> String {
    let s = text.trim();
    if s.starts_with('-') {
        s[1..].trim_start().to_string()
    } else {
        s.to_string()
    }
}

/// Punctuation-only output is a no-speech artifact, not a transcript.
fn has_meaningful_transcript(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

/// Join streaming transcription segments with proper sentence boundaries.
/// Ensures each non-final segment ends with punctuation so sentences don't run together.
fn join_segments(parts: &[String]) -> String {
    if parts.is_empty() {
        return String::new();
    }
    if parts.len() == 1 {
        return parts[0].clone();
    }

    let mut result = String::new();
    for (i, part) in parts.iter().enumerate() {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !result.is_empty() {
            result.push(' ');
        }
        result.push_str(trimmed);
        if i < parts.len() - 1 {
            let last = trimmed.chars().last().unwrap_or(' ');
            if last != '.' && last != '!' && last != '?' && last != ',' {
                result.push('.');
            }
        }
    }
    result
}

// Default trigger key (can be overridden via --hotkey argument)
const DEFAULT_TRIGGER_KEY: Key = Key::Function;

/// Resolve input device: "default", numeric index, or substring name match (e.g. "AirPods", "External Microphone").
fn find_input_device_by_spec(host: &cpal::Host, spec: &str) -> Option<cpal::Device> {
    let spec = spec.trim();
    if spec.is_empty() || spec.eq_ignore_ascii_case("default") {
        return host.default_input_device();
    }
    let devices: Vec<cpal::Device> = match host.input_devices() {
        Ok(iter) => iter.collect(),
        Err(_) => return None,
    };
    if let Ok(idx) = spec.parse::<usize>() {
        if idx < devices.len() {
            return Some(devices[idx].clone());
        }
        return None;
    }
    let spec_lower = spec.to_lowercase();
    for dev in &devices {
        if let Ok(name) = dev.name() {
            if name.to_lowercase().contains(&spec_lower) {
                return Some(dev.clone());
            }
        }
    }
    None
}

/// Prefer mono input and the highest sample rate up to 48 kHz (better quality when the device allows it).
fn best_input_config(
    device: &cpal::Device,
) -> Result<cpal::SupportedStreamConfig, Box<dyn std::error::Error>> {
    use cpal::SampleRate;
    let default = device.default_input_config()?;
    let Ok(configs) = device.supported_input_configs() else {
        return Ok(default);
    };
    let candidates: Vec<cpal::SupportedStreamConfigRange> = configs.collect();
    if candidates.is_empty() {
        return Ok(default);
    }
    let pick_mono = candidates
        .iter()
        .filter(|c| c.channels() == 1)
        .max_by_key(|c| c.max_sample_rate().0);
    let pick_any = candidates.iter().max_by_key(|c| c.max_sample_rate().0);
    let range = pick_mono.or(pick_any).unwrap_or(&candidates[0]);
    let max_sr = range.max_sample_rate().0;
    let min_sr = range.min_sample_rate().0;
    let target = max_sr.min(48_000).max(min_sr);
    Ok(range.with_sample_rate(SampleRate(target)))
}

fn extend_buffer_mono_i16(buf: &mut Vec<i16>, data: &[i16], channels: usize) {
    match channels {
        1 => buf.extend_from_slice(data),
        n if n > 1 => {
            for frame in data.chunks_exact(n) {
                let sum: i32 = frame.iter().map(|&s| s as i32).sum();
                buf.push((sum / n as i32) as i16);
            }
        }
        _ => {}
    }
}

fn extend_buffer_mono_f32(buf: &mut Vec<i16>, data: &[f32], channels: usize) {
    match channels {
        1 => {
            for &s in data {
                buf.push((s.clamp(-1.0, 1.0) * 32767.0) as i16);
            }
        }
        n if n > 1 => {
            for frame in data.chunks_exact(n) {
                let mut acc = 0.0f32;
                for &s in frame {
                    acc += s.clamp(-1.0, 1.0);
                }
                buf.push(((acc / n as f32) * 32767.0) as i16);
            }
        }
        _ => {}
    }
}

fn extend_buffer_mono_u16(buf: &mut Vec<i16>, data: &[u16], channels: usize) {
    match channels {
        1 => {
            for &s in data {
                buf.push(((s as i32) - 32768) as i16);
            }
        }
        n if n > 1 => {
            for frame in data.chunks_exact(n) {
                let sum: i32 = frame.iter().map(|&s| (s as i32) - 32768).sum();
                buf.push((sum / n as i32) as i16);
            }
        }
        _ => {}
    }
}

fn audio_levels_interleaved_i16(data: &[i16], ch: usize, sample_rate: u32) -> Vec<f32> {
    if ch <= 1 {
        return calculate_speech_audio_levels(data, sample_rate);
    }
    let mono: Vec<i16> = data
        .chunks_exact(ch)
        .map(|frame| {
            let s: i32 = frame.iter().map(|&x| x as i32).sum();
            (s / ch as i32) as i16
        })
        .collect();
    calculate_speech_audio_levels(&mono, sample_rate)
}

fn audio_levels_interleaved_f32(data: &[f32], ch: usize, sample_rate: u32) -> Vec<f32> {
    if ch <= 1 {
        let mono: Vec<i16> = data
            .iter()
            .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0) as i16)
            .collect();
        return calculate_speech_audio_levels(&mono, sample_rate);
    }
    let mono: Vec<i16> = data
        .chunks_exact(ch)
        .map(|frame| {
            let acc: f32 = frame.iter().map(|&s| s.clamp(-1.0, 1.0)).sum::<f32>() / ch as f32;
            (acc * 32767.0) as i16
        })
        .collect();
    calculate_speech_audio_levels(&mono, sample_rate)
}

fn audio_levels_interleaved_u16(data: &[u16], ch: usize, sample_rate: u32) -> Vec<f32> {
    if ch <= 1 {
        let mono: Vec<i16> = data.iter().map(|&s| ((s as i32) - 32768) as i16).collect();
        return calculate_speech_audio_levels(&mono, sample_rate);
    }
    let mono: Vec<i16> = data
        .chunks_exact(ch)
        .map(|frame| {
            let s: i32 = frame.iter().map(|&x| (x as i32) - 32768).sum();
            (s / ch as i32) as i16
        })
        .collect();
    calculate_speech_audio_levels(&mono, sample_rate)
}

// Message types for the channel
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TriggerSource {
    Manual,
    Glass,
    Vad,
    Lock,
}

// A callback commits its whole frame under the same lock used to enqueue
// ambient boundaries. Release cannot take the buffer halfway through a frame.
fn route_mic_frame(trigger: &Mutex<Option<TriggerSource>>, buffer: &Mutex<Vec<i16>>,
                   samples: &[i16], _rate: u32) -> bool {
    let owner = trigger.lock().unwrap();
    #[cfg(target_os = "macos")]
    capture::submit(samples, _rate);
    if owner.is_some() {
        buffer.lock().unwrap().extend_from_slice(samples);
    }
    owner.is_some()
}

#[derive(Debug, Clone, Copy)]
enum KeyEvent {
    StartRecording(TriggerSource),
    StopRecording(TriggerSource),
    ToggleLock,
    CancelGlass,
    CancelTap,
    OpenApp,
}

fn start_worker_live_feeder(
    engine: Arc<Mutex<TranscriptionEngine>>,
    audio_buffer: Arc<Mutex<Vec<i16>>>,
    active: Arc<AtomicBool>,
    handle: Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
) {
    if !engine.lock().unwrap().is_worker_backend() {
        return;
    }

    active.store(false, Ordering::Release);
    if let Some(previous) = handle.lock().unwrap().take() {
        let _ = previous.join();
    }

    if let Err(error) = engine.lock().unwrap().begin_live_stream() {
        eprintln!("worker stream start failed: {error}");
        return;
    }

    active.store(true, Ordering::Release);
    let active_for_thread = active.clone();
    let join_handle = std::thread::spawn(move || {
        let mut cursor = 0usize;
        while active_for_thread.load(Ordering::Acquire) {
            std::thread::sleep(std::time::Duration::from_millis(40));
            let chunk = {
                let buffer = audio_buffer.lock().unwrap();
                let end = buffer.len();
                let chunk = if end > cursor {
                    buffer[cursor..end].to_vec()
                } else {
                    Vec::new()
                };
                cursor = end;
                chunk
            };
            if !chunk.is_empty() {
                if let Err(error) = engine.lock().unwrap().feed_live_audio(&chunk) {
                    eprintln!("worker live audio failed: {error}");
                    active_for_thread.store(false, Ordering::Release);
                    break;
                }
            }
        }
    });
    *handle.lock().unwrap() = Some(join_handle);
}

fn stop_worker_live_feeder(
    active: &Arc<AtomicBool>,
    handle: &Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
) {
    active.store(false, Ordering::Release);
    if let Some(join_handle) = handle.lock().unwrap().take() {
        let _ = join_handle.join();
    }
}

fn emit_saved_audio(samples: &[i16], sample_rate: u32) {
    let enabled = std::env::var("MEMO_EMIT_AUDIO")
        .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if !enabled || samples.is_empty() {
        return;
    }

    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let channels = 1u16;
    let bits_per_sample = 16u16;
    let pcm_data_len = samples.len() * 2;
    let mut wav_data = Vec::with_capacity(44 + pcm_data_len);
    wav_data.extend_from_slice(b"RIFF");
    wav_data.extend_from_slice(&(36u32 + pcm_data_len as u32).to_le_bytes());
    wav_data.extend_from_slice(b"WAVEfmt ");
    wav_data.extend_from_slice(&16u32.to_le_bytes());
    wav_data.extend_from_slice(&1u16.to_le_bytes());
    wav_data.extend_from_slice(&channels.to_le_bytes());
    wav_data.extend_from_slice(&sample_rate.to_le_bytes());
    wav_data.extend_from_slice(
        &(sample_rate * channels as u32 * (bits_per_sample as u32 / 8)).to_le_bytes(),
    );
    wav_data.extend_from_slice(&(channels * (bits_per_sample / 8)).to_le_bytes());
    wav_data.extend_from_slice(&bits_per_sample.to_le_bytes());
    wav_data.extend_from_slice(b"data");
    wav_data.extend_from_slice(&(pcm_data_len as u32).to_le_bytes());
    for sample in samples {
        wav_data.extend_from_slice(&sample.to_le_bytes());
    }

    println!(
        "AUDIO_DURATION:{:.2}",
        pcm_data_len as f32 / 2.0 / sample_rate as f32
    );
    println!("AUDIO_WAV:{}", STANDARD.encode(wav_data));
}

/// Compute RMS (root mean square) of i16 samples for VAD.
fn compute_rms(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_squares: i64 = samples.iter().map(|&s| (s as i64).pow(2)).sum();
    (sum_squares as f32 / samples.len() as f32).sqrt()
}

// Calculate the rate of increase in realtime factor per second of audio
fn calculate_rate_of_increase(history: &[(f32, f32)]) -> Option<f32> {
    if history.len() < 2 {
        return None;
    }

    // Simple linear regression: calculate slope (rate of increase)
    let n = history.len() as f32;
    let sum_x: f32 = history.iter().map(|(x, _)| x).sum();
    let sum_y: f32 = history.iter().map(|(_, y)| y).sum();
    let sum_xy: f32 = history.iter().map(|(x, y)| x * y).sum();
    let sum_x2: f32 = history.iter().map(|(x, _)| x * x).sum();

    let denominator = n * sum_x2 - sum_x * sum_x;
    if denominator.abs() < 1e-6 {
        return None;
    }

    let slope = (n * sum_xy - sum_x * sum_y) / denominator;
    Some(slope)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if windows_commands::run()? { return Ok(()); }
    #[cfg(target_os = "macos")]
    if std::env::args().any(|arg| arg == "--notch-geometry") {
        notch_geometry::print_insets();
        return Ok(());
    }
    parent_watchdog::start();

    // Permission probes intentionally exit before microphone/model startup so
    // onboarding can request and verify the global hotkey capability directly.
    if std::env::args().any(|argument| argument == "--check-input-monitoring") {
        if input_monitoring_authorized(false) {
            println_ui_flush!("HOTKEY_READY");
            return Ok(());
        }
        println_ui_flush!("HOTKEY_PERMISSION_REQUIRED");
        std::process::exit(2);
    }
    if std::env::args().any(|argument| argument == "--request-input-monitoring") {
        if input_monitoring_authorized(true) {
            println_ui_flush!("HOTKEY_READY");
            return Ok(());
        }
        println_ui_flush!("HOTKEY_PERMISSION_REQUIRED");
        std::process::exit(2);
    }

    // Parse the configured hotkey.
    let args: Vec<String> = std::env::args().collect();
    let mut trigger_keys = vec![DEFAULT_TRIGGER_KEY];
    let mut lock_keys = vec![Key::Function, Key::ControlLeft];

    for i in 0..args.len() {
        if args[i] == "--hotkey" && i + 1 < args.len() {
            if let Some(keys) = parse_shortcut(&args[i + 1]) {
                trigger_keys = keys;
                println!("Using hotkey: {:?}", trigger_keys);
            } else {
                eprintln!(
                    "Warning: Unknown hotkey '{}', using default (Function)",
                    args[i + 1]
                );
            }
        }
    }

    for i in 0..args.len().saturating_sub(1) {
        if args[i] == "--lock-hotkey" {
            if let Some(keys) = parse_shortcut(&args[i + 1]) { lock_keys = keys; }
        }
    }
    let mut listener = ShortcutListener::new(trigger_keys.clone());
    listener.set_shortcuts(trigger_keys, lock_keys);
    if let Ok(shortcut) = std::env::var("MEMO_GLASS_HOTKEY") { listener.configure_glass(&shortcut); }
    listener.enable_glass(std::env::var("MEMO_GLASS_VOICE").as_deref() == Ok("1"));
    listener.set_launch_app(std::env::var("MEMO_SHORTCUT_ACTION").as_deref() == Ok("open-app"));
    let shortcut_listener = Arc::new(Mutex::new(listener));
    let capture_mode = Arc::new(AtomicBool::new(false));
    require_input_monitoring()?;

    if args.iter().any(|arg| arg == "--trace-shortcuts") {
        // Read-only diagnostics: no microphone, model, dictation, or app routing.
        println_ui_flush!("Shortcut trace ready (no microphone or app actions)");
        println_ui_flush!("Fn backend: physical HID (1 ms sampling)");
        listen_shortcut_keys(move |key, down, at| {
            let mut listener = shortcut_listener.lock().unwrap();
            let before = listener.diagnostic();
            let action = listener.event_at(key, down, false, at);
            println_ui_flush!("HOTKEY_STATE:{}", json!({
                "event": if key == Key::Function { if down { "fn-down" } else { "fn-up" } } else if down { "other-key-down" } else { "other-key-up" },
                "keyClass": if matches!(key, Key::Unknown(_)) { "unsupported-system-key" } else if key == Key::Function { "fn" } else { "supported-key" },
                "before": before, "after": listener.diagnostic(), "action": format!("{:?}", action)
            }));
        }).map_err(|error| format!("Shortcut trace failed: {:?}", error))?;
        return Ok(());
    }

    // Resolve input device and stream config BEFORE creating the STT engine so input_sample_rate matches
    // the actual hardware (critical for Bluetooth / AirPods HFP at 8–16 kHz vs built-in at 48 kHz).
    let host = cpal::default_host();
    let spec = std::env::var("MEMO_SYSTEM_INPUT_DEVICE").unwrap_or_default();
    let device = if !spec.trim().is_empty() {
        find_input_device_by_spec(&host, spec.trim())
            .ok_or_else(|| format!("Selected input device not found: {:?}", spec.trim()))?
    } else {
        host.default_input_device().ok_or("No input device found")?
    };

    let config = best_input_config(&device)?;
    let sample_rate = config.sample_rate().0;
    let stream_channels = config.channels() as usize;
    let dev_name = device.name().unwrap_or_else(|_| "?".to_string());
    println!("MIC_INFO:{}\t{}", dev_name.replace('\t', " "), sample_rate);
    println!("Using: {}", dev_name);
    println!(
        "Sample rate: {} Hz, channels: {}, format: {:?}",
        sample_rate,
        stream_channels,
        config.sample_format()
    );

    let mut engine = TranscriptionEngine::from_env(sample_rate)?;
    println!(
        "Loading {} model ({} Hz input)...",
        engine.name(),
        sample_rate
    );

    println!("Warming up ASR backend...");
    engine.warmup()?;
    println!("Ready!");

    let engine = Arc::new(Mutex::new(engine));
    let audio_buffer = Arc::new(Mutex::new(Vec::<i16>::new()));
    let is_recording = Arc::new(AtomicBool::new(false));
    let is_locked = Arc::new(AtomicBool::new(false));
    let active_trigger: Arc<Mutex<Option<TriggerSource>>> = Arc::new(Mutex::new(None));
    let vad_preroll_buffer: Arc<Mutex<Option<Arc<Mutex<VecDeque<i16>>>>>> =
        Arc::new(Mutex::new(None));
    let recording_stream: Arc<Mutex<Option<cpal::Stream>>> = Arc::new(Mutex::new(None));
    let performance_history: Arc<Mutex<VecDeque<(f32, f32)>>> =
        Arc::new(Mutex::new(VecDeque::with_capacity(10)));

    // worker keeps one cache-aware model session for the complete transmission,
    // so the legacy segment pre-transcription path stays disabled.
    let streaming_enabled = !engine.lock().unwrap().is_worker_backend()
        && std::env::var("STREAMING_TRANSCRIBE")
            .map(|v| v != "0" && v.to_lowercase() != "false")
            .unwrap_or(true);
    let seg_silence_threshold: f32 = std::env::var("SEGMENT_SILENCE_THRESHOLD")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(600.0);
    let seg_silence_ms: u64 = std::env::var("SEGMENT_SILENCE_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1200);
    let seg_min_duration_ms: u64 = std::env::var("SEGMENT_MIN_DURATION_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(15000);
    let seg_max_duration_ms: u64 = 28000;
    let segment_results: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let segment_boundary: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
    let segmenter_active = Arc::new(AtomicBool::new(false));
    let worker_feeder_active = Arc::new(AtomicBool::new(false));
    let worker_feeder_handle: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> =
        Arc::new(Mutex::new(None));

    let audio_buffer_clone = audio_buffer.clone();
    let is_recording_clone = is_recording.clone();
    let is_locked_clone = is_locked.clone();
    let active_trigger_clone = active_trigger.clone();
    let vad_preroll_buffer_clone = vad_preroll_buffer.clone();
    let recording_stream_clone = recording_stream.clone();
    let device_clone = device.clone();
    let config_clone = config.clone();
    let stream_ch = stream_channels;
    let engine_clone = engine.clone();
    let segment_results_clone = segment_results.clone();
    let segment_boundary_clone = segment_boundary.clone();
    let segmenter_active_clone = segmenter_active.clone();
    let performance_history_clone = performance_history.clone();

    let (tx, rx) = mpsc::channel::<KeyEvent>();
    let (mic_commands, mic_requests) = mpsc::channel::<(String, bool)>();
    let glass_paused = Arc::new(AtomicBool::new(false));
    let stream_paused = glass_paused.clone();
    let glass_capture = Arc::new(Mutex::new(String::new()));

    let hands_free_mode = std::env::var("MEMO_HANDS_FREE")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let use_vad_trigger = hands_free_mode;
    let use_continuous_input = true;
    let vad_preroll_ms: u64 = std::env::var("VAD_PREROLL_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(700);
    let vad_preroll_samples = (sample_rate as u64 * vad_preroll_ms / 1000) as usize;

    if use_continuous_input {
        let vad_ch = stream_ch;
        // Keep the selected input warm so Bluetooth microphones do not lose the
        // beginning of short push-to-talk recordings while their audio link starts.
        let vad_buffer: Arc<Mutex<VecDeque<i16>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(48000)));
        *vad_preroll_buffer.lock().unwrap() = Some(vad_buffer.clone());
        const VAD_BUFFER_MAX_SAMPLES: usize = 48000; // 1 second at 48 kHz
        let vad_speech_threshold: f32 = std::env::var("VAD_SPEECH_THRESHOLD")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(800.0);
        let vad_silence_threshold: f32 = std::env::var("VAD_SILENCE_THRESHOLD")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(600.0);
        let vad_speech_start_ms: u64 = std::env::var("VAD_SPEECH_START_MS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(200);
        let vad_silence_ms: u64 = std::env::var("VAD_SILENCE_MS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(1200);
        let vad_poll_interval_ms: u64 = 50;
        let samples_per_poll = (sample_rate as u64 * vad_poll_interval_ms / 1000) as usize;

        let vad_buffer_for_stream = vad_buffer.clone();
        let vad_buffer_for_poll = vad_buffer.clone();
        let audio_buffer_vad = audio_buffer_clone.clone();
        let trigger_vad = active_trigger_clone.clone();
        let device_vad = device_clone.clone();
        let config_vad = config_clone.clone();
        let tx_vad = tx.clone();
        let last_audio_level_sent_vad = Arc::new(Mutex::new(None::<Instant>));
        let (stream_ready_tx, stream_ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        // Thread 1: continuous stream — push to vad_buffer and to audio_buffer when recording; send AUDIO_LEVELS for waveform
        std::thread::spawn(move || {
            let stream_config = config_vad.clone().into();
            let last_audio_level_sent_clone = last_audio_level_sent_vad.clone();
            let stream_result = match config_vad.sample_format() {
                cpal::SampleFormat::I16 => device_vad.build_input_stream(
                    &stream_config,
                    move |data: &[i16], _: &cpal::InputCallbackInfo| {
                        let mut mono_frame = Vec::with_capacity(data.len() / vad_ch.max(1));
                        extend_buffer_mono_i16(&mut mono_frame, data, vad_ch);
                        {
                            let mut buf = vad_buffer_for_stream.lock().unwrap();
                            buf.extend(mono_frame.iter().copied());
                            while buf.len() > VAD_BUFFER_MAX_SAMPLES {
                                buf.pop_front();
                            }
                        }

                        let levels = calculate_speech_audio_levels(&mono_frame, sample_rate);
                        if route_mic_frame(&trigger_vad, &audio_buffer_vad, &mono_frame, sample_rate) {
                            let mut last_sent = last_audio_level_sent_clone.lock().unwrap();
                            if should_emit_audio_levels_throttled(
                                &mut *last_sent,
                                memo_audio_levels_interval_ms(),
                            ) {
                                let json = json!(levels).to_string();
                                println_ui_flush!("AUDIO_LEVELS:{}", json);
                            }
                        }
                    },
                    |err| eprintln!("Audio device error: {}", err),
                    None,
                ),
                cpal::SampleFormat::F32 => device_vad.build_input_stream(
                    &stream_config,
                    move |data: &[f32], _: &cpal::InputCallbackInfo| {
                        let mut mono_frame = Vec::with_capacity(data.len() / vad_ch.max(1));
                        extend_buffer_mono_f32(&mut mono_frame, data, vad_ch);
                        {
                            let mut buf = vad_buffer_for_stream.lock().unwrap();
                            buf.extend(mono_frame.iter().copied());
                            while buf.len() > VAD_BUFFER_MAX_SAMPLES {
                                buf.pop_front();
                            }
                        }

                        let levels = calculate_speech_audio_levels(&mono_frame, sample_rate);
                        if route_mic_frame(&trigger_vad, &audio_buffer_vad, &mono_frame, sample_rate) {
                            let mut last_sent = last_audio_level_sent_clone.lock().unwrap();
                            if should_emit_audio_levels_throttled(
                                &mut *last_sent,
                                memo_audio_levels_interval_ms(),
                            ) {
                                let json = json!(levels).to_string();
                                println_ui_flush!("AUDIO_LEVELS:{}", json);
                            }
                        }
                    },
                    |err| eprintln!("Audio device error: {}", err),
                    None,
                ),
                cpal::SampleFormat::U16 => device_vad.build_input_stream(
                    &stream_config,
                    move |data: &[u16], _: &cpal::InputCallbackInfo| {
                        let mut mono_frame = Vec::with_capacity(data.len() / vad_ch.max(1));
                        extend_buffer_mono_u16(&mut mono_frame, data, vad_ch);
                        {
                            let mut buf = vad_buffer_for_stream.lock().unwrap();
                            buf.extend(mono_frame.iter().copied());
                            while buf.len() > VAD_BUFFER_MAX_SAMPLES {
                                buf.pop_front();
                            }
                        }

                        let levels = calculate_speech_audio_levels(&mono_frame, sample_rate);
                        if route_mic_frame(&trigger_vad, &audio_buffer_vad, &mono_frame, sample_rate) {
                            let mut last_sent = last_audio_level_sent_clone.lock().unwrap();
                            if should_emit_audio_levels_throttled(
                                &mut *last_sent,
                                memo_audio_levels_interval_ms(),
                            ) {
                                let json = json!(levels).to_string();
                                println_ui_flush!("AUDIO_LEVELS:{}", json);
                            }
                        }
                    },
                    |err| eprintln!("Audio device error: {}", err),
                    None,
                ),
                _ => {
                    eprintln!("VAD: unsupported sample format");
                    return;
                }
            };
            match stream_result {
                Ok(stream) => {
                    if let Err(error) = stream.play() {
                        let message = format!(
                            "Audio device error: failed to start selected input: {}",
                            error
                        );
                        let _ = stream_ready_tx.send(Err(message.clone()));
                        eprintln!("{}", message);
                        return;
                    }
                    let _ = stream_ready_tx.send(Ok(()));
                    for (request_id, paused) in mic_requests {
                        let succeeded = if paused { stream.pause().is_ok() } else { stream.play().is_ok() };
                        if succeeded {
                            stream_paused.store(paused, Ordering::Release);
                            println_ui_flush!("MIC_GLASS:{}", json!({"requestId": request_id, "paused": paused}));
                        } else { println_ui_flush!("MIC_GLASS_ERROR:{}", request_id); }
                    }
                }
                Err(error) => {
                    let message = format!(
                        "Audio device error: failed to open selected input: {}",
                        error
                    );
                    let _ = stream_ready_tx.send(Err(message.clone()));
                    eprintln!("{}", message);
                }
            }
        });

        match stream_ready_rx.recv_timeout(std::time::Duration::from_secs(5)) {
            Ok(Ok(())) => println_ui_flush!("MIC_READY"),
            Ok(Err(error)) => return Err(error.into()),
            Err(error) => {
                return Err(format!("Selected input did not become ready: {}", error).into())
            }
        }

        // Thread 2: optional VAD polling — RMS, state machine, send StartRecording/StopRecording
        if use_vad_trigger {
            let capture_mode_vad = capture_mode.clone();
            std::thread::spawn(move || {
                let mut state = "idle"; // "idle" | "speech"
                let mut speech_above_ms: u64 = 0;
                let mut silence_below_ms: u64 = 0;
                let poll_duration = std::time::Duration::from_millis(vad_poll_interval_ms);

                loop {
                    std::thread::sleep(poll_duration);
                    if capture_mode_vad.load(Ordering::Acquire) {
                        state = "idle"; speech_above_ms = 0; silence_below_ms = 0; continue;
                    }
                    let rms = {
                        let buf = vad_buffer_for_poll.lock().unwrap();
                        let len = buf.len();
                        if len >= samples_per_poll {
                            let start = len - samples_per_poll;
                            let slice: Vec<i16> = buf.range(start..).copied().collect();
                            compute_rms(&slice)
                        } else {
                            0.0
                        }
                    };

                    match state {
                        "idle" => {
                            if rms > vad_speech_threshold {
                                speech_above_ms += vad_poll_interval_ms;
                                if speech_above_ms >= vad_speech_start_ms {
                                    state = "speech";
                                    speech_above_ms = 0;
                                    let _ =
                                        tx_vad.send(KeyEvent::StartRecording(TriggerSource::Vad));
                                }
                            } else {
                                speech_above_ms = 0;
                            }
                        }
                        "speech" => {
                            if rms < vad_silence_threshold {
                                silence_below_ms += vad_poll_interval_ms;
                                if silence_below_ms >= vad_silence_ms {
                                    state = "idle";
                                    silence_below_ms = 0;
                                    let _ =
                                        tx_vad.send(KeyEvent::StopRecording(TriggerSource::Vad));
                                }
                            } else {
                                silence_below_ms = 0;
                            }
                        }
                        _ => {}
                    }
                }
            });
        }
    }

    {
        let listener_keyboard = shortcut_listener.clone();
        let capture_mode_keyboard = capture_mode.clone();
        let is_locked_listener = is_locked.clone();
        let tx_keyboard = tx.clone();
        std::thread::spawn(move || {
            let listener_result = listen_shortcut_keys(move |key, down, at| {
                let mut listener = listener_keyboard.lock().unwrap();
                let before = listener.diagnostic();
                let action = listener.event_at(key, down, is_locked_listener.load(Ordering::Acquire), at);
                if key == Key::Function || (before.contains("tap_armed=true") && !listener.diagnostic().contains("tap_armed=true")) {
                    // No characters or dictated text: only shortcut state and decisions.
                    println_ui_flush!("HOTKEY_STATE:{}", json!({ "event": if key == Key::Function { if down { "fn-down" } else { "fn-up" } } else { "other-key-down" },
                        "before": before, "after": listener.diagnostic(), "action": format!("{:?}", action) }));
                }
                drop(listener);
                match action {
                    Some(ShortcutAction::Start) => { let _ = tx_keyboard.send(KeyEvent::StartRecording(TriggerSource::Manual)); }
                    Some(ShortcutAction::Stop) => { let _ = tx_keyboard.send(KeyEvent::StopRecording(TriggerSource::Manual)); }
                    Some(ShortcutAction::StartGlass) => { let _ = tx_keyboard.send(KeyEvent::StartRecording(TriggerSource::Glass)); }
                    Some(ShortcutAction::OpenApp) => { let _ = tx_keyboard.send(KeyEvent::OpenApp); }
                    Some(ShortcutAction::StopGlass) => { let _ = tx_keyboard.send(KeyEvent::StopRecording(TriggerSource::Glass)); }
                    Some(ShortcutAction::CancelTap) => { let _ = tx_keyboard.send(KeyEvent::CancelTap); }
                    Some(ShortcutAction::CancelGlass) => { let _ = tx_keyboard.send(KeyEvent::CancelGlass); }
                    Some(ShortcutAction::ToggleLock) => { let _ = tx_keyboard.send(KeyEvent::ToggleLock); }
                    Some(ShortcutAction::Capture { keys, complete }) => println_ui_flush!("HOTKEY_CAPTURE:{}", json!({"keys": keys, "complete": complete})),
                    Some(ShortcutAction::CancelCapture) => {
                        capture_mode_keyboard.store(false, Ordering::Release);
                        println_ui_flush!("HOTKEY_CAPTURE:{}", json!({"keys": [], "complete": false, "cancelled": true}));
                    }
                    Some(ShortcutAction::UnsupportedCapture) => println_ui_flush!("HOTKEY_CAPTURE:{}", json!({"keys": [], "complete": false, "error": "That key combination is not supported. Try another."})),
                    None => {}
                }
            });
            if let Err(error) = listener_result { println_ui_flush!("HOTKEY_ERROR:{:?}", error); }
        });

        if hands_free_mode {
            println!("\nTrigger: VAD hands-free plus Function key");
            println!("Speak to start recording, silence to transcribe.");
            println!("Manual: press and hold to record, release to transcribe.");
            println!("Lock: Function+Control to toggle lock (keeps recording on)\n");
        } else {
            println!("\nTrigger: Function key");
            println!("Press and hold to record, release to transcribe.");
            println!("Lock: Function+Control to toggle lock (keeps recording on)\n");
        }
    }

    // Never wait for inference on the command reader. Foreground sessions
    // retain ownership from key-down through the worker's final response.
    let (capture_tx, capture_rx) = mpsc::sync_channel::<(String, String, Instant)>(4);
    let capture_engine = engine.clone();
    let recording = is_recording.clone();
    std::thread::spawn(move || {
        for (id, pcm, queued) in capture_rx {
            let result = loop {
                if queued.elapsed().as_secs() >= 120 {
                    break None;
                }
                if let Ok(mut worker) = capture_engine.try_lock() {
                    if !recording.load(Ordering::Acquire) {
                        if let Some(result) = worker.try_capture(&pcm) {
                            break result.ok();
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            };
            println_ui_flush!("CAPTURE_RESULT:{}:{}", id, json!(result));
        }
    });

    // Spawn thread to read commands from stdin
    let engine_for_vocab = engine.clone();
    let shortcut_commands = shortcut_listener.clone();
    let capture_commands = capture_mode.clone();
    std::thread::spawn(move || {
        use std::io::{self, BufRead};
        let stdin = io::stdin();
        for line in stdin.lock().lines() {
            if let Ok(cmd) = line {
                #[cfg(target_os = "macos")]
                match cmd.as_str() {
                    "CAPTURE_SAVE_AUDIO:0" => { capture::set_save(false); continue; }
                    "CAPTURE_SAVE_AUDIO:1" => { capture::set_save(true); continue; }
                    "CAPTURE_PREVIEWS:0" => { capture::set_previews(false); continue; }
                    "CAPTURE_PREVIEWS:1" => { capture::set_previews(true); continue; }
                    "CAPTURE_START:1:0" => { capture::start(true, false); continue; }
                    "CAPTURE_START:0:1" => { capture::start(false, true); continue; }
                    "CAPTURE_START:1:1" => { capture::start(true, true); continue; }
                    "CAPTURE_STOP" | "CAPTURE_START:0:0" => { capture::stop(); continue; }
                    _ => {}
                }
                if let Some(value) = cmd.strip_prefix("CAPTURE_AUDIO:") {
                    if let Some((id, pcm)) = value.split_once(':') {
                        if !id.is_empty() && id.len() <= 128
                            && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                            && (pcm.len() > 1_000_000 || capture_tx.try_send(
                                (id.to_owned(), pcm.to_owned(), Instant::now())
                            ).is_err())
                        {
                            println_ui_flush!("CAPTURE_RESULT:{}:null", id);
                        }
                    }
                    continue;
                }
                if let Some(value) = cmd.strip_prefix("MIC_GLASS:") {
                    if let Ok(value) = serde_json::from_str::<serde_json::Value>(value) {
                        if let (Some(id), Some(paused)) = (value["requestId"].as_str(), value["paused"].as_bool()) {
                            let _ = mic_commands.send((id.to_string(), paused));
                        }
                    }
                    continue;
                }
                if let Some(value) = cmd.strip_prefix("HOTKEY_CAPTURE:") {
                    let enabled = value == "1";
                    shortcut_commands.lock().unwrap().set_capture(enabled);
                    capture_commands.store(enabled, Ordering::Release);
                    println_ui_flush!("HOTKEY_CAPTURE_READY:{}", if enabled { "1" } else { "0" });
                    continue;
                }
                if let Some(value) = cmd.strip_prefix("HOTKEY_SET:") {
                    if let Ok(config) = serde_json::from_str::<serde_json::Value>(value) {
                        let recording = config.get("recording").and_then(|v| v.as_str()).and_then(parse_shortcut);
                        let lock = config.get("lock").and_then(|v| v.as_str()).and_then(parse_shortcut);
                        if let (Some(recording), Some(lock)) = (recording, lock) {
                            let mut listener = shortcut_commands.lock().unwrap();
                            if let Some(glass) = config.get("glass").and_then(|v| v.as_str()) {
                                if !listener.configure_glass(glass) { continue; }
                            }
                            listener.set_shortcuts(recording, lock);
                            println_ui_flush!("HOTKEY_CONFIGURED");
                        }
                    }
                    continue;
                }
                if let Some(value) = cmd.strip_prefix("VOCAB:") {
                    if let Ok(vocab_json) = serde_json::from_str::<serde_json::Value>(value.trim())
                    {
                        let boost_words: Vec<String> = vocab_json
                            .get("boostWords")
                            .and_then(|value| value.as_array())
                            .into_iter()
                            .flatten()
                            .filter_map(|value| value.as_str().map(str::to_owned))
                            .collect();
                        eprintln!("MIC: Vocabulary updated: {} boost words", boost_words.len());
                        engine_for_vocab.lock().unwrap().set_vocabulary(&boost_words);
                    } else {
                        eprintln!("MIC: Failed to parse VOCAB command");
                    }
                }
            }
        }
    });

    #[cfg(target_os = "macos")]
    let mut ticket = None;
    loop {
        match rx.recv() {
            Ok(event @ (KeyEvent::CancelTap | KeyEvent::OpenApp)) => {
                if matches!(event, KeyEvent::OpenApp) || *active_trigger_clone.lock().unwrap() == Some(TriggerSource::Manual) {
                    is_recording_clone.store(false, Ordering::Release);
                    {
                        let mut owner = active_trigger_clone.lock().unwrap();
                        #[cfg(target_os = "macos")]
                        {
                            ticket = None;
                            capture::end_manual();
                        }
                        *owner = None;
                    }
                    segmenter_active_clone.store(false, Ordering::Release);
                    if !use_continuous_input { recording_stream_clone.lock().unwrap().take(); }
                    stop_worker_live_feeder(&worker_feeder_active, &worker_feeder_handle);
                    audio_buffer_clone.lock().unwrap().clear();
                    engine_clone.lock().unwrap().abort_live_stream();
                    println_ui_flush!("⏹️  Stopped");
                }
                if matches!(event, KeyEvent::OpenApp) { println_ui_flush!("APP_SHORTCUT"); }
            }
            Ok(KeyEvent::CancelGlass) => {
                if *active_trigger_clone.lock().unwrap() == Some(TriggerSource::Glass) {
                    is_recording_clone.store(false, Ordering::Release);
                    {
                        let mut owner = active_trigger_clone.lock().unwrap();
                        #[cfg(target_os = "macos")]
                        {
                            ticket = None;
                            capture::end_manual();
                        }
                        *owner = None;
                    }
                    stop_worker_live_feeder(&worker_feeder_active, &worker_feeder_handle);
                    audio_buffer_clone.lock().unwrap().clear();
                    engine_clone.lock().unwrap().abort_live_stream();
                    println_ui_flush!("GLASS_CANCELLED");
                    println_ui_flush!("⏹️  Stopped");
                }
            }
            Ok(KeyEvent::StartRecording(source)) => {
                if glass_paused.load(Ordering::Acquire) {
                    println_ui_flush!("GLASS_INTERRUPT");
                    let deadline = Instant::now() + std::time::Duration::from_secs(6);
                    while glass_paused.load(Ordering::Acquire) && Instant::now() < deadline { std::thread::sleep(std::time::Duration::from_millis(10)); }
                    if glass_paused.load(Ordering::Acquire) || !shortcut_listener.lock().unwrap().held() { continue; }
                }
                if source == TriggerSource::Glass {
                    // Fn can arrive before Option. Promote that in-flight capture
                    // without dropping its audio or leaving a Manual stop pending.
                    let mut active = active_trigger_clone.lock().unwrap();
                    let promoting = *active == Some(TriggerSource::Manual)
                        && is_recording_clone.load(Ordering::Acquire);
                    if active.is_some() && !promoting { continue; }
                    let id = format!("glass-{}-{}", std::process::id(), NEXT_RECORDING_ID.fetch_add(1, Ordering::Relaxed));
                    *glass_capture.lock().unwrap() = id.clone();
                    if promoting {
                        #[cfg(target_os = "macos")]
                        { ticket = None; }
                        *active = Some(TriggerSource::Glass);
                    }
                    drop(active);
                    println_ui_flush!("GLASS_CAPTURE:{}", id);
                    if promoting { continue; }
                }
                let mut owner = active_trigger_clone.lock().unwrap();
                if is_recording_clone
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    {
                        audio_buffer_clone.lock().unwrap().clear();
                        #[cfg(target_os = "macos")]
                        {
                            ticket = if source == TriggerSource::Manual { capture::begin_manual() } else { None };
                        }
                        *owner = Some(source);
                        drop(owner);
                    }
                    println_ui_flush!("🎤 Recording...");
                    if hands_free_mode && source == TriggerSource::Vad {
                        if let Some(preroll) = vad_preroll_buffer_clone.lock().unwrap().clone() {
                            let preroll_samples: Vec<i16> = {
                                let buf = preroll.lock().unwrap();
                                let start = buf.len().saturating_sub(vad_preroll_samples);
                                buf.range(start..).copied().collect()
                            };
                            audio_buffer_clone
                                .lock()
                                .unwrap()
                                .extend_from_slice(&preroll_samples);
                        }
                    }

                    start_worker_live_feeder(
                        engine_clone.clone(),
                        audio_buffer_clone.clone(),
                        worker_feeder_active.clone(),
                        worker_feeder_handle.clone(),
                    );

                    if streaming_enabled {
                        segment_results_clone.lock().unwrap().clear();
                        *segment_boundary_clone.lock().unwrap() = 0;
                        segmenter_active_clone.store(true, Ordering::Release);

                        let buf_seg = audio_buffer_clone.clone();
                        let boundary_seg = segment_boundary_clone.clone();
                        let active_seg = segmenter_active_clone.clone();
                        let results_seg = segment_results_clone.clone();
                        let engine_seg = engine_clone.clone();
                        let sr = sample_rate;
                        std::thread::spawn(move || {
                            let poll_ms: u64 = 50;
                            let samples_per_poll = (sr as u64 * poll_ms / 1000) as usize;
                            let mut silence_count_ms: u64 = 0;

                            loop {
                                std::thread::sleep(std::time::Duration::from_millis(poll_ms));
                                if !active_seg.load(Ordering::Acquire) {
                                    break;
                                }

                                let buf = buf_seg.lock().unwrap();
                                let current_len = buf.len();
                                let last_boundary = *boundary_seg.lock().unwrap();
                                let segment_samples = current_len.saturating_sub(last_boundary);
                                let segment_dur_ms = (segment_samples as u64 * 1000) / sr as u64;

                                if segment_dur_ms < seg_min_duration_ms {
                                    silence_count_ms = 0;
                                    drop(buf);
                                    continue;
                                }

                                let rms_window = samples_per_poll.min(segment_samples);
                                if rms_window == 0 {
                                    drop(buf);
                                    continue;
                                }
                                let rms = compute_rms(&buf[current_len - rms_window..current_len]);

                                if rms < seg_silence_threshold {
                                    silence_count_ms += poll_ms;
                                } else {
                                    silence_count_ms = 0;
                                }

                                let should_segment = silence_count_ms >= seg_silence_ms
                                    || segment_dur_ms >= seg_max_duration_ms;

                                if should_segment {
                                    let segment_audio: Vec<i16> =
                                        buf[last_boundary..current_len].to_vec();
                                    *boundary_seg.lock().unwrap() = current_len;
                                    drop(buf);
                                    silence_count_ms = 0;

                                    let eng = engine_seg.clone();
                                    let res = results_seg.clone();
                                    std::thread::spawn(move || {
                                        let mut eng = eng.lock().unwrap();
                                        match eng.transcribe(&segment_audio) {
                                            Ok(text) if has_meaningful_transcript(&text) => {
                                                let trimmed = text.trim().to_string();
                                                res.lock().unwrap().push(trimmed);
                                                eprintln!(
                                                    "[Streaming] Segment transcribed ({} chars)",
                                                    text.len()
                                                );
                                            }
                                            Ok(_) => eprintln!("[Streaming] Segment had no speech"),
                                            Err(e) => eprintln!("[Streaming] Segment error: {}", e),
                                        }
                                    });
                                } else {
                                    drop(buf);
                                }
                            }
                        });
                    }

                    if !use_continuous_input {
                        let buffer = audio_buffer_clone.clone();
                        let is_recording_for_audio = is_recording_clone.clone();
                        let last_audio_level_sent = Arc::new(Mutex::new(None::<Instant>));
                        let last_audio_level_sent_clone = last_audio_level_sent.clone();
                        let stream_config = config_clone.clone().into();
                        let stream_result = match config_clone.sample_format() {
                            cpal::SampleFormat::I16 => device_clone.build_input_stream(
                                &stream_config,
                                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                                    let mut b = buffer.lock().unwrap();
                                    extend_buffer_mono_i16(&mut *b, data, stream_ch);

                                    if is_recording_for_audio.load(Ordering::Acquire) {
                                        let levels = audio_levels_interleaved_i16(
                                            data,
                                            stream_ch,
                                            sample_rate,
                                        );
                                        let mut last_sent =
                                            last_audio_level_sent_clone.lock().unwrap();
                                        if should_emit_audio_levels_throttled(
                                            &mut *last_sent,
                                            memo_audio_levels_interval_ms(),
                                        ) {
                                            let json = json!(levels).to_string();
                                            println_ui_flush!("AUDIO_LEVELS:{}", json);
                                        }
                                    }
                                },
                                |err| eprintln!("Audio device error: {}", err),
                                None,
                            ),
                            cpal::SampleFormat::F32 => device_clone.build_input_stream(
                                &stream_config,
                                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                                    let mut buf = buffer.lock().unwrap();
                                    extend_buffer_mono_f32(&mut *buf, data, stream_ch);

                                    if is_recording_for_audio.load(Ordering::Acquire) {
                                        let levels = audio_levels_interleaved_f32(
                                            data,
                                            stream_ch,
                                            sample_rate,
                                        );
                                        let mut last_sent =
                                            last_audio_level_sent_clone.lock().unwrap();
                                        if should_emit_audio_levels_throttled(
                                            &mut *last_sent,
                                            memo_audio_levels_interval_ms(),
                                        ) {
                                            let json = json!(levels).to_string();
                                            println_ui_flush!("AUDIO_LEVELS:{}", json);
                                        }
                                    }
                                },
                                |err| eprintln!("Audio device error: {}", err),
                                None,
                            ),
                            cpal::SampleFormat::U16 => device_clone.build_input_stream(
                                &stream_config,
                                move |data: &[u16], _: &cpal::InputCallbackInfo| {
                                    let mut buf = buffer.lock().unwrap();
                                    extend_buffer_mono_u16(&mut *buf, data, stream_ch);

                                    if is_recording_for_audio.load(Ordering::Acquire) {
                                        let levels = audio_levels_interleaved_u16(
                                            data,
                                            stream_ch,
                                            sample_rate,
                                        );
                                        let mut last_sent =
                                            last_audio_level_sent_clone.lock().unwrap();
                                        if should_emit_audio_levels_throttled(
                                            &mut *last_sent,
                                            memo_audio_levels_interval_ms(),
                                        ) {
                                            let json = json!(levels).to_string();
                                            println_ui_flush!("AUDIO_LEVELS:{}", json);
                                        }
                                    }
                                },
                                |err| eprintln!("Audio device error: {}", err),
                                None,
                            ),
                            _ => {
                                eprintln!("Unsupported format");
                                continue;
                            }
                        };

                        match stream_result {
                            Ok(stream) => {
                                match stream.play() {
                                    Ok(()) => {
                                        *recording_stream_clone.lock().unwrap() = Some(stream);
                                    }
                                    Err(error) => {
                                        eprintln!("Audio device error: failed to start selected input: {}", error);
                                        is_recording_clone.store(false, Ordering::SeqCst);
                                        *active_trigger_clone.lock().unwrap() = None;
                                    }
                                }
                            }
                            Err(error) => {
                                eprintln!(
                                    "Audio device error: failed to open selected input: {}",
                                    error
                                );
                                is_recording_clone.store(false, Ordering::SeqCst);
                                *active_trigger_clone.lock().unwrap() = None;
                            }
                        }
                    }
                }
            }
            Ok(KeyEvent::StopRecording(source)) => {
                let should_stop = {
                    let active = *active_trigger_clone.lock().unwrap();
                    !is_locked_clone.load(Ordering::Acquire) && active == Some(source)
                };
                if !should_stop {
                    continue;
                }

                let mut owner = active_trigger_clone.lock().unwrap();
                if is_recording_clone
                    .compare_exchange(true, false, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    let released_at = Instant::now();
                    let recording_id = format!("{}-{}", std::process::id(), NEXT_RECORDING_ID.fetch_add(1, Ordering::Relaxed));
                    let glass_capture_id = if source == TriggerSource::Glass { glass_capture.lock().unwrap().clone() } else { String::new() };
                    #[cfg(target_os = "macos")]
                    let completed = ticket.take();
                    {
                        #[cfg(target_os = "macos")]
                        capture::end_manual();
                        *owner = None;
                        drop(owner);
                    }
                    segmenter_active_clone.store(false, Ordering::Release);

                    if !use_continuous_input {
                        recording_stream_clone.lock().unwrap().take();
                    }

                    stop_worker_live_feeder(&worker_feeder_active, &worker_feeder_handle);

                    let samples = {
                        let mut buf = audio_buffer_clone.lock().unwrap();
                        std::mem::take(&mut *buf)
                    };

                    if samples.is_empty() {
                        engine_clone.lock().unwrap().abort_live_stream();
                        if !glass_capture_id.is_empty() { println_ui_flush!("GLASS_EMPTY:{}", glass_capture_id); }
                    }

                    let streaming_boundary = if streaming_enabled {
                        *segment_boundary_clone.lock().unwrap()
                    } else {
                        0
                    };

                    if !samples.is_empty() {
                        emit_saved_audio(&samples, sample_rate);

                        // Spawn transcription thread immediately for fastest response
                        let engine_for_thread = engine_clone.clone();
                        let perf_history = performance_history_clone.clone();
                        let segment_results_for_thread = segment_results_clone.clone();
                        let sample_count = samples.len();
                        let audio_duration = sample_count as f32 / sample_rate as f32;
                        let start_time = Instant::now();
                        std::thread::spawn(move || {
                            println_ui_flush!(
                                "⏹️  Stopped ({} samples, {:.2}s)",
                                sample_count,
                                audio_duration
                            );
                            println!("🔄 Transcribing...");
                            let mut eng = engine_for_thread.lock().unwrap();

                            // Capture application context and vocabulary before transcribing
                            let context_started = Instant::now();
                            let (app_name, window_title) = app_detection::get_application_context();
                            eprintln!(
                                "TIMING:context_lookup_ms={:.1}",
                                context_started.elapsed().as_secs_f64() * 1000.0
                            );

                            let accumulated_segments = if streaming_boundary > 0 {
                                std::mem::take(&mut *segment_results_for_thread.lock().unwrap())
                            } else {
                                Vec::new()
                            };
                            let pre_processed_count = accumulated_segments.len();

                            let transcribe_start = Instant::now();
                            let transcribe_result = if streaming_boundary > 0 {
                                let final_text = if streaming_boundary < samples.len()
                                    && samples.len() - streaming_boundary >= sample_rate as usize
                                {
                                    eng.transcribe(&samples[streaming_boundary..])
                                        .unwrap_or_default()
                                } else if streaming_boundary < samples.len() {
                                    String::new()
                                } else {
                                    String::new()
                                };
                                let mut parts = accumulated_segments;
                                if !final_text.trim().is_empty() {
                                    parts.push(final_text.trim().to_string());
                                }
                                let combined = join_segments(&parts);
                                if !has_meaningful_transcript(&combined) {
                                    eng.transcribe(&samples)
                                } else {
                                    if pre_processed_count > 0 {
                                        eprintln!("[Streaming] {} segments pre-processed, final segment transcribed", pre_processed_count);
                                    }
                                    Ok(combined)
                                }
                            } else {
                                eng.transcribe(&samples)
                            };
                            match transcribe_result {
                                Ok(text) => {
                                    let transcribe_time = transcribe_start.elapsed();
                                    let realtime_factor =
                                        audio_duration / transcribe_time.as_secs_f32();

                                    // Update performance history
                                    {
                                        let mut history = perf_history.lock().unwrap();
                                        history.push_back((audio_duration, realtime_factor));
                                        if history.len() > 10 {
                                            history.pop_front();
                                        }
                                    }

                                    // Calculate rate of increase
                                    let rate_info = {
                                        let history = perf_history.lock().unwrap();
                                        let history_vec: Vec<(f32, f32)> =
                                            history.iter().copied().collect();
                                        if history_vec.len() >= 2 {
                                            if let Some(rate) =
                                                calculate_rate_of_increase(&history_vec)
                                            {
                                                let predicted_30s = history_vec.last().unwrap().1
                                                    + rate * (30.0 - history_vec.last().unwrap().0);
                                                let predicted_60s = history_vec.last().unwrap().1
                                                    + rate * (60.0 - history_vec.last().unwrap().0);
                                                Some((rate, predicted_30s, predicted_60s))
                                            } else {
                                                None
                                            }
                                        } else {
                                            None
                                        }
                                    };

                                    if text.trim().is_empty() {
                                        if !glass_capture_id.is_empty() { println_ui_flush!("GLASS_EMPTY:{}", glass_capture_id); }
                                        println!("📝 (no speech detected)");
                                        println!(
                                            "⏱️  Transcription: {:.2}ms ({:.2}x realtime)",
                                            transcribe_time.as_secs_f32() * 1000.0,
                                            realtime_factor
                                        );
                                        if let Some((rate, pred_30, pred_60)) = rate_info {
                                            println!("📈 Rate: +{:.2}x per second | Predicted: {:.1}x @ 30s, {:.1}x @ 60s\n", rate, pred_30, pred_60);
                                        } else {
                                            println!();
                                        }
                                    } else {
                                        // Process text to strip periods from short phrases
                                        let processed_text =
                                            strip_leading_dash_space(&strip_trailing_signoffs(
                                                &strip_periods_from_short_phrases(&text),
                                            ));

                                        // Output FINAL: JSON for Electron app integration
                                        let json_output = json!({
                                            "rawTranscript": text,
                                            "processedText": processed_text,
                                            "wasProcessedByLLM": false,
                                            "context": { "glassCaptureId": glass_capture_id, "dictationTiming": {
                                                "recordingId": recording_id,
                                                "backend": eng.name(),
                                                "releaseToFinalMs": released_at.elapsed().as_secs_f64() * 1000.0,
                                                "audioDurationMs": audio_duration as f64 * 1000.0,
                                                "fallbackUsed": std::env::var("MEMO_ASR_BACKEND").unwrap_or_default() == "nemotron" && !eng.name().contains("nemotron")
                                            } },
                                            "appContext": {
                                                "appName": app_name,
                                                "windowTitle": window_title
                                            }
                                        });
                                        println_ui_flush!("FINAL: {}", json_output);
                                        drop(eng);
                                        #[cfg(target_os = "macos")]
                                        if let Some(ticket) = completed {
                                            ticket.finish(recording_id, app_name, window_title, text.clone(), samples, sample_rate);
                                        }

                                        let total_time = start_time.elapsed();
                                        println!("📝 {}", text);
                                        println!("⏱️  Transcription: {:.2}ms ({:.2}x realtime) | Total: {:.2}ms",
                                                transcribe_time.as_secs_f32() * 1000.0,
                                                realtime_factor,
                                                total_time.as_secs_f32() * 1000.0);
                                        if let Some((rate, pred_30, pred_60)) = rate_info {
                                            println!("📈 Rate: +{:.2}x per second | Predicted: {:.1}x @ 30s, {:.1}x @ 60s\n", rate, pred_30, pred_60);
                                        } else {
                                            println!();
                                        }
                                    }
                                }
                                Err(e) => {
                                    let total_time = start_time.elapsed();
                                    eprintln!("❌ Error: {}", e);
                                    println!(
                                        "⏱️  Total time: {:.2}ms\n",
                                        total_time.as_secs_f32() * 1000.0
                                    );
                                }
                            }
                        });
                    }
                }
            }
            Ok(KeyEvent::ToggleLock) => {
                let was_locked = is_locked_clone.load(Ordering::Acquire);
                let now_locked = !was_locked;
                is_locked_clone.store(now_locked, Ordering::Release);

                if now_locked {
                    // Locking: ensure recording is on
                    println!("🔒 Locked - recording will continue until unlocked");
                    if is_recording_clone.load(Ordering::Acquire) {
                        let mut owner = active_trigger_clone.lock().unwrap();
                        // Keep the original capture route. A VAD recording already
                        // has ambient frames and cannot be reused as a whole.
                        *owner = Some(TriggerSource::Lock);
                    } else {
                        // Start recording if not already recording
                        // Manually trigger start recording logic
                        let mut owner = active_trigger_clone.lock().unwrap();
                        if is_recording_clone
                            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                        {
                            {
                                audio_buffer_clone.lock().unwrap().clear();
                                #[cfg(target_os = "macos")]
                                { ticket = capture::begin_manual(); }
                                *owner = Some(TriggerSource::Lock);
                                drop(owner);
                            }
                            println_ui_flush!("🎤 Recording...");
                            start_worker_live_feeder(
                                engine_clone.clone(),
                                audio_buffer_clone.clone(),
                                worker_feeder_active.clone(),
                                worker_feeder_handle.clone(),
                            );

                            if streaming_enabled {
                                segment_results_clone.lock().unwrap().clear();
                                *segment_boundary_clone.lock().unwrap() = 0;
                                segmenter_active_clone.store(true, Ordering::Release);

                                let buf_seg = audio_buffer_clone.clone();
                                let boundary_seg = segment_boundary_clone.clone();
                                let active_seg = segmenter_active_clone.clone();
                                let results_seg = segment_results_clone.clone();
                                let engine_seg = engine_clone.clone();
                                let sr = sample_rate;
                                std::thread::spawn(move || {
                                    let poll_ms: u64 = 50;
                                    let samples_per_poll = (sr as u64 * poll_ms / 1000) as usize;
                                    let mut silence_count_ms: u64 = 0;
                                    loop {
                                        std::thread::sleep(std::time::Duration::from_millis(
                                            poll_ms,
                                        ));
                                        if !active_seg.load(Ordering::Acquire) {
                                            break;
                                        }
                                        let buf = buf_seg.lock().unwrap();
                                        let current_len = buf.len();
                                        let last_boundary = *boundary_seg.lock().unwrap();
                                        let segment_samples =
                                            current_len.saturating_sub(last_boundary);
                                        let segment_dur_ms =
                                            (segment_samples as u64 * 1000) / sr as u64;
                                        if segment_dur_ms < seg_min_duration_ms {
                                            silence_count_ms = 0;
                                            drop(buf);
                                            continue;
                                        }
                                        let rms_window = samples_per_poll.min(segment_samples);
                                        if rms_window == 0 {
                                            drop(buf);
                                            continue;
                                        }
                                        let rms = compute_rms(
                                            &buf[current_len - rms_window..current_len],
                                        );
                                        if rms < seg_silence_threshold {
                                            silence_count_ms += poll_ms;
                                        } else {
                                            silence_count_ms = 0;
                                        }
                                        let should_segment = silence_count_ms >= seg_silence_ms
                                            || segment_dur_ms >= seg_max_duration_ms;
                                        if should_segment {
                                            let segment_audio: Vec<i16> =
                                                buf[last_boundary..current_len].to_vec();
                                            *boundary_seg.lock().unwrap() = current_len;
                                            drop(buf);
                                            silence_count_ms = 0;
                                            let eng = engine_seg.clone();
                                            let res = results_seg.clone();
                                            std::thread::spawn(move || {
                                                let mut eng = eng.lock().unwrap();
                                                match eng.transcribe(&segment_audio) {
                                                    Ok(text)
                                                        if has_meaningful_transcript(&text) =>
                                                    {
                                                        let trimmed = text.trim().to_string();
                                                        res.lock().unwrap().push(trimmed);
                                                        eprintln!("[Streaming] Segment transcribed ({} chars)", text.len());
                                                    }
                                                    Ok(_) => eprintln!(
                                                        "[Streaming] Segment had no speech"
                                                    ),
                                                    Err(e) => eprintln!(
                                                        "[Streaming] Segment error: {}",
                                                        e
                                                    ),
                                                }
                                            });
                                        } else {
                                            drop(buf);
                                        }
                                    }
                                });
                            }

                            if !use_continuous_input {
                                let buffer = audio_buffer_clone.clone();
                                let is_recording_for_audio_lock = is_recording_clone.clone();
                                let last_audio_level_sent_lock =
                                    Arc::new(Mutex::new(None::<Instant>));
                                let last_audio_level_sent_lock_clone =
                                    last_audio_level_sent_lock.clone();
                                let stream_config = config_clone.clone().into();
                                let stream_result = match config_clone.sample_format() {
                                    cpal::SampleFormat::I16 => device_clone.build_input_stream(
                                        &stream_config,
                                        move |data: &[i16], _: &cpal::InputCallbackInfo| {
                                            let mut b = buffer.lock().unwrap();
                                            extend_buffer_mono_i16(&mut *b, data, stream_ch);

                                            if is_recording_for_audio_lock.load(Ordering::Acquire) {
                                                let levels = audio_levels_interleaved_i16(
                                                    data,
                                                    stream_ch,
                                                    sample_rate,
                                                );
                                                let mut last_sent =
                                                    last_audio_level_sent_lock_clone
                                                        .lock()
                                                        .unwrap();
                                                if should_emit_audio_levels_throttled(
                                                    &mut *last_sent,
                                                    memo_audio_levels_interval_ms(),
                                                ) {
                                                    let json = json!(levels).to_string();
                                                    println_ui_flush!("AUDIO_LEVELS:{}", json);
                                                }
                                            }
                                        },
                                        |err| eprintln!("Audio device error: {}", err),
                                        None,
                                    ),
                                    cpal::SampleFormat::F32 => device_clone.build_input_stream(
                                        &stream_config,
                                        move |data: &[f32], _: &cpal::InputCallbackInfo| {
                                            let mut buf = buffer.lock().unwrap();
                                            extend_buffer_mono_f32(&mut *buf, data, stream_ch);

                                            if is_recording_for_audio_lock.load(Ordering::Acquire) {
                                                let levels = audio_levels_interleaved_f32(
                                                    data,
                                                    stream_ch,
                                                    sample_rate,
                                                );
                                                let mut last_sent =
                                                    last_audio_level_sent_lock_clone
                                                        .lock()
                                                        .unwrap();
                                                if should_emit_audio_levels_throttled(
                                                    &mut *last_sent,
                                                    memo_audio_levels_interval_ms(),
                                                ) {
                                                    let json = json!(levels).to_string();
                                                    println_ui_flush!("AUDIO_LEVELS:{}", json);
                                                }
                                            }
                                        },
                                        |err| eprintln!("Audio device error: {}", err),
                                        None,
                                    ),
                                    cpal::SampleFormat::U16 => device_clone.build_input_stream(
                                        &stream_config,
                                        move |data: &[u16], _: &cpal::InputCallbackInfo| {
                                            let mut buf = buffer.lock().unwrap();
                                            extend_buffer_mono_u16(&mut *buf, data, stream_ch);

                                            if is_recording_for_audio_lock.load(Ordering::Acquire) {
                                                let levels = audio_levels_interleaved_u16(
                                                    data,
                                                    stream_ch,
                                                    sample_rate,
                                                );
                                                let mut last_sent =
                                                    last_audio_level_sent_lock_clone
                                                        .lock()
                                                        .unwrap();
                                                if should_emit_audio_levels_throttled(
                                                    &mut *last_sent,
                                                    memo_audio_levels_interval_ms(),
                                                ) {
                                                    let json = json!(levels).to_string();
                                                    println_ui_flush!("AUDIO_LEVELS:{}", json);
                                                }
                                            }
                                        },
                                        |err| eprintln!("Audio device error: {}", err),
                                        None,
                                    ),
                                    _ => {
                                        eprintln!("Unsupported format");
                                        continue;
                                    }
                                };

                                match stream_result {
                                    Ok(stream) => match stream.play() {
                                        Ok(()) => {
                                            *recording_stream_clone.lock().unwrap() = Some(stream);
                                        }
                                        Err(error) => {
                                            eprintln!("Audio device error: failed to start selected input: {}", error);
                                            is_recording_clone.store(false, Ordering::SeqCst);
                                            *active_trigger_clone.lock().unwrap() = None;
                                        }
                                    },
                                    Err(error) => {
                                        eprintln!(
                                            "Audio device error: failed to open selected input: {}",
                                            error
                                        );
                                        is_recording_clone.store(false, Ordering::SeqCst);
                                        *active_trigger_clone.lock().unwrap() = None;
                                    }
                                }
                            }
                        }
                    }
                } else {
                    // Unlocking: stop recording
                    println!("🔓 Unlocked");
                    if is_recording_clone.load(Ordering::Acquire) {
                        // Manually trigger stop recording logic
                        let mut owner = active_trigger_clone.lock().unwrap();
                        if is_recording_clone
                            .compare_exchange(true, false, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                        {
                            let released_at = Instant::now();
                            let recording_id = format!("{}-{}", std::process::id(), NEXT_RECORDING_ID.fetch_add(1, Ordering::Relaxed));
                            segmenter_active_clone.store(false, Ordering::Release);
                            #[cfg(target_os = "macos")]
                            let completed = ticket.take();
                            {
                                #[cfg(target_os = "macos")]
                                capture::end_manual();
                                *owner = None;
                                drop(owner);
                            }
                            if !use_continuous_input {
                                recording_stream_clone.lock().unwrap().take();
                            }

                            stop_worker_live_feeder(&worker_feeder_active, &worker_feeder_handle);

                            let samples = {
                                let mut buf = audio_buffer_clone.lock().unwrap();
                                std::mem::take(&mut *buf)
                            };

                            if samples.is_empty() {
                                engine_clone.lock().unwrap().abort_live_stream();
                            }

                            let streaming_boundary = if streaming_enabled {
                                *segment_boundary_clone.lock().unwrap()
                            } else {
                                0
                            };

                            if !samples.is_empty() {
                                emit_saved_audio(&samples, sample_rate);

                                // Spawn transcription thread immediately for fastest response
                                let engine_for_thread = engine_clone.clone();
                                let perf_history = performance_history_clone.clone();
                                let segment_results_for_thread = segment_results_clone.clone();
                                let sample_count = samples.len();
                                let audio_duration = sample_count as f32 / sample_rate as f32;
                                let start_time = Instant::now();
                                std::thread::spawn(move || {
                                    println_ui_flush!(
                                        "⏹️  Stopped ({} samples, {:.2}s)",
                                        sample_count,
                                        audio_duration
                                    );
                                    println!("🔄 Transcribing...");
                                    let mut eng = engine_for_thread.lock().unwrap();

                                    // Capture application context and vocabulary before transcribing
                                    let context_started = Instant::now();
                                    let (app_name, window_title) =
                                        app_detection::get_application_context();
                                    eprintln!(
                                        "TIMING:context_lookup_ms={:.1}",
                                        context_started.elapsed().as_secs_f64() * 1000.0
                                    );

                                    let accumulated_segments = if streaming_boundary > 0 {
                                        std::mem::take(
                                            &mut *segment_results_for_thread.lock().unwrap(),
                                        )
                                    } else {
                                        Vec::new()
                                    };
                                    let pre_processed_count = accumulated_segments.len();

                                    let transcribe_start = Instant::now();
                                    let transcribe_result = if streaming_boundary > 0 {
                                        let final_text = if streaming_boundary < samples.len()
                                            && samples.len() - streaming_boundary
                                                >= sample_rate as usize
                                        {
                                            eng.transcribe(&samples[streaming_boundary..])
                                                .unwrap_or_default()
                                        } else if streaming_boundary < samples.len() {
                                            String::new()
                                        } else {
                                            String::new()
                                        };
                                        let mut parts = accumulated_segments;
                                        if !final_text.trim().is_empty() {
                                            parts.push(final_text.trim().to_string());
                                        }
                                        let combined = join_segments(&parts);
                                        if !has_meaningful_transcript(&combined) {
                                            eng.transcribe(&samples)
                                        } else {
                                            if pre_processed_count > 0 {
                                                eprintln!("[Streaming] {} segments pre-processed, final segment transcribed", pre_processed_count);
                                            }
                                            Ok(combined)
                                        }
                                    } else {
                                        eng.transcribe(&samples)
                                    };
                                    match transcribe_result {
                                        Ok(text) => {
                                            let transcribe_time = transcribe_start.elapsed();
                                            let realtime_factor =
                                                audio_duration / transcribe_time.as_secs_f32();

                                            // Update performance history
                                            {
                                                let mut history = perf_history.lock().unwrap();
                                                history
                                                    .push_back((audio_duration, realtime_factor));
                                                if history.len() > 10 {
                                                    history.pop_front();
                                                }
                                            }

                                            // Calculate rate of increase
                                            let rate_info = {
                                                let history = perf_history.lock().unwrap();
                                                let history_vec: Vec<(f32, f32)> =
                                                    history.iter().copied().collect();
                                                if history_vec.len() >= 2 {
                                                    if let Some(rate) =
                                                        calculate_rate_of_increase(&history_vec)
                                                    {
                                                        let predicted_30s =
                                                            history_vec.last().unwrap().1
                                                                + rate
                                                                    * (30.0
                                                                        - history_vec
                                                                            .last()
                                                                            .unwrap()
                                                                            .0);
                                                        let predicted_60s =
                                                            history_vec.last().unwrap().1
                                                                + rate
                                                                    * (60.0
                                                                        - history_vec
                                                                            .last()
                                                                            .unwrap()
                                                                            .0);
                                                        Some((rate, predicted_30s, predicted_60s))
                                                    } else {
                                                        None
                                                    }
                                                } else {
                                                    None
                                                }
                                            };

                                            if text.trim().is_empty() {
                                                println!("📝 (no speech detected)");
                                                println!(
                                                    "⏱️  Transcription: {:.2}ms ({:.2}x realtime)",
                                                    transcribe_time.as_secs_f32() * 1000.0,
                                                    realtime_factor
                                                );
                                                if let Some((rate, pred_30, pred_60)) = rate_info {
                                                    println!("📈 Rate: +{:.2}x per second | Predicted: {:.1}x @ 30s, {:.1}x @ 60s\n", rate, pred_30, pred_60);
                                                } else {
                                                    println!();
                                                }
                                            } else {
                                                // Process text to strip periods from short phrases
                                                let processed_text = strip_leading_dash_space(
                                                    &strip_trailing_signoffs(
                                                        &strip_periods_from_short_phrases(&text),
                                                    ),
                                                );

                                                // Output FINAL: JSON for Electron app integration
                                                let json_output = json!({
                                                    "rawTranscript": text,
                                                    "processedText": processed_text,
                                                    "wasProcessedByLLM": false,
                                            "context": { "dictationTiming": {
                                                "recordingId": recording_id,
                                                "backend": eng.name(),
                                                "releaseToFinalMs": released_at.elapsed().as_secs_f64() * 1000.0,
                                                "audioDurationMs": audio_duration as f64 * 1000.0,
                                                "fallbackUsed": std::env::var("MEMO_ASR_BACKEND").unwrap_or_default() == "nemotron" && !eng.name().contains("nemotron")
                                            } },
                                                    "appContext": {
                                                        "appName": app_name,
                                                        "windowTitle": window_title
                                                    }
                                                });
                                                println_ui_flush!("FINAL: {}", json_output);
                                                drop(eng);
                                                #[cfg(target_os = "macos")]
                                                if let Some(ticket) = completed {
                                                    ticket.finish(recording_id, app_name, window_title, text.clone(), samples, sample_rate);
                                                }

                                                let total_time = start_time.elapsed();
                                                println!("📝 {}", text);
                                                println!("⏱️  Transcription: {:.2}ms ({:.2}x realtime) | Total: {:.2}ms",
                                                        transcribe_time.as_secs_f32() * 1000.0,
                                                        realtime_factor,
                                                        total_time.as_secs_f32() * 1000.0);
                                                if let Some((rate, pred_30, pred_60)) = rate_info {
                                                    println!("📈 Rate: +{:.2}x per second | Predicted: {:.1}x @ 30s, {:.1}x @ 60s\n", rate, pred_30, pred_60);
                                                } else {
                                                    println!();
                                                }
                                            }
                                        }
                                        Err(e) => {
                                            let total_time = start_time.elapsed();
                                            eprintln!("❌ Error: {}", e);
                                            println!(
                                                "⏱️  Total time: {:.2}ms\n",
                                                total_time.as_secs_f32() * 1000.0
                                            );
                                        }
                                    }
                                });
                            }
                        }
                    }
                }
            }
            Err(e) => {
                eprintln!("Error: {:?}", e);
                return Err(e.into());
            }
        }
    }
}

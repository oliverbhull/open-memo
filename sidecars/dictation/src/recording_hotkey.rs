use rdev::Key;
use std::collections::HashSet;
use std::time::{Duration, Instant};

const DOUBLE_FN_GAP: Duration = Duration::from_millis(1000);

// Keep these physical key names aligned with electron/shared/recordingHotkey.ts.
const KEYS: &[(&str, Key)] = &[
    ("function", Key::Function),
    ("controlleft", Key::ControlLeft),
    ("controlright", Key::ControlRight),
    ("altleft", Key::Alt),
    ("altright", Key::AltGr),
    ("shiftleft", Key::ShiftLeft),
    ("shiftright", Key::ShiftRight),
    ("metaleft", Key::MetaLeft),
    ("metaright", Key::MetaRight),
    ("f1", Key::F1),
    ("f2", Key::F2),
    ("f3", Key::F3),
    ("f4", Key::F4),
    ("f5", Key::F5),
    ("f6", Key::F6),
    ("f7", Key::F7),
    ("f8", Key::F8),
    ("f9", Key::F9),
    ("f10", Key::F10),
    ("f11", Key::F11),
    ("f12", Key::F12),
    ("a", Key::KeyA),
    ("b", Key::KeyB),
    ("c", Key::KeyC),
    ("d", Key::KeyD),
    ("e", Key::KeyE),
    ("f", Key::KeyF),
    ("g", Key::KeyG),
    ("h", Key::KeyH),
    ("i", Key::KeyI),
    ("j", Key::KeyJ),
    ("k", Key::KeyK),
    ("l", Key::KeyL),
    ("m", Key::KeyM),
    ("n", Key::KeyN),
    ("o", Key::KeyO),
    ("p", Key::KeyP),
    ("q", Key::KeyQ),
    ("r", Key::KeyR),
    ("s", Key::KeyS),
    ("t", Key::KeyT),
    ("u", Key::KeyU),
    ("v", Key::KeyV),
    ("w", Key::KeyW),
    ("x", Key::KeyX),
    ("y", Key::KeyY),
    ("z", Key::KeyZ),
    ("0", Key::Num0),
    ("1", Key::Num1),
    ("2", Key::Num2),
    ("3", Key::Num3),
    ("4", Key::Num4),
    ("5", Key::Num5),
    ("6", Key::Num6),
    ("7", Key::Num7),
    ("8", Key::Num8),
    ("9", Key::Num9),
    ("space", Key::Space),
    ("return", Key::Return),
    ("tab", Key::Tab),
    ("backspace", Key::Backspace),
    ("delete", Key::Delete),
    ("capslock", Key::CapsLock),
    ("left", Key::LeftArrow),
    ("right", Key::RightArrow),
    ("up", Key::UpArrow),
    ("down", Key::DownArrow),
    ("home", Key::Home),
    ("end", Key::End),
    ("pageup", Key::PageUp),
    ("pagedown", Key::PageDown),
    ("backquote", Key::BackQuote),
    ("minus", Key::Minus),
    ("equal", Key::Equal),
    ("leftbracket", Key::LeftBracket),
    ("rightbracket", Key::RightBracket),
    ("backslash", Key::BackSlash),
    ("semicolon", Key::SemiColon),
    ("quote", Key::Quote),
    ("comma", Key::Comma),
    ("dot", Key::Dot),
    ("slash", Key::Slash),
];

fn is_modifier(key: Key) -> bool {
    matches!(key, Key::Function | Key::ControlLeft | Key::ControlRight | Key::Alt | Key::AltGr | Key::ShiftLeft | Key::ShiftRight | Key::MetaLeft | Key::MetaRight)
}

fn parse_key(raw: &str) -> Option<Key> {
    let raw = raw.trim().to_lowercase();
    let value = match raw.as_str() {
        "fn" => "function", "ctrl" => "controlleft", "cmd" | "command" => "metaleft",
        "shift" => "shiftleft", "alt" => "altleft", "enter" => "return", other => other,
    };
    KEYS.iter().find(|(name, _)| *name == value).map(|(_, key)| *key)
}

pub fn parse_shortcut(raw: &str) -> Option<Vec<Key>> {
    if raw.len() > 150 { return None; }
    let keys: Vec<Key> = raw.split('+').map(parse_key).collect::<Option<_>>()?;
    if keys.is_empty() || keys.len() > 5 || keys.iter().copied().collect::<HashSet<_>>().len() != keys.len()
        || keys.iter().filter(|key| !is_modifier(**key)).count() > 1 { return None; }
    Some(keys)
}

pub fn shortcut_names(keys: &[Key]) -> Option<Vec<String>> {
    let mut names = Vec::new();
    for (name, key) in KEYS {
        if keys.contains(key) { names.push((*name).to_string()); }
    }
    if names.len() != keys.len() { return None; }
    Some(names)
}

#[derive(Debug, PartialEq)]
pub enum ShortcutAction {
    Start, Stop, ToggleLock, OpenApp, StartGlass, StopGlass, CancelGlass, CancelTap,
    Capture { keys: Vec<String>, complete: bool },
    CancelCapture, UnsupportedCapture,
}

pub struct ShortcutListener {
    shortcut: Vec<Key>,
    lock_shortcut: Vec<Key>,
    pressed: HashSet<Key>,
    active: bool,
    lock_toggled: bool,
    pub capturing: bool,
    capture_complete: bool,
    captured: Vec<Key>,
    glass_enabled: bool,
    glass_shortcut: Vec<Key>,
    glass_active: bool,
    glass_consumed: bool,
    glass_double_fn: bool,
    launch_app: bool,
    fn_down: Option<Instant>,
    fn_tap: Option<Instant>,
}

impl ShortcutListener {
    pub fn new(shortcut: Vec<Key>) -> Self {
        Self { shortcut, lock_shortcut: vec![Key::Function, Key::ControlLeft], pressed: HashSet::new(), active: false, lock_toggled: false,
            capturing: false, capture_complete: false, captured: Vec::new(), glass_enabled: false, glass_shortcut: vec![Key::Function, Key::Alt],
            glass_active: false, glass_consumed: false, glass_double_fn: true, launch_app: false, fn_down: None, fn_tap: None }
    }
    pub fn enable_glass(&mut self, enabled: bool) { self.glass_enabled = enabled; }
    pub fn set_launch_app(&mut self, enabled: bool) { self.launch_app = enabled; self.reset(); }
    pub fn set_glass_shortcut(&mut self, shortcut: Vec<Key>) { self.glass_shortcut = shortcut; self.glass_double_fn = false; self.reset(); }
    pub fn configure_glass(&mut self, raw: &str) -> bool {
        if raw == "double-function" { self.glass_double_fn = true; self.reset(); return true; }
        if let Some(keys) = parse_shortcut(raw) { self.set_glass_shortcut(keys); return true; }
        false
    }
    pub fn diagnostic(&self) -> String {
        format!("enabled={} gesture={} tap_armed={} fn_held_ms={} pressed_count={} capturing={}", self.glass_enabled,
            if self.glass_double_fn { "double-function" } else { "custom-chord" }, self.fn_tap.is_some(),
            self.fn_down.map(|start| start.elapsed().as_millis()).unwrap_or(0), self.pressed.len(), self.capturing)
    }
    pub fn held(&self) -> bool { self.active }

    pub fn set_shortcuts(&mut self, shortcut: Vec<Key>, lock_shortcut: Vec<Key>) {
        self.shortcut = shortcut;
        self.lock_shortcut = lock_shortcut;
        self.reset();
    }

    pub fn set_capture(&mut self, enabled: bool) {
        self.capturing = enabled;
        self.reset();
    }

    fn reset(&mut self) {
        self.pressed.clear(); self.active = false; self.lock_toggled = false;
        self.captured.clear(); self.capture_complete = false;
        self.glass_active = false; self.glass_consumed = false; self.fn_down = None; self.fn_tap = None;
    }

    #[cfg(test)]
    pub fn event(&mut self, key: Key, down: bool, locked: bool) -> Option<ShortcutAction> {
        self.event_at(key, down, locked, Instant::now())
    }
    pub fn event_at(&mut self, key: Key, down: bool, locked: bool, now: Instant) -> Option<ShortcutAction> {
        // Unsupported system-generated events cannot be a configured shortcut,
        // and must not disarm a quick physical Fn gesture.
        if !self.capturing && matches!(key, Key::Unknown(_)) { return None; }
        if !self.capturing && self.glass_enabled {
            let mut next = self.pressed.clone();
            if down { next.insert(key); } else { next.remove(&key); }
            if self.glass_double_fn && !self.glass_active && !self.glass_consumed && !locked {
                if key == Key::Function && down && !self.pressed.contains(&Key::Function)
                    && self.pressed.iter().all(|key| !is_modifier(*key)) {
                    self.fn_down = Some(now);
                    if self.fn_tap.take().is_some_and(|tap| now.duration_since(tap) <= DOUBLE_FN_GAP) {
                        self.pressed = next; self.active = true; self.glass_active = true;
                        return Some(if self.launch_app { ShortcutAction::OpenApp } else { ShortcutAction::StartGlass });
                    }
                } else if key == Key::Function && !down {
                    let duration = self.fn_down.take().map(|start| now.duration_since(start));
                    if self.pressed.contains(&Key::Function) && self.pressed.iter().all(|key| !is_modifier(*key) || *key == Key::Function) && duration.is_some() {
                        // Recognition depends on the release-to-press interval,
                        // not how long the first press lasted. A deliberate short
                        // tap is discarded; a longer first hold remains dictation.
                        self.fn_tap = Some(now);
                        if duration.unwrap() <= Duration::from_millis(300) {
                            self.pressed = next; self.active = false;
                            return Some(ShortcutAction::CancelTap);
                        }
                    }
                } else if key != Key::Function && is_modifier(key) && down {
                    self.fn_down = None; self.fn_tap = None;
                }
            }
            let matches = |keys: &[Key]| keys.iter().all(|key| next.contains(key))
                && next.iter().all(|key| keys.contains(key));
            let glass_chord = if self.glass_double_fn {
                next.contains(&Key::Function) && next.iter().all(|key| !is_modifier(*key) || *key == Key::Function)
            }
                else { matches(&self.glass_shortcut)
                    || (self.glass_shortcut == vec![Key::Function, Key::Alt]
                        && matches(&[Key::Function, Key::AltGr])) };
            if self.glass_active {
                self.pressed = next;
                if !glass_chord {
                    self.glass_active = false; self.fn_down = None; self.fn_tap = None;
                    self.glass_consumed = !self.pressed.is_empty();
                    self.active = false;
                    return if self.launch_app { None } else { Some(if down { ShortcutAction::CancelGlass } else { ShortcutAction::StopGlass }) };
                }
                return None;
            }
            // Releasing one half of the chord must not start ordinary dictation
            // while the other half remains physically held.
            if self.glass_consumed {
                self.pressed = next;
                self.glass_consumed = !self.pressed.is_empty();
                return None;
            }
            if !self.glass_double_fn && glass_chord && !locked {
                self.pressed = next;
                self.active = true;
                self.glass_active = true;
                return Some(if self.launch_app { ShortcutAction::OpenApp } else { ShortcutAction::StartGlass });
            }
        }
        if self.capturing && key == Key::Escape && down {
            self.set_capture(false);
            return Some(ShortcutAction::CancelCapture);
        }
        if down {
            if !self.pressed.insert(key) { return None; } // Ignore key repeats.
        } else { self.pressed.remove(&key); }

        if self.capturing {
            if self.capture_complete { return None; }
            if !down && self.captured.is_empty() { return None; }
            if down && !self.captured.contains(&key) { self.captured.push(key); }
            let complete = !down && self.pressed.is_empty();
            // Only include simultaneously held keys, rather than sequential typing.
            if down { self.captured = self.pressed.iter().copied().collect(); }
            let names = shortcut_names(&self.captured);
            if complete {
                if let Some(keys) = names {
                    if parse_shortcut(&keys.join("+")).is_some() {
                        self.capture_complete = true;
                        return Some(ShortcutAction::Capture { keys, complete: true });
                    }
                }
                self.captured.clear();
                return Some(ShortcutAction::UnsupportedCapture);
            }
            return names.map(|keys| ShortcutAction::Capture { keys, complete: false });
        }

        let matches = |shortcut: &[Key]| shortcut.iter().all(|key| self.pressed.contains(key)) &&
            self.pressed.iter().all(|key| !is_modifier(*key) || shortcut.contains(key));
        let lock_active = matches(&self.lock_shortcut) ||
            (self.lock_shortcut.len() == 2 && self.lock_shortcut.contains(&Key::Function) && self.lock_shortcut.contains(&Key::ControlLeft) && matches(&[Key::Function, Key::ControlRight]));
        let active = matches(&self.shortcut);
        let was_active = self.active;
        self.active = active;
        if lock_active && !self.lock_toggled {
            self.lock_toggled = true;
            return Some(ShortcutAction::ToggleLock);
        }
        let had_lock_toggle = self.lock_toggled;
        if !lock_active && self.pressed.is_empty() { self.lock_toggled = false; }
        if active && !was_active && !had_lock_toggle { return Some(ShortcutAction::Start); }
        if !active && was_active && !locked && !had_lock_toggle { return Some(ShortcutAction::Stop); }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn listener(raw: &str) -> ShortcutListener { ShortcutListener::new(parse_shortcut(raw).unwrap()) }
    #[test]
    fn app_launcher_fires_once_on_second_fn_down_and_does_not_capture_the_second_press() {
        let mut l = listener("function"); l.enable_glass(true); l.set_launch_app(true);
        let t = Instant::now();
        assert_eq!(l.event_at(Key::Function,true,false,t),Some(ShortcutAction::Start));
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(40)),Some(ShortcutAction::CancelTap));
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(100)),Some(ShortcutAction::OpenApp));
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(150)),None);
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(200)),None);
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(1500)),Some(ShortcutAction::Start));
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(2000)),Some(ShortcutAction::Stop));
    }
    #[test]
    fn app_launcher_custom_chord_does_not_start_dictation_on_release() {
        let mut l = listener("function"); l.enable_glass(true); l.set_launch_app(true);
        l.configure_glass("metaleft+space");
        assert_eq!(l.event(Key::MetaLeft,true,false),None);
        assert_eq!(l.event(Key::Space,true,false),Some(ShortcutAction::OpenApp));
        assert_eq!(l.event(Key::Space,false,false),None);
        assert_eq!(l.event(Key::MetaLeft,false,false),None);
        assert_eq!(l.event(Key::Function,true,false),Some(ShortcutAction::Start));
    }
    #[test]
    fn app_launcher_does_not_override_a_locked_recording() {
        let mut l = listener("function"); l.enable_glass(true); l.set_launch_app(true);
        let t = Instant::now();
        for (down,ms) in [(true,0),(false,40),(true,100),(false,150)] {
            assert_ne!(l.event_at(Key::Function,down,true,t+Duration::from_millis(ms)),Some(ShortcutAction::OpenApp));
        }
    }
    #[test]
    fn double_fn_discards_first_tap_and_routes_only_the_held_second_press() {
        for tap_ms in [5, 15, 40, 180, 290] {
            for gap_ms in [1, 5, 15, 40, 250, 490, 750, 1000] {
                let mut l = listener("function"); l.enable_glass(true);
                let t = Instant::now();
                assert_eq!(l.event_at(Key::Function,true,false,t),Some(ShortcutAction::Start));
                assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(tap_ms)),Some(ShortcutAction::CancelTap));
                let second=t+Duration::from_millis(tap_ms+gap_ms);
                assert_eq!(l.event_at(Key::Function,true,false,second),Some(ShortcutAction::StartGlass));
                assert_eq!(l.event_at(Key::Function,true,false,second+Duration::from_millis(20)),None);
                assert_eq!(l.event_at(Key::Function,false,false,second+Duration::from_secs(2)),Some(ShortcutAction::StopGlass));
                assert_eq!(l.event_at(Key::Function,true,false,second+Duration::from_secs(3)),Some(ShortcutAction::Start));
            }
        }
    }
    #[test]
    fn system_key_events_between_fast_fn_presses_do_not_cancel_the_gesture() {
        let t=Instant::now(); let mut l=listener("function"); l.enable_glass(true);
        l.event_at(Key::Function,true,false,t);
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(20)),Some(ShortcutAction::CancelTap));
        assert_eq!(l.event_at(Key::Unknown(179),true,false,t+Duration::from_millis(21)),None);
        assert_eq!(l.event_at(Key::Unknown(179),false,false,t+Duration::from_millis(22)),None);
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(25)),Some(ShortcutAction::StartGlass));
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(1025)),Some(ShortcutAction::StopGlass));
    }
    #[test]
    fn ordinary_or_synthetic_letter_events_do_not_disarm_physical_double_fn() {
        let t=Instant::now(); let mut l=listener("function"); l.enable_glass(true);
        l.event_at(Key::Function,true,false,t);
        l.event_at(Key::Function,false,false,t+Duration::from_millis(20));
        l.event_at(Key::KeyV,true,false,t+Duration::from_millis(21));
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(25)),Some(ShortcutAction::StartGlass));
        assert_eq!(l.event_at(Key::KeyV,false,false,t+Duration::from_millis(26)),None);
        l.event_at(Key::KeyV,true,false,t+Duration::from_millis(30));
        l.event_at(Key::KeyV,false,false,t+Duration::from_millis(31));
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(1000)),Some(ShortcutAction::StopGlass));
    }
    #[test]
    fn unrelated_key_releases_do_not_disarm_double_fn() {
        let t=Instant::now();let mut l=listener("function");l.enable_glass(true);
        l.event_at(Key::Function,true,false,t);
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(179)),Some(ShortcutAction::CancelTap));
        // macOS can deliver an outstanding release after the Fn flags event.
        l.event_at(Key::ShiftLeft,false,false,t+Duration::from_millis(200));
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(278)),Some(ShortcutAction::StartGlass));
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(1931)),Some(ShortcutAction::StopGlass));
    }
    #[test]
    fn slow_or_interrupted_double_fn_remains_ordinary_dictation() {
        let t=Instant::now(); let mut l=listener("function"); l.enable_glass(true);
        l.event_at(Key::Function,true,false,t);
        l.event_at(Key::Function,false,false,t+Duration::from_millis(100));
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(1101)),Some(ShortcutAction::Start));
        l.event_at(Key::Function,false,false,t+Duration::from_millis(1150));
        l.event_at(Key::ShiftLeft,true,false,t+Duration::from_millis(1160));
        l.event_at(Key::ShiftLeft,false,false,t+Duration::from_millis(1170));
        assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(1180)),Some(ShortcutAction::Start));
    }
    #[test]
    fn a_longer_first_press_does_not_disable_the_second_fn_gesture() {
        for held_ms in [301, 500, 800, 1500] {
            let t=Instant::now(); let mut l=listener("function"); l.enable_glass(true);
            assert_eq!(l.event_at(Key::Function,true,false,t),Some(ShortcutAction::Start));
            assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(held_ms)),Some(ShortcutAction::Stop));
            assert_eq!(l.event_at(Key::Function,true,false,t+Duration::from_millis(held_ms+100)),Some(ShortcutAction::StartGlass));
            assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(held_ms+2100)),Some(ShortcutAction::StopGlass));
        }
    }
    #[test]
    fn double_fn_preserves_lock_and_cancels_on_other_keys() {
        let t=Instant::now();let mut l=listener("function");l.enable_glass(true);
        l.event_at(Key::Function,true,false,t);
        l.event_at(Key::Function,false,false,t+Duration::from_millis(50));
        l.event_at(Key::Function,true,false,t+Duration::from_millis(100));
        assert_eq!(l.event_at(Key::ControlLeft,true,false,t+Duration::from_millis(200)),Some(ShortcutAction::CancelGlass));
        assert_eq!(l.event_at(Key::Function,false,false,t+Duration::from_millis(250)),None);
        l.event_at(Key::ControlLeft,false,false,t+Duration::from_millis(260));
        l.event_at(Key::Function,true,false,t+Duration::from_secs(1));
        assert_eq!(l.event_at(Key::ControlLeft,true,false,t+Duration::from_millis(1100)),Some(ShortcutAction::ToggleLock));
        assert_ne!(l.event_at(Key::Function,false,true,t+Duration::from_millis(1150)),Some(ShortcutAction::CancelTap));
    }
    #[test]
    fn glass_fn_option_works_in_either_press_and_release_order() {
        for option in [Key::Alt, Key::AltGr] {
            for option_first in [false, true] {
                for release_option_first in [false, true] {
                    let mut l = listener("function"); l.enable_glass(true); l.configure_glass("function+altleft");
                    let (first, second) = if option_first { (option, Key::Function) } else { (Key::Function, option) };
                    assert_eq!(l.event(first, true, false), if option_first { None } else { Some(ShortcutAction::Start) });
                    assert_eq!(l.event(second, true, false), Some(ShortcutAction::StartGlass));
                    assert_eq!(l.event(second, true, false), None); // repeats cannot resubmit
                    let (first_up, second_up) = if release_option_first { (option, Key::Function) } else { (Key::Function, option) };
                    assert_eq!(l.event(first_up, false, false), Some(ShortcutAction::StopGlass));
                    assert_eq!(l.event(second_up, false, false), None);
                    assert_eq!(l.event(Key::Function, true, false), Some(ShortcutAction::Start));
                    assert_eq!(l.event(Key::Function, false, false), Some(ShortcutAction::Stop));
                }
            }
        }
    }
    #[test]
    fn glass_other_modifier_cancels_without_submitting_or_locking() {
        let mut l = listener("function"); l.enable_glass(true); l.configure_glass("function+altleft");
        l.event(Key::Function,true,false);
        assert_eq!(l.event(Key::Alt,true,false),Some(ShortcutAction::StartGlass));
        assert_eq!(l.event(Key::ControlLeft,true,false),Some(ShortcutAction::CancelGlass));
        assert_eq!(l.event(Key::Alt,false,false),None);
        assert_eq!(l.event(Key::Function,false,false),None);
        assert_eq!(l.event(Key::ControlLeft,false,false),None);
        assert_eq!(l.event(Key::Function,true,false),Some(ShortcutAction::Start));
    }
    #[test]
    fn glass_shortcut_is_opt_in_and_never_converts_a_locked_recording() {
        let mut l = listener("function");
        l.event(Key::Alt,true,false);
        assert_ne!(l.event(Key::Function,true,false),Some(ShortcutAction::StartGlass));
        let mut l = listener("function"); l.enable_glass(true); l.configure_glass("function+altleft");
        l.event(Key::Alt,true,true);
        assert_ne!(l.event(Key::Function,true,true),Some(ShortcutAction::StartGlass));
    }
    #[test]
    fn custom_glass_shortcut_replaces_default_and_survives_other_shortcut_changes() {
        let mut l = listener("function"); l.enable_glass(true); l.configure_glass("function+altleft");
        l.set_glass_shortcut(parse_shortcut("metaleft+space").unwrap());
        l.set_shortcuts(vec![Key::Function], vec![Key::Function,Key::ControlLeft]);
        assert_eq!(l.event(Key::MetaLeft,true,false),None);
        assert_eq!(l.event(Key::Space,true,false),Some(ShortcutAction::StartGlass));
        assert_eq!(l.event(Key::Space,false,false),Some(ShortcutAction::StopGlass));
        assert_eq!(l.event(Key::MetaLeft,false,false),None);
        l.event(Key::Alt,true,false);
        assert_ne!(l.event(Key::Function,true,false),Some(ShortcutAction::StartGlass));
    }
    #[test]
    fn validates_shortcuts() {
        assert!(parse_shortcut("metaleft+shiftleft+space").is_some());
        assert!(parse_shortcut("fn").is_some());
        for invalid in ["", "unknown", "a+b", "fn+fn", "controlleft+"] { assert!(parse_shortcut(invalid).is_none()); }
    }
    #[test]
    fn captures_fn_and_combinations_without_recording() {
        let mut l = listener("function"); l.enable_glass(true); l.set_capture(true);
        assert_eq!(l.event(Key::Function, true, false), Some(ShortcutAction::Capture { keys: vec!["function".into()], complete: false }));
        assert_eq!(l.event(Key::Function, false, false), Some(ShortcutAction::Capture { keys: vec!["function".into()], complete: true }));
        l.set_capture(true);
        l.event(Key::MetaLeft, true, false); l.event(Key::ShiftLeft, true, false); l.event(Key::Space, true, false);
        l.event(Key::MetaLeft, false, false); l.event(Key::Space, false, false);
        assert_eq!(l.event(Key::ShiftLeft, false, false), Some(ShortcutAction::Capture { keys: vec!["shiftleft".into(), "metaleft".into(), "space".into()], complete: true }));
    }
    #[test]
    fn chord_starts_once_and_stops_when_any_required_key_is_released() {
        let mut l = listener("metaleft+shiftleft+space");
        assert_eq!(l.event(Key::Space, true, false), None);
        assert_eq!(l.event(Key::MetaLeft, true, false), None);
        assert_eq!(l.event(Key::ShiftLeft, true, false), Some(ShortcutAction::Start));
        assert_eq!(l.event(Key::Space, true, false), None);
        assert_eq!(l.event(Key::MetaLeft, false, false), Some(ShortcutAction::Stop));
        assert_eq!(l.event(Key::Space, false, false), None);
    }
    #[test]
    fn lock_works_in_either_order_and_does_not_stop_on_release() {
        for control_first in [false, true] {
            let mut l = listener("function");
            let (first, second) = if control_first { (Key::ControlLeft, Key::Function) } else { (Key::Function, Key::ControlLeft) };
            l.event(first, true, false);
            assert_eq!(l.event(second, true, false), Some(ShortcutAction::ToggleLock));
            assert_eq!(l.event(Key::Function, false, true), None);
        }
        let mut l = listener("controlleft+space");
        l.set_shortcuts(parse_shortcut("controlleft+space").unwrap(), parse_shortcut("controlleft+controlright+space").unwrap());
        l.event(Key::ControlLeft, true, false);
        assert_eq!(l.event(Key::Space, true, false), Some(ShortcutAction::Start));
        assert_eq!(l.event(Key::ControlRight, true, false), Some(ShortcutAction::ToggleLock));
        let mut l = listener("function");
        l.event(Key::ControlRight, true, false);
        assert_eq!(l.event(Key::Function, true, false), Some(ShortcutAction::ToggleLock));
    }
    #[test]
    fn escape_cancels_and_unsupported_keys_cannot_replace_the_shortcut() {
        let mut l = listener("function"); l.enable_glass(true); l.set_capture(true);
        assert_eq!(l.event(Key::Unknown(999), true, false), None);
        assert_eq!(l.event(Key::Unknown(999), false, false), Some(ShortcutAction::UnsupportedCapture));
        assert_eq!(l.event(Key::Escape, true, false), Some(ShortcutAction::CancelCapture));
        assert_eq!(l.event(Key::Function, true, false), Some(ShortcutAction::Start));
    }
    #[test]
    fn recording_lock_can_use_an_independent_binding() {
        let mut l = listener("metaleft+space");
        l.set_shortcuts(parse_shortcut("metaleft+space").unwrap(), parse_shortcut("f8").unwrap());
        assert_eq!(l.event(Key::F8, true, false), Some(ShortcutAction::ToggleLock));
        assert_eq!(l.event(Key::F8, false, true), None);
        assert_eq!(l.event(Key::F8, true, true), Some(ShortcutAction::ToggleLock));
        l.event(Key::F8, false, false);
        l.event(Key::MetaLeft, true, false);
        assert_eq!(l.event(Key::Space, true, false), Some(ShortcutAction::Start));
        assert_eq!(l.event(Key::Space, false, false), Some(ShortcutAction::Stop));
    }
}

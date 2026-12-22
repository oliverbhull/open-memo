// Read AppKit's actual camera boundaries on the main thread in the geometry
// probe, without starting a microphone, keyboard listener or speech worker.
use objc::{class, msg_send, runtime::Object, sel, sel_impl};

#[repr(C)]
#[derive(Default, Copy, Clone)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[link(name = "AppKit", kind = "framework")]
extern "C" {}

pub fn print_insets() {
    objc::rc::autoreleasepool(|| unsafe {
        let screens: *mut Object = msg_send![class!(NSScreen), screens];
        let count: usize = msg_send![screens, count];
        for i in 0..count {
            let screen: *mut Object = msg_send![screens, objectAtIndex:i];
            let left: Rect = msg_send![screen, auxiliaryTopLeftArea];
            let right: Rect = msg_send![screen, auxiliaryTopRightArea];
            if left.width > 0.0 && right.width > 0.0 && left.height > 0.0 {
                println!("{}", serde_json::json!({
                    "left":left.width,
                    "right":right.width,
                    "height":left.height
                }));
                return;
            }
        }
        println!("null");
    });
}

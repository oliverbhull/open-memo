//! Private Core Audio global mono process tap (macOS 14.2+).
//! Only the owning thread touches the HAL objects. The IOProc hands off
//! bounded PCM blocks without waiting for speech detection or transcription.
#![allow(unknown_lints, unexpected_cfgs)] // objc 0.2 macros check the legacy cargo-clippy feature.
use objc::{
    class, msg_send,
    runtime::{Class, Object, YES},
    sel, sel_impl,
};
use std::sync::Arc;
use std::{
    ffi::c_void,
    mem::size_of,
    ptr,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender, SyncSender},
    },
    time::{Duration, Instant},
};

type Id = *mut Object;
type Handle = *mut c_void;
type Destroy = unsafe extern "C" fn(u32) -> i32;
type Proc =
    unsafe extern "C" fn(u32, Handle, *const Buffers, Handle, Handle, Handle, Handle) -> i32;

#[repr(C)]
struct Buffers {
    count: u32,
    first: Buffer,
}
#[repr(C)]
struct Buffer {
    channels: u32,
    bytes: u32,
    data: *const f32,
}
#[derive(Default, PartialEq, Clone, Copy)]
#[repr(C)]
struct Format {
    rate: f64,
    id: u32,
    flags: u32,
    packet_bytes: u32,
    packet_frames: u32,
    frame_bytes: u32,
    channels: u32,
    bits: u32,
    reserved: u32,
}

#[link(name = "Foundation", kind = "framework")]
#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn dlsym(handle: Handle, name: *const i8) -> Handle;
    fn AudioHardwareCreateAggregateDevice(dict: Id, id: *mut u32) -> i32;
    fn AudioHardwareDestroyAggregateDevice(id: u32) -> i32;
    fn AudioDeviceCreateIOProcID(device: u32, proc: Proc, ctx: Handle, id: *mut Handle) -> i32;
    fn AudioDeviceDestroyIOProcID(device: u32, id: Handle) -> i32;
    fn AudioDeviceStart(device: u32, id: Handle) -> i32;
    fn AudioDeviceStop(device: u32, id: Handle) -> i32;
    fn AudioObjectGetPropertyData(
        id: u32,
        address: *const u32,
        qualifier_size: u32,
        qualifier: Handle,
        size: *mut u32,
        data: Handle,
    ) -> i32;
}

fn read<T: Default>(id: u32, selector: &[u8; 4]) -> Option<T> {
    let address = [
        u32::from_be_bytes(*selector),
        u32::from_be_bytes(*b"glob"),
        0,
    ];
    let mut value = T::default();
    let mut size = size_of::<T>() as u32;
    let rc = unsafe {
        AudioObjectGetPropertyData(
            id,
            address.as_ptr(),
            0,
            ptr::null_mut(),
            &mut size,
            (&mut value as *mut T).cast(),
        )
    };
    (rc == 0 && size == size_of::<T>() as u32).then_some(value)
}

fn route() -> [(u32, f64); 2] {
    [b"dOut", b"sOut"].map(|key| {
        let id = read(1, key).unwrap_or(0);
        (id, read(id, b"nsrt").unwrap_or(0.0))
    })
}

fn playback() -> bool {
    let address = [
        u32::from_be_bytes(*b"prs#"),
        u32::from_be_bytes(*b"glob"),
        0,
    ];
    let mut ids = [0u32; 1024];
    let mut size = 4096;
    let rc = unsafe {
        AudioObjectGetPropertyData(
            1,
            address.as_ptr(),
            0,
            ptr::null_mut(),
            &mut size,
            ids.as_mut_ptr().cast(),
        )
    };
    rc == 0
        && ids
            .iter()
            .take(size as usize / 4)
            .any(|&id| read::<u32>(id, b"piro") == Some(1))
}

const BLOCK: usize = 1024;
struct Context {
    send: SyncSender<([i16; BLOCK], usize)>,
    failed: AtomicBool,
}

unsafe extern "C" fn audio(
    _: u32,
    _: Handle,
    input: *const Buffers,
    _: Handle,
    _: Handle,
    _: Handle,
    ctx: Handle,
) -> i32 {
    let context = &*(ctx as *const Context);
    if input.is_null() || (*input).count == 0 {
        return 0;
    }
    let buf = &(*input).first;
    if buf.bytes == 0 {
        return 0;
    }
    if (*input).count != 1
        || buf.channels != 1
        || buf.bytes % 4 != 0
        || buf.data.is_null()
        || buf.data.align_offset(4) != 0
    {
        context.failed.store(true, Ordering::Release);
        return 0;
    }
    for chunk in std::slice::from_raw_parts(buf.data, buf.bytes as usize / 4).chunks(BLOCK) {
        let mut samples = [0i16; BLOCK];
        for (out, sample) in samples.iter_mut().zip(chunk) {
            *out = (*sample * 32768.) as i16;
        }
        if context.send.try_send((samples, chunk.len())).is_err() {
            context.failed.store(true, Ordering::Release);
            break;
        }
    }
    0
}

struct Tap {
    destroy: Destroy,
    tap: u32,
    device: u32,
    proc: Handle,
    ctx: Option<Arc<Context>>,
}

impl Drop for Tap {
    fn drop(&mut self) {
        unsafe {
            if !self.proc.is_null() {
                AudioDeviceStop(self.device, self.proc);
                if AudioDeviceDestroyIOProcID(self.device, self.proc) != 0 {
                    // Never free callback storage if HAL failed to detach.
                    std::mem::forget(self.ctx.take());
                }
            }
            if self.device != 0 {
                AudioHardwareDestroyAggregateDevice(self.device);
            }
            if self.tap != 0 {
                (self.destroy)(self.tap);
            }
        }
    }
}

unsafe fn string(bytes: &'static [u8]) -> Id {
    msg_send![class!(NSString),stringWithUTF8String:bytes.as_ptr().cast::<i8>()]
}

fn check(code: i32, action: &str) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!(
            "Cannot {action} ({code}). Check System Audio Recording permission."
        ))
    }
}

unsafe fn open(ctx: Arc<Context>) -> Result<(Tap, Format), String> {
    // Resolve newer functions at runtime so older systems can use mic only.
    let unsupported =
        "System audio requires macOS 14.2 or later. Turn it off to use microphone capture.";
    let class = Class::get("CATapDescription").ok_or(unsupported)?;
    let create = dlsym(
        -2isize as Handle,
        b"AudioHardwareCreateProcessTap\0".as_ptr().cast(),
    );
    let destroy = dlsym(
        -2isize as Handle,
        b"AudioHardwareDestroyProcessTap\0".as_ptr().cast(),
    );
    if create.is_null() || destroy.is_null() {
        return Err(unsupported.into());
    }
    let create: unsafe extern "C" fn(Id, *mut u32) -> i32 = std::mem::transmute(create);
    let mut tap = Tap {
        destroy: std::mem::transmute::<Handle, Destroy>(destroy),
        tap: 0,
        device: 0,
        proc: ptr::null_mut(),
        ctx: Some(ctx),
    };
    let empty: Id = msg_send![class!(NSArray), array];
    let desc: Id = msg_send![class, alloc];
    let desc: Id = msg_send![desc,initMonoGlobalTapButExcludeProcesses:empty];
    if desc.is_null() {
        return Err(unsupported.into());
    }
    let _: Id = msg_send![desc, autorelease];
    let name = string(b"Memo system audio\0");
    let _: () = msg_send![desc,setName:name];
    let _: () = msg_send![desc,setPrivate:YES];
    let _: () = msg_send![desc,setMuteBehavior:0isize];
    check(create(desc, &mut tap.tap), "create system tap")?;
    let format = read::<Format>(tap.tap, b"tfmt").ok_or("Cannot read system format.")?;
    if format.id != u32::from_be_bytes(*b"lpcm")
        || format.channels != 1
        || format.frame_bytes != 4
        || format.bits != 32
        || format.flags & 3 != 1
        || !(8000.0..=192000.0).contains(&format.rate)
    {
        return Err("Unsupported system audio format.".into());
    }
    let uuid: Id = msg_send![desc, UUID];
    let uid: Id = msg_send![uuid, UUIDString];
    let yes: Id = msg_send![class!(NSNumber),numberWithBool:YES];
    let sub: Id = msg_send![class!(NSMutableDictionary), dictionary];
    let _: () = msg_send![sub,setObject:uid forKey:string(b"uid\0")];
    let _: () = msg_send![sub,setObject:yes forKey:string(b"drift\0")];
    let list: Id = msg_send![class!(NSArray),arrayWithObject:sub];
    let aggregate: Id = msg_send![class!(NSMutableDictionary), dictionary];
    let uuid: Id = msg_send![class!(NSUUID), UUID];
    let device_uid: Id = msg_send![uuid, UUIDString];
    for (key, val) in [
        (&b"name\0"[..], name),
        (b"uid\0", device_uid),
        (b"private\0", yes),
        (b"tapautostart\0", yes),
        (b"taps\0", list),
    ] {
        let _: () = msg_send![aggregate,setObject:val forKey:string(key)];
    }
    check(
        AudioHardwareCreateAggregateDevice(aggregate, &mut tap.device),
        "create system audio device",
    )?;
    let data = Arc::as_ptr(tap.ctx.as_ref().unwrap()).cast_mut();
    check(
        AudioDeviceCreateIOProcID(tap.device, audio, data.cast(), &mut tap.proc),
        "attach system audio",
    )?;
    check(AudioDeviceStart(tap.device, tap.proc), "start system audio")?;
    Ok((tap, format))
}

pub fn run(
    stop: Receiver<()>,
    ready: Sender<Result<(), String>>,
    submit: impl Fn(&[i16], u32) + Send + Sync + 'static,
) {
    let mut first = true;
    'restart: loop {
        if !matches!(stop.try_recv(), Err(mpsc::TryRecvError::Empty)) {
            return;
        }
        let (send, rx) = mpsc::sync_channel(256);
        let ctx = Arc::new(Context {
            send,
            failed: AtomicBool::new(false),
        });
        let initial = route();
        let (tap, format) = match objc::rc::autoreleasepool(|| unsafe { open(ctx) }) {
            Ok(session) => session,
            Err(e) => {
                let _ = ready.send(Err(e));
                return;
            }
        };
        if first && ready.send(Ok(())).is_err() {
            return;
        }
        first = false;
        let mut checked = Instant::now();
        let mut last = checked;
        loop {
            if !matches!(stop.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                drop(tap);
                for (samples, n) in rx.try_iter() {
                    submit(&samples[..n], format.rate as u32);
                }
                return;
            }
            if tap.ctx.as_ref().unwrap().failed.load(Ordering::Acquire) {
                let _ = ready.send(Err(
                    "System audio format changed or the recorder fell behind.".into(),
                ));
                return;
            }
            if let Ok((samples, n)) = rx.recv_timeout(Duration::from_millis(50)) {
                last = Instant::now();
                submit(&samples[..n], format.rate as u32);
            }
            if checked.elapsed() >= Duration::from_secs(1) {
                checked = Instant::now();
                if route() != initial || read::<Format>(tap.tap, b"tfmt") != Some(format) {
                    continue 'restart;
                }
                if last.elapsed() > Duration::from_secs(5) {
                    if playback() {
                        let _ = ready.send(Err(
                            "System audio stopped during playback. Check recording permission."
                                .into(),
                        ));
                        return;
                    }
                    last = checked;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn callback_converts_float_chunks_and_flags_overflow() {
        let (send, receive) = mpsc::sync_channel(1);
        let mut context = Context {
            send,
            failed: AtomicBool::new(false),
        };
        let input = [-1.2, 0., 0.5, 1.2];
        let data = Buffers {
            count: 1,
            first: Buffer {
                channels: 1,
                bytes: 16,
                data: input.as_ptr(),
            },
        };
        let nil = ptr::null_mut();
        for _ in 0..2 {
            unsafe {
                audio(
                    0,
                    nil,
                    &data,
                    nil,
                    nil,
                    nil,
                    (&mut context as *mut Context).cast(),
                );
            }
        }
        let (samples, n) = receive.try_recv().unwrap();
        assert_eq!(&samples[..n], &[-32768, 0, 16384, 32767]);
        assert!(context.failed.load(Ordering::Acquire));
    }
}

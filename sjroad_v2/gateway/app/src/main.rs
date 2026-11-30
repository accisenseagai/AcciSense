//! AcciSense camera gateway. Double-click accisense-gateway.exe (in sjroad_v2\gateway), or on a Mac
//! "AcciSense Gateway.app" (in sjroad_v2/gateway). A window walks through
//! setup, one step at a time:
//!   1. the Supabase URL and service key (asked once, saved in sjroad_v2\supabase.env),
//!   2. MediaMTX (downloaded once, checked against its published SHA-256),
//!   3. Tailscale: install, sign in, Funnel for the video port. When Tailscale needs a person (sign in, allow Funnel)
//!      the step shows what to do and the link to click,
//!   4. the public https://<pc>.ts.net address, saved in the dashboard by itself.
//! Then every 10 s it keeps MediaMTX in sync with the RTSP addresses admins enter in the dashboard, and runs the
//! accident scanner (detect_accidents.py) on every streaming camera, uploading its alerts under that camera.
//!
//! Closing the window stops everything it started (MediaMTX, the scanners): on Windows they are in this program's job
//! object; on a Mac they are in its process group, which is ended when the window closes.
//! Several gateways (on several PCs) can run at once: each takes the cameras the dashboard assigns to it.
//! From a terminal: --once (one sync pass, printed, no window), --no-tailscale (keep the dashboard's address).
#![windows_subsystem = "windows"]

mod core;
mod machine;
mod gui;
mod rtsp;
mod scan;
mod theme;

use std::sync::{Arc, Mutex};

fn main() {
    kill_children_on_exit();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--once" || a == "--no-tailscale" || a == "-h" || a == "--help") {
        attach_console();
        if args.iter().any(|a| a == "-h" || a == "--help") {
            println!("accisense-gateway [--once] [--no-tailscale]\n  (no options)    the setup window\n  --once          one sync pass, printed here, then exit\n  --no-tailscale  skip the Tailscale Funnel setup and keep the gateway address set in the dashboard");
            return;
        }
        let hub = Arc::new(Mutex::new(core::Hub::new(true)));
        core::run(hub.clone(), args.iter().any(|a| a == "--once"), args.iter().any(|a| a == "--no-tailscale"));
        let failed = hub.lock().unwrap().stopped.is_some();
        end_children();
        std::process::exit(if failed { 1 } else { 0 });
    }
    let hub = Arc::new(Mutex::new(core::Hub::new(false)));
    if let Err(error) = gui::launch(hub) {
        eprintln!("{error}");
    }
    end_children();
}

/// Every process this one starts (MediaMTX, the scanners and their ffmpeg) joins its job object, and Windows ends
/// them all when this process ends, however it ends.
#[cfg(windows)]
fn kill_children_on_exit() {
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info as *const _ as *const _, std::mem::size_of_val(&info) as u32);
        AssignProcessToJobObject(job, GetCurrentProcess());
        // the handle stays open until the process ends: that is what ends the children
    }
}

/// A Mac: this program leads its own process group, which MediaMTX, the scanners and their ffmpeg join.
#[cfg(unix)]
fn kill_children_on_exit() {
    unsafe {
        libc::setpgid(0, 0); // fails harmlessly when it already leads a session (started from Finder)
    }
}

/// Windows ends the job's processes by itself. A Mac: SIGTERM to the whole group, this process excepted.
fn end_children() {
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGTERM, libc::SIG_IGN);
        libc::kill(0, libc::SIGTERM);
    }
}

/// A windows-subsystem program has no console: borrow the terminal's when run from one.
#[cfg(not(windows))]
fn attach_console() {}

#[cfg(windows)]
fn attach_console() {
    use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

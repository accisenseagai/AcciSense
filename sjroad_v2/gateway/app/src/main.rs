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

mod bundle;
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
    // CI: can this build reach an HTTPS address (the Supabase project) at all? Any HTTP answer, even 401, is a yes.
    if let Some(i) = args.iter().position(|a| a == "--tls-check") {
        attach_console();
        let url = args.get(i + 1).cloned().unwrap_or_default();
        let started = std::time::Instant::now();
        let ok = match core::agent(20, 0).get(&url).call() {
            Ok(r) => { println!("{url}: HTTP {} in {:.1} s", r.status(), started.elapsed().as_secs_f64()); true }
            Err(ureq::Error::Status(code, _)) => { println!("{url}: HTTP {code} in {:.1} s", started.elapsed().as_secs_f64()); true }
            Err(e) => { println!("{url}: FAILED after {:.1} s: {e}", started.elapsed().as_secs_f64()); false }
        };
        std::process::exit(if ok { 0 } else { 1 });
    }
    if args.iter().any(|a| a == "--setup-scanner") {
        attach_console();
        std::process::exit(setup_scanner());
    }
    if args.iter().any(|a| a == "--once" || a == "--no-tailscale" || a == "-h" || a == "--help") {
        attach_console();
        if args.iter().any(|a| a == "-h" || a == "--help") {
            println!("accisense-gateway [--once] [--no-tailscale]\n  (no options)    the setup window\n  --once          one sync pass, printed here, then exit\n  --no-tailscale  skip the Tailscale Funnel setup and keep the gateway address set in the dashboard\n  --setup-scanner (Mac app) install the scanner's Python and packages now, then check them");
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

/// The Mac app's first-run scanner setup, from a terminal (and CI): install, then check that the detector loads,
/// PyTorch sees its device and ffmpeg can encode H.264. Exit code 0 when all is well.
fn setup_scanner() -> i32 {
    let hub = Arc::new(Mutex::new(core::Hub::new(true)));
    let base = core::base_dir();
    let Some(sj) = base.parent().filter(|p| p.join("detect_accidents.py").exists()).map(|p| p.to_path_buf()) else {
        eprintln!("no detector next to {} (this is for the Mac app)", base.display());
        return 1;
    };
    if let Err(e) = bundle::ensure_python(&sj, &hub) {
        eprintln!("{e}");
        return 1;
    }
    let python = bundle::venv_python(&sj);
    let bin = python.parent().map(|p| p.display().to_string()).unwrap_or_default();
    let check = "import torch, cv2, numpy, ultralytics, subprocess, detect_accidents\n\
        mps = getattr(torch.backends, 'mps', None)\n\
        print('torch', torch.__version__, 'cv2', cv2.__version__, 'numpy', numpy.__version__, 'ultralytics', ultralytics.__version__)\n\
        print('device', 'mps' if mps and mps.is_available() else 'cpu')\n\
        enc = subprocess.run(['ffmpeg', '-hide_banner', '-encoders'], capture_output=True, text=True).stdout\n\
        print('h264 encoders', [e for e in ('h264_videotoolbox', 'libx264') if e in enc])\n\
        assert 'libx264' in enc or 'h264_videotoolbox' in enc, 'ffmpeg has no H.264 encoder'\n\
        import ultralytics as u; u.YOLO('accm.pt'); u.YOLO('damage.pt'); print('models load')";
    let status = std::process::Command::new(&python)
        .args(["-c", check])
        .current_dir(&sj)
        .env("PATH", format!("{bin}:{}", std::env::var("PATH").unwrap_or_default()))
        .status();
    match status {
        Ok(s) if s.success() => 0,
        other => {
            eprintln!("scanner check failed: {other:?}");
            1
        }
    }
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

//! The Mac app carries the whole accident scanner (detector, uploader, models) in Contents/Resources/scanner. On a
//! Mac it runs from ~/Library/Application Support/AcciSense, laid out like the repo so the rest of the gateway works
//! unchanged:
//!   sjroad_v2/                 detect_accidents.py, upload_supabase.py, demo_runner.py, accm.pt, damage.pt (copied
//!                              from the app at every start, so a new app version brings a new detector)
//!   sjroad_v2/gateway/         MediaMTX, gateway_id.txt, state (the gateway's own folder)
//!   sjroad_v2/venv/            Python with PyTorch, ultralytics, OpenCV, ffmpeg and yt-dlp, set up on first run
//!   sjroad_v2/incidents_live/  the scanners' logs and alerts
//!   python/                    a standalone Python (python-build-standalone, pinned, checksum checked)
//! Nothing here runs on Windows, where the .exe sits in sjroad_v2\gateway next to a venv made by hand.

use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use sha2::{Digest, Sha256};

use crate::core::{agent, log, step, Res, Shared, St, SCANNER};

const PY_RELEASE: &str = "20261124";
const PY_VERSION: &str = "3.12.16";
// (archive, SHA-256) from the release's SHA256SUMS
const PY_DOWNLOAD: (&str, &str) = if cfg!(target_arch = "aarch64") {
    ("aarch64-apple-darwin-install_only.tar.gz", "431b99a9c2cdd37ad9b06e425be0e520d2dbce0552abe454257abef592fe3634")
} else {
    ("x86_64-apple-darwin-install_only.tar.gz", "ccce24cfd3f56f62561d2c9480fcc567ca3a9bac68450cd73e11aeb631befa1f")
};
/// What the scanner needs. Apple silicon: current PyTorch (with the Mac GPU, "mps"). Intel Macs: PyTorch 2.2.2 is
/// the last build for them, and it needs NumPy 1 (so an OpenCV built for NumPy 1); it runs on the CPU only.
const PACKAGES: &[&str] = if cfg!(target_arch = "aarch64") {
    &["ultralytics>=8.4", "opencv-python>=4.10", "numpy>=2.0", "requests", "imageio-ffmpeg", "yt-dlp"]
} else {
    &["torch==2.2.2", "torchvision==0.17.2", "numpy<2", "opencv-python<4.11", "ultralytics>=8.4", "requests", "imageio-ffmpeg", "yt-dlp"]
};
pub const SCANNER_FILES: &[&str] = &["detect_accidents.py", "upload_supabase.py", "demo_runner.py", "training_sync.py", "accm.pt", "damage.pt"];

/// Contents/Resources/scanner of the running app, when there is one (the Mac app; never the Windows .exe).
pub fn bundled_scanner() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.parent()?.join("Resources").join("scanner");
    dir.join("detect_accidents.py").exists().then_some(dir)
}

pub fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Library").join("Application Support").join("AcciSense")
}

/// The Mac app's gateway folder, with the scanner files brought up to date from the app. None outside the Mac app.
pub fn prepare() -> Option<PathBuf> {
    let from = bundled_scanner()?;
    let sj = home().join("sjroad_v2");
    let gateway = sj.join("gateway");
    fs::create_dir_all(&gateway).ok()?;
    for name in SCANNER_FILES {
        let (src, dst) = (from.join(name), sj.join(name));
        let same = fs::metadata(&src).ok().map(|m| m.len()) == fs::metadata(&dst).ok().map(|m| m.len())
            && fs::read(&src).ok() == fs::read(&dst).ok();
        if !same {
            let _ = fs::copy(&src, &dst);
        }
    }
    Some(gateway)
}

pub fn venv_python(sj: &Path) -> PathBuf {
    sj.join("venv").join("bin").join("python")
}

fn ready_marker(sj: &Path) -> PathBuf {
    sj.join("venv").join(".accisense-packages")
}

fn wanted() -> String {
    format!("python {PY_VERSION}\n{}", PACKAGES.join("\n"))
}

/// Is the scanner's Python set up (with this app version's package list)?
pub fn python_ready(sj: &Path) -> bool {
    venv_python(sj).exists() && fs::read_to_string(ready_marker(sj)).is_ok_and(|t| t == wanted())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Runs a setup command, showing its latest output line in the step; Err with its last lines when it fails.
fn run_shown(hub: &Shared, what: &str, cmd: &mut Command) -> Res<()> {
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("{what}: {e}"))?;
    let err = child.stderr.take();
    let errors = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut e) = err {
            let _ = e.read_to_string(&mut text);
        }
        text
    });
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            let line = line.trim().to_string();
            if !line.is_empty() {
                let short: String = line.chars().take(110).collect();
                step(hub, SCANNER, St::Busy, &format!("{what}... {short}"), None);
            }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let errors = errors.join().unwrap_or_default();
    if status.success() {
        return Ok(());
    }
    let tail: Vec<&str> = errors.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = tail[tail.len().saturating_sub(3)..].join(" | ");
    Err(format!("{what} failed ({status}): {tail}"))
}

/// First run on a Mac: a standalone Python, a venv with the scanner's packages, and ffmpeg (from imageio-ffmpeg)
/// linked into the venv. About 1.5 GB to download; later starts find it ready.
pub fn ensure_python(sj: &Path, hub: &Shared) -> Res<()> {
    if python_ready(sj) {
        step(hub, SCANNER, St::Done, &format!("Ready (Python {PY_VERSION}, {})", if cfg!(target_arch = "aarch64") { "on the Mac's GPU" } else { "Intel Mac: on the CPU, slow" }), None);
        return Ok(());
    }
    let root = home();
    let python = root.join("python").join("bin").join("python3");
    if !python.exists() {
        let name = format!("cpython-{PY_VERSION}+{PY_RELEASE}-{}", PY_DOWNLOAD.0);
        step(hub, SCANNER, St::Busy, &format!("First run: downloading Python {PY_VERSION} (about 20 MB)..."), None);
        let url = format!("https://github.com/astral-sh/python-build-standalone/releases/download/{PY_RELEASE}/{}", name.replace('+', "%2B"));
        let response = agent(300, 5).get(&url).call().map_err(|e| format!("Python download failed: {e}"))?;
        let mut bytes = Vec::new();
        response.into_reader().take(300 << 20).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        let actual = hex(&Sha256::digest(&bytes));
        if actual != PY_DOWNLOAD.1 {
            return Err(format!("checksum mismatch for {name} (got {actual}): not installed"));
        }
        let archive = root.join(&name);
        fs::write(&archive, bytes).map_err(|e| e.to_string())?;
        let unpacked = Command::new("tar").arg("-xzf").arg(&archive).current_dir(&root).status().map(|s| s.success()).unwrap_or(false);
        let _ = fs::remove_file(&archive);
        if !unpacked || !python.exists() {
            return Err(format!("could not unpack {name}"));
        }
        log(hub, &format!("Python {PY_VERSION} installed for the scanner (checksum verified)"));
    }
    let venv = sj.join("venv");
    if !venv_python(sj).exists() {
        run_shown(hub, "Making the scanner's Python environment", Command::new(&python).args(["-m", "venv"]).arg(&venv))?;
    }
    let pip = |args: &[&str]| {
        let mut c = Command::new(venv_python(sj));
        c.args(["-m", "pip", "install", "--disable-pip-version-check", "--progress-bar", "off"]).args(args);
        c
    };
    run_shown(hub, "Updating pip", &mut pip(&["--upgrade", "pip"]))?;
    step(hub, SCANNER, St::Busy, "First run: installing PyTorch, ultralytics and OpenCV (about 1.5 GB, a few minutes)...", None);
    run_shown(hub, "Installing the scanner's packages", &mut pip(PACKAGES))?;
    // ffmpeg for the detector (video in, AI view out, clips), from the imageio-ffmpeg package: linked into venv/bin,
    // which the gateway puts first on the scanners' PATH
    let out = Command::new(venv_python(sj)).args(["-c", "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"]).output().map_err(|e| e.to_string())?;
    let ffmpeg = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    if !ffmpeg.exists() {
        return Err(format!("ffmpeg not found in imageio-ffmpeg: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    let link = venv.join("bin").join("ffmpeg");
    let _ = fs::remove_file(&link);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&ffmpeg, &link).map_err(|e| format!("ffmpeg link: {e}"))?;
    fs::write(ready_marker(sj), wanted()).map_err(|e| e.to_string())?;
    log(hub, "accident scanner set up: its Python, PyTorch, ultralytics, OpenCV and ffmpeg are installed");
    step(hub, SCANNER, St::Done, &format!("Ready (Python {PY_VERSION}, {})", if cfg!(target_arch = "aarch64") { "on the Mac's GPU" } else { "Intel Mac: on the CPU, slow" }), None);
    Ok(())
}

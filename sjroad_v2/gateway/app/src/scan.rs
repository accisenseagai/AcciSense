//! The live accident scanner: one detect_accidents.py per streaming camera, reading the camera from this PC's
//! MediaMTX (rtsp://127.0.0.1:8554/<stream>), so the camera is pulled once for both the dashboard and the scanner.
//! Its alerts go to incidents_live\<camera id>\, and upload_supabase.py sends them to the dashboard under that camera.
//!
//! Experimental, off unless sjroad_v2\gateway\scanner.txt says "rust": ONE rust_core\pipeline.py scans every camera
//! (Rust streams and crash engine, YOLO batched across cameras) and the Rust uploader sends the alerts. Same folders,
//! same AI-view streams, so the dashboard sees no difference. Delete scanner.txt to go back.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use crate::core::{epoch, log, Pass, Quiet, Shared};

const UPLOAD_EVERY: Duration = Duration::from_secs(10);
const SAMPLE_EVERY: Duration = Duration::from_secs(600); // a 15 s sample of every live camera, for training
const SAMPLE_SECONDS: &str = "15";
const SAMPLES_GB: u64 = 20;                                // default cap: the oldest samples go first
const TRAINING_EVERY: Duration = Duration::from_secs(600); // collect the incidents answered in the dashboard
const KEEP_CHECKING: Duration = Duration::from_secs(180); // after an alert: its final values and clips come later

struct Detector {
    child: Option<Child>,
    started: Instant,
    restarts: u32,
    next_try: Instant,
    note: String,
    peds: bool, // started with --pedestrians
}

pub struct Scanner {
    hub: Shared,
    sjroad: Option<PathBuf>,
    python: PathBuf,
    detectors: BTreeMap<String, Detector>,
    pipeline: Detector,                  // rust mode: the one pipeline.py
    pipeline_cams: Vec<(String, String)>, // (camera, stream) it was started with
    alerts: Arc<Mutex<BTreeMap<String, String>>>, // camera id -> its last uploaded alert
    next_sample: Instant,
    samplers: Vec<Child>,
}

impl Scanner {
    pub fn new(hub: Shared, sjroad: Option<PathBuf>) -> Self {
        let bundled = crate::bundle::bundled_scanner().is_some(); // the Mac app: its venv may still be being set up
        let python = sjroad.as_ref().map(|s| s.join(if cfg!(windows) { r"venv\Scripts\python.exe" } else { "venv/bin/python" })).filter(|p| bundled || p.exists()).unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "python" } else { "python3" }));
        let alerts = Arc::new(Mutex::new(BTreeMap::new()));
        if let Some(sj) = sjroad.clone() {
            let (hub2, sj2, python2) = (hub.clone(), sj.clone(), python.clone());
            thread::spawn(move || demo_loop(&hub2, &sj2, &python2));
            let (hub3, sj3, python3) = (hub.clone(), sj.clone(), python.clone());
            thread::spawn(move || training_loop(&hub3, &sj3, &python3));
            let (hub, python, alerts) = (hub.clone(), python.clone(), alerts.clone());
            thread::spawn(move || upload_loop(&hub, &sj, &python, &alerts));
        } else {
            log(&hub, "accident scanner off: put this program in sjroad_v2\\gateway (next to the detector) to scan cameras");
        }
        let pipeline = Detector { child: None, started: Instant::now(), restarts: 0, next_try: Instant::now(), note: String::new(), peds: false };
        let next_sample = Instant::now() + Duration::from_secs(60); // first samples a minute after the start
        Scanner { hub, sjroad, python, detectors: BTreeMap::new(), pipeline, pipeline_cams: Vec::new(), alerts, next_sample, samplers: Vec::new() }
    }

    /// Starts a detector for each streaming camera (scanner on), restarts one that stopped (10 s, 20 s, ... up to
    /// 2 min apart: an RTSP link over a tunnel drops now and then), and stops those whose video went away.
    pub fn update(&mut self, pass: &Pass) {
        let Some(sj) = self.sjroad.clone() else { return };
        self.sample(&sj, pass);
        if !ready(&sj) {
            return; // the Mac app's first-run setup is still installing the scanner
        }
        if rust_mode(&sj) {
            return self.update_pipeline(&sj, pass);
        }
        if let Some(mut child) = self.pipeline.child.take() {
            let _ = child.kill();
            log(&self.hub, "Rust scanner stopped (scanner.txt removed): back to one detector per camera");
        }
        let off = self.hub.lock().unwrap().scan_off.clone();
        for (cam, _) in pass.sources.iter() {
            let want = pass.live(cam) && !off.contains(cam);
            let d = self.detectors.entry(cam.clone()).or_insert(Detector { child: None, started: Instant::now(), restarts: 0, next_try: Instant::now(), note: String::new(), peds: false });
            if let Some(child) = d.child.as_mut() {
                if let Ok(Some(status)) = child.try_wait() {
                    d.child = None;
                    let ran = d.started.elapsed();
                    d.restarts = if ran > Duration::from_secs(600) { 0 } else { d.restarts + 1 }; // ran a while: start over
                    let wait = Duration::from_secs((10u64 << d.restarts.min(4)).min(120));
                    d.next_try = Instant::now() + wait;
                    d.note = last_line(&sj.join("incidents_live").join(cam).join("detector.log"));
                    log(&self.hub, &format!("{cam}: scanner stopped ({status}) after {} s: {}. Restarting in {} s.", ran.as_secs(), d.note, wait.as_secs()));
                }
            }
            let peds = pass.peds.contains(cam);
            if d.peds != peds {
                if let Some(mut child) = d.child.take() {
                    let _ = child.kill(); // the pedestrian setting changed in the dashboard: start again with it
                    log(&self.hub, &format!("{cam}: pedestrian watch switched {}: restarting the scanner", if peds { "on" } else { "off" }));
                    d.restarts = 0;
                    d.next_try = Instant::now();
                }
            }
            if want && d.child.is_none() && Instant::now() >= d.next_try {
                let stream = &pass.streams[cam];
                match spawn_detector(&sj, &self.python, cam, stream, peds) {
                    Ok(child) => {
                        d.child = Some(child);
                        d.started = Instant::now();
                        d.peds = peds;
                        log(&self.hub, &format!("{cam}: accident scanner started{}", if peds { " (also watching for pedestrians)" } else { "" }));
                    }
                    Err(e) => {
                        d.note = e.clone();
                        d.next_try = Instant::now() + Duration::from_secs(60);
                        log(&self.hub, &format!("{cam}: cannot start the scanner: {e}"));
                    }
                }
            } else if !want {
                if let Some(mut child) = d.child.take() {
                    let _ = child.kill();
                    log(&self.hub, &format!("{cam}: accident scanner stopped ({})", if off.contains(cam) { "switched off" } else { "no video" }));
                }
                d.restarts = 0;
                d.next_try = Instant::now();
            }
        }
        let gone: Vec<String> = self.detectors.keys().filter(|c| !pass.sources.contains_key(*c)).cloned().collect();
        for cam in gone {
            if let Some(mut child) = self.detectors.remove(&cam).and_then(|d| d.child) {
                let _ = child.kill();
                log(&self.hub, &format!("{cam}: accident scanner stopped (camera has no RTSP address)"));
            }
        }
    }

    /// Rust mode: one pipeline.py for every live camera that is not switched off. Restarted when the cameras change
    /// (with their new stream names) and, after a crash, 10 s, 20 s, ... up to 2 min later.
    fn update_pipeline(&mut self, sj: &Path, pass: &Pass) {
        for (cam, d) in self.detectors.iter_mut() {
            if let Some(mut child) = d.child.take() {
                let _ = child.kill();
                log(&self.hub, &format!("{cam}: detector stopped: the Rust scanner takes over (scanner.txt)"));
            }
        }
        let off = self.hub.lock().unwrap().scan_off.clone();
        let want: Vec<(String, String)> =
            pass.sources.keys().filter(|c| pass.live(c) && !off.contains(*c)).map(|c| (c.clone(), pass.streams[c].clone())).collect();
        let d = &mut self.pipeline;
        if let Some(child) = d.child.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                d.child = None;
                let ran = d.started.elapsed();
                d.restarts = if ran > Duration::from_secs(600) { 0 } else { d.restarts + 1 };
                let wait = Duration::from_secs((10u64 << d.restarts.min(4)).min(120));
                d.next_try = Instant::now() + wait;
                d.note = last_line(&sj.join("incidents_live").join("rust_pipeline.log"));
                log(&self.hub, &format!("Rust scanner stopped ({status}) after {} s: {}. Restarting in {} s.", ran.as_secs(), d.note, wait.as_secs()));
            } else if want != self.pipeline_cams {
                let _ = child.kill();
                d.child = None;
                d.next_try = Instant::now();
                log(&self.hub, "Rust scanner restarting: the cameras changed");
            }
        }
        if d.child.is_none() && !want.is_empty() && Instant::now() >= d.next_try {
            match spawn_pipeline(sj, &self.python, &want) {
                Ok(child) => {
                    d.child = Some(child);
                    d.started = Instant::now();
                    self.pipeline_cams = want.clone();
                    log(&self.hub, &format!("Rust scanner started for {} camera(s)", want.len()));
                }
                Err(e) => {
                    d.note = e.clone();
                    d.next_try = Instant::now() + Duration::from_secs(60);
                    log(&self.hub, &format!("cannot start the Rust scanner: {e}"));
                }
            }
        }
    }

    pub fn describe(&self, cam: &str, has_rtsp: bool, live: bool) -> String {
        if !has_rtsp {
            return "-".into();
        }
        if self.sjroad.is_none() {
            return "off: detector not found".into();
        }
        if self.hub.lock().unwrap().scan_off.contains(cam) {
            return "switched off".into();
        }
        if self.sjroad.as_deref().is_some_and(|sj| !ready(sj)) {
            return "waiting for the scanner setup (first run)".into();
        }
        if self.sjroad.as_deref().is_some_and(rust_mode) {
            let d = &self.pipeline;
            return match () {
                _ if d.child.is_some() && self.pipeline_cams.iter().any(|(c, _)| c == cam) => {
                    let since = d.started.elapsed().as_secs();
                    if since < 40 { "starting Rust scanner (loading the models)".into() } else { format!("scanning (Rust) for {}", minutes(since)) }
                }
                _ if live && d.next_try > Instant::now() => format!("restarting in {} s ({})", (d.next_try - Instant::now()).as_secs(), short(&d.note)),
                _ if !live => "waiting for video".into(),
                _ => "starting...".into(),
            };
        }
        match self.detectors.get(cam) {
            Some(d) if d.child.is_some() => {
                let since = d.started.elapsed().as_secs();
                if since < 40 { "starting (loading the model)".into() } else { format!("scanning for {}", minutes(since)) }
            }
            Some(d) if live && d.next_try > Instant::now() => format!("restarting in {} s ({})", (d.next_try - Instant::now()).as_secs(), short(&d.note)),
            _ if !live => "waiting for video".into(),
            _ => "starting...".into(),
        }
    }

    pub fn last_alert(&self, cam: &str) -> String {
        self.alerts.lock().unwrap().get(cam).cloned().unwrap_or_default()
    }
}

impl Scanner {
    /// Every 10 minutes: 15 s of each live camera, copied as it streams (no re-encoding), into
    /// training/samples/<camera>/<camera>_<date>_<time>.mp4 for training and testing. gateway/samples.txt holds "off"
    /// or the size cap in GB (default 20): past it, the oldest samples are deleted.
    fn sample(&mut self, sj: &Path, pass: &Pass) {
        self.samplers.retain_mut(|c| matches!(c.try_wait(), Ok(None)));
        if Instant::now() < self.next_sample || !ready(sj) {
            return;
        }
        self.next_sample = Instant::now() + SAMPLE_EVERY;
        let setting = fs::read_to_string(sj.join("gateway").join("samples.txt")).unwrap_or_default().trim().to_lowercase();
        if setting == "off" {
            return;
        }
        let cap_gb = setting.parse::<u64>().unwrap_or(SAMPLES_GB);
        let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
        let mut started = 0;
        for cam in pass.sources.keys().filter(|c| pass.live(c)) {
            let folder = sj.join("training").join("samples").join(cam);
            if fs::create_dir_all(&folder).is_err() {
                continue;
            }
            let file = folder.join(format!("{cam}_{stamp}.mp4"));
            let child = tool(&self.python, "ffmpeg")
                .args(["-v", "error", "-rtsp_transport", "tcp", "-i", &format!("rtsp://127.0.0.1:8554/{}", pass.streams[cam]), "-t", SAMPLE_SECONDS,
                    "-c", "copy", "-movflags", "+faststart", "-y"])
                .arg(&file)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .quiet()
                .spawn();
            match child {
                Ok(c) => {
                    self.samplers.push(c);
                    started += 1;
                }
                Err(e) => log(&self.hub, &format!("{cam}: training sample not recorded: ffmpeg: {e}")),
            }
        }
        if started > 0 {
            log(&self.hub, &format!("recording a {SAMPLE_SECONDS} s training sample of {started} camera(s) (every 10 min, into training/samples)"));
        }
        prune_samples(&sj.join("training").join("samples"), cap_gb << 30);
    }
}

/// Deletes the oldest samples until all of them fit in `cap` bytes.
fn prune_samples(root: &Path, cap: u64) {
    let mut files: Vec<(SystemTime, u64, PathBuf)> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|d| fs::read_dir(d.path()).ok())
        .flatten()
        .flatten()
        .filter_map(|f| {
            let m = f.metadata().ok()?;
            Some((m.modified().ok()?, m.len(), f.path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    files.sort();
    for (_, size, path) in files {
        if total <= cap {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
}

/// Every 10 minutes on the primary gateway: training_sync.py collects the incidents operators answered in the
/// dashboard (real accident / false alarm) into training/incidents and the labels_reviewed_*.csv test sets.
fn training_loop(hub: &Shared, sj: &Path, python: &Path) {
    loop {
        thread::sleep(TRAINING_EVERY);
        if !ready(sj) || !hub.lock().unwrap().me.primary || !sj.join("training_sync.py").exists() {
            continue;
        }
        for line in run_python(sj, python, &["training_sync.py"]) {
            if line.starts_with("collected") || line.starts_with("removed") || line.starts_with('!') {
                log(hub, &format!("training: {}", line.trim()));
            }
        }
    }
}

/// A program from the scanner's Python folder when it has one (ffmpeg in the Mac app), else from PATH.
fn tool(python: &Path, name: &str) -> Command {
    let mut cmd = Command::new(name);
    if let (false, Some(bin)) = (cfg!(windows), python.parent().filter(|p| !p.as_os_str().is_empty())) {
        cmd.env("PATH", format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default()));
    }
    cmd
}

/// The Mac app's scanner Python is installed (always true elsewhere).
fn ready(sj: &Path) -> bool {
    crate::bundle::bundled_scanner().is_none() || crate::bundle::python_ready(sj)
}

/// A Python command whose own folder (the venv's bin, which holds ffmpeg and yt-dlp in the Mac app) comes first on
/// PATH, so the detector finds them.
fn py(python: &Path) -> Command {
    let mut cmd = Command::new(python);
    if let (false, Some(bin)) = (cfg!(windows), python.parent().filter(|p| !p.as_os_str().is_empty())) {
        let path = std::env::var("PATH").unwrap_or_default();
        cmd.env("PATH", format!("{}:{path}", bin.display()));
    }
    cmd
}

fn minutes(s: u64) -> String {
    if s < 3600 { format!("{} min", s / 60) } else { format!("{} h {} min", s / 3600, s % 3600 / 60) }
}

fn short(text: &str) -> String {
    let t: String = text.chars().take(80).collect();
    if t.is_empty() { "no message".into() } else { t }
}

fn last_line(path: &Path) -> String {
    let text = fs::read_to_string(path).unwrap_or_default();
    text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string()
}

fn spawn_detector(sj: &Path, python: &Path, cam: &str, stream: &str, peds: bool) -> Result<Child, String> {
    let folder = sj.join("incidents_live").join(cam);
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let out = OpenOptions::new().create(true).append(true).open(folder.join("detector.log")).map_err(|e| e.to_string())?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    // "?run=" makes each run's source unique: alerts are matched by source + time in the stream, and that time
    // starts at 0 again whenever the scanner restarts
    let source = format!("rtsp://127.0.0.1:8554/{stream}?run={}", epoch() as u64);
    py(python)
        .args(["-u", "detect_accidents.py", &source, "--no-show", "--no-sound", "--publish", &format!("rtsp://127.0.0.1:8554/{stream}-ai"), "--incidents"])
        .arg(&folder)
        .args(if peds { &["--pedestrians"][..] } else { &[][..] })
        .current_dir(sj)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        .quiet()
        .spawn()
        .map_err(|e| format!("{}: {e}", python.display()))
}

/// sjroad_v2\gateway\scanner.txt says "rust": use the experimental Rust scanner and uploader (see the top of this file).
fn rust_mode(sj: &Path) -> bool {
    fs::read_to_string(sj.join("gateway").join("scanner.txt")).is_ok_and(|s| s.trim().eq_ignore_ascii_case("rust"))
}

fn spawn_pipeline(sj: &Path, python: &Path, cams: &[(String, String)]) -> Result<Child, String> {
    let folder = sj.join("incidents_live");
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let out = OpenOptions::new().create(true).append(true).open(folder.join("rust_pipeline.log")).map_err(|e| e.to_string())?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    let run = epoch() as u64; // makes each run's sources unique, as for the per-camera detectors
    let mut cmd = py(python);
    cmd.args(["-u", r"rust_core\pipeline.py"]);
    for (cam, stream) in cams {
        cmd.arg(format!("{cam}=rtsp://127.0.0.1:8554/{stream}?run={run}"));
    }
    for (cam, stream) in cams {
        cmd.arg("--publish").arg(format!("{cam}=rtsp://127.0.0.1:8554/{stream}-ai"));
    }
    cmd.args(["--folder", "incidents_live"])
        .current_dir(sj)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        .quiet()
        .spawn()
        .map_err(|e| format!("{}: {e}", python.display()))
}

/// upload_supabase.py, or in Rust mode the Rust uploader (same options, same output lines) when it is built.
fn run_upload(sj: &Path, python: &Path, args: &[&str]) -> Vec<String> {
    let exe = sj.join("rust_core").join("uploader").join("target").join("release").join(format!("accisense-upload{}", std::env::consts::EXE_SUFFIX));
    if rust_mode(sj) && exe.exists() {
        return match Command::new(&exe).args(args).current_dir(sj).stdin(Stdio::null()).quiet().output() {
            Ok(out) => String::from_utf8_lossy(&out.stdout).lines().chain(String::from_utf8_lossy(&out.stderr).lines()).map(String::from).collect(),
            Err(e) => vec![format!("! cannot run {}: {e}", exe.display())],
        };
    }
    let mut all = vec!["upload_supabase.py"];
    all.extend_from_slice(args);
    run_python(sj, python, &all)
}

fn modified(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// Every 10 s: for each incidents_live\<camera> folder whose alerts changed (and for 3 minutes after, while final
/// values and clips arrive), run upload_supabase.py for that camera, then attach clips that are ready.
fn upload_loop(hub: &Shared, sj: &Path, python: &Path, alerts: &Mutex<BTreeMap<String, String>>) {
    let mut seen: BTreeMap<PathBuf, (Option<SystemTime>, Instant)> = BTreeMap::new();
    loop {
        thread::sleep(UPLOAD_EVERY);
        if !ready(sj) {
            continue;
        }
        let Ok(dirs) = fs::read_dir(sj.join("incidents_live")) else { continue };
        for dir in dirs.flatten().map(|d| d.path()).filter(|d| d.join("incidents.jsonl").exists()) {
            let cam = dir.file_name().unwrap_or_default().to_string_lossy().to_string();
            let stamp = [modified(&dir.join("incidents.jsonl")), modified(&dir.join("incidents_final.jsonl"))].into_iter().flatten().max();
            let (changed, last_change) = match seen.get(&dir) {
                Some((s, at)) if *s == stamp => (false, *at),
                _ => (true, Instant::now()),
            };
            if !changed && last_change.elapsed() > KEEP_CHECKING {
                continue;
            }
            seen.insert(dir.clone(), (stamp, last_change));
            let folder = dir.to_string_lossy().to_string();
            for line in run_upload(sj, python, &["--folder", &folder, "--camera", &cam, "--min-age", "20"]) {
                if let Some(rest) = line.trim().strip_prefix("uploaded ") {
                    let text = format!("{rest} at {}", chrono::Local::now().format("%H:%M"));
                    log(hub, &format!("{cam}: alert uploaded to the dashboard: {rest}"));
                    alerts.lock().unwrap().insert(cam.clone(), text);
                } else if line.contains('!') || line.contains("failed") || line.contains("Error") || line.contains("not in the cameras table") {
                    log(hub, &format!("{cam} upload: {}", line.trim()));
                }
            }
            for line in run_upload(sj, python, &["--folder", &folder, "--backfill-clips"]) {
                if line.contains(": clip ") || line.contains("failed") {
                    log(hub, &format!("{cam}: {}", line.trim()));
                }
            }
        }
    }
}

/// demo_runner.py: runs the AI on videos queued from the dashboard (Settings > Hackathon). Its lines go to this log;
/// it is started again 30 s after it stops.
fn demo_loop(hub: &Shared, sj: &Path, python: &Path) {
    use std::io::{BufRead, BufReader};
    while !ready(sj) {
        thread::sleep(Duration::from_secs(10));
    }
    loop {
        match py(python).args(["-u", "demo_runner.py"]).current_dir(sj).env("PYTHONIOENCODING", "utf-8")
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).quiet().spawn()
        {
            Ok(mut child) => {
                if let Some(err) = child.stderr.take() {
                    let hub = hub.clone();
                    thread::spawn(move || BufReader::new(err).lines().map_while(Result::ok).for_each(|l| log(&hub, &format!("demo runner: {l}"))));
                }
                if let Some(out) = child.stdout.take() {
                    BufReader::new(out).lines().map_while(Result::ok).for_each(|l| log(hub, &l));
                }
                let _ = child.wait();
            }
            Err(e) => log(hub, &format!("demo runner: cannot start {}: {e}", python.display())),
        }
        thread::sleep(Duration::from_secs(30));
    }
}

fn run_python(sj: &Path, python: &Path, args: &[&str]) -> Vec<String> {
    match py(python).args(args).current_dir(sj).env("PYTHONIOENCODING", "utf-8").stdin(Stdio::null()).quiet().output() {
        Ok(out) => String::from_utf8_lossy(&out.stdout).lines().chain(String::from_utf8_lossy(&out.stderr).lines()).map(String::from).collect(),
        Err(e) => vec![format!("! cannot run {}: {e}", python.display())],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prune_samples_deletes_the_oldest_first() {
        let root = std::env::temp_dir().join(format!("accisense-prune-{}", std::process::id()));
        let cam = root.join("CAM-1");
        fs::create_dir_all(&cam).unwrap();
        let now = SystemTime::now();
        for (i, name) in ["old.mp4", "mid.mp4", "new.mp4"].iter().enumerate() {
            let path = cam.join(name);
            fs::write(&path, vec![0u8; 100]).unwrap();
            let file = fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(now - Duration::from_secs(300 - 100 * i as u64)).unwrap();
        }
        prune_samples(&root, 250); // 300 bytes: one file must go, the oldest
        assert!(!cam.join("old.mp4").exists());
        assert!(cam.join("mid.mp4").exists() && cam.join("new.mp4").exists());
        let _ = fs::remove_dir_all(&root);
    }
}

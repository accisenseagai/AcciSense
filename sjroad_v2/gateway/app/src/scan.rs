//! The live accident scanner: one detect_accidents.py per streaming camera, reading the camera from this PC's
//! MediaMTX (rtsp://127.0.0.1:8554/<stream>), so the camera is pulled once for both the dashboard and the scanner.
//! Its alerts go to incidents_live\<camera id>\, and upload_supabase.py sends them to the dashboard under that camera.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use crate::core::{epoch, log, Pass, Shared, NO_WINDOW};

const UPLOAD_EVERY: Duration = Duration::from_secs(10);
const KEEP_CHECKING: Duration = Duration::from_secs(180); // after an alert: its final values and clips come later

struct Detector {
    child: Option<Child>,
    started: Instant,
    restarts: u32,
    next_try: Instant,
    note: String,
}

pub struct Scanner {
    hub: Shared,
    sjroad: Option<PathBuf>,
    python: PathBuf,
    detectors: BTreeMap<String, Detector>,
    alerts: Arc<Mutex<BTreeMap<String, String>>>, // camera id -> its last uploaded alert
}

impl Scanner {
    pub fn new(hub: Shared, sjroad: Option<PathBuf>) -> Self {
        let python = sjroad.as_ref().map(|s| s.join(r"venv\Scripts\python.exe")).filter(|p| p.exists()).unwrap_or_else(|| PathBuf::from("python"));
        let alerts = Arc::new(Mutex::new(BTreeMap::new()));
        if let Some(sj) = sjroad.clone() {
            let (hub2, sj2, python2) = (hub.clone(), sj.clone(), python.clone());
            thread::spawn(move || demo_loop(&hub2, &sj2, &python2));
            let (hub, python, alerts) = (hub.clone(), python.clone(), alerts.clone());
            thread::spawn(move || upload_loop(&hub, &sj, &python, &alerts));
        } else {
            log(&hub, "accident scanner off: put this program in sjroad_v2\\gateway (next to the detector) to scan cameras");
        }
        Scanner { hub, sjroad, python, detectors: BTreeMap::new(), alerts }
    }

    /// Starts a detector for each streaming camera (scanner on), restarts one that stopped (10 s, 20 s, ... up to
    /// 2 min apart: an RTSP link over a tunnel drops now and then), and stops those whose video went away.
    pub fn update(&mut self, pass: &Pass) {
        let Some(sj) = self.sjroad.clone() else { return };
        let off = self.hub.lock().unwrap().scan_off.clone();
        for (cam, _) in pass.sources.iter() {
            let want = pass.live(cam) && !off.contains(cam);
            let d = self.detectors.entry(cam.clone()).or_insert(Detector { child: None, started: Instant::now(), restarts: 0, next_try: Instant::now(), note: String::new() });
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
            if want && d.child.is_none() && Instant::now() >= d.next_try {
                let stream = &pass.streams[cam];
                match spawn_detector(&sj, &self.python, cam, stream) {
                    Ok(child) => {
                        d.child = Some(child);
                        d.started = Instant::now();
                        log(&self.hub, &format!("{cam}: accident scanner started"));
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

fn spawn_detector(sj: &Path, python: &Path, cam: &str, stream: &str) -> Result<Child, String> {
    let folder = sj.join("incidents_live").join(cam);
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let out = OpenOptions::new().create(true).append(true).open(folder.join("detector.log")).map_err(|e| e.to_string())?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    // "?run=" makes each run's source unique: alerts are matched by source + time in the stream, and that time
    // starts at 0 again whenever the scanner restarts
    let source = format!("rtsp://127.0.0.1:8554/{stream}?run={}", epoch() as u64);
    Command::new(python)
        .args(["-u", "detect_accidents.py", &source, "--no-show", "--no-sound", "--publish", &format!("rtsp://127.0.0.1:8554/{stream}-ai"), "--incidents"])
        .arg(&folder)
        .current_dir(sj)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        .creation_flags(NO_WINDOW)
        .spawn()
        .map_err(|e| format!("{}: {e}", python.display()))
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
            for line in run_python(sj, python, &["upload_supabase.py", "--folder", &folder, "--camera", &cam, "--min-age", "20"]) {
                if let Some(rest) = line.trim().strip_prefix("uploaded ") {
                    let text = format!("{rest} at {}", chrono::Local::now().format("%H:%M"));
                    log(hub, &format!("{cam}: alert uploaded to the dashboard: {rest}"));
                    alerts.lock().unwrap().insert(cam.clone(), text);
                } else if line.contains('!') || line.contains("failed") || line.contains("Error") || line.contains("not in the cameras table") {
                    log(hub, &format!("{cam} upload: {}", line.trim()));
                }
            }
            for line in run_python(sj, python, &["upload_supabase.py", "--folder", &folder, "--backfill-clips"]) {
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
    loop {
        match Command::new(python).args(["-u", "demo_runner.py"]).current_dir(sj).env("PYTHONIOENCODING", "utf-8")
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).creation_flags(NO_WINDOW).spawn()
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
    match Command::new(python).args(args).current_dir(sj).env("PYTHONIOENCODING", "utf-8").stdin(Stdio::null()).creation_flags(NO_WINDOW).output() {
        Ok(out) => String::from_utf8_lossy(&out.stdout).lines().chain(String::from_utf8_lossy(&out.stderr).lines()).map(String::from).collect(),
        Err(e) => vec![format!("! cannot run {}: {e}", python.display())],
    }
}

//! accisense-upload: upload_supabase.py in Rust (side project: the gateway still runs the Python one).
//!
//!     accisense-upload                                   review every new alert in incidents/, pick its camera
//!     accisense-upload --folder runs_cam1                another --incidents folder
//!     accisense-upload --camera CAM-001                  every new alert came from this camera
//!     accisense-upload --dry-run                         show what would be sent (each row in full), send nothing
//!     accisense-upload --backfill-clips                  add clips to alerts already in Supabase that have none
//!     accisense-upload --backfill-ai-clips               add AI-vision clips (renders the detector's view once)
//!     accisense-upload --camera CAM-009 --folder incidents_live/CAM-009 --min-age 20     live (the gateway)
//!
//! Reads what detect_accidents.py writes: incidents.jsonl + incidents_final.jsonl -> table incidents, <snapshot>.jpg ->
//! bucket snapshots, <snapshot>.mp4 and _ai.mp4 -> bucket clips, runs.jsonl -> detection_runs, events.jsonl ->
//! detection_events. Running it again is safe (same source + t_event = skipped; unique constraints for the rest).
//! Credentials: SUPABASE_URL and SUPABASE_SERVICE_KEY, from the environment or supabase.env (in the sjroad_v2 folder).
//! Prints the same lines as the Python script ("uploaded INC-...", the summary), so the gateway can swap it in.

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use std::{env, fs};

const CLIP_PRE_S: f64 = 10.0;
const CLIP_POST_S: f64 = 15.0;
const RUN_COLUMNS: [&str; 23] = [
    "source", "finished", "frames", "video_seconds", "avg_vehicles_per_frame", "max_vehicles_per_frame", "frames_no_vehicle",
    "tracks_created", "relinks", "track_resets", "shake_frames", "low_light_frames", "low_visibility_frames", "scene_cuts",
    "touching_frames", "best_pair_score", "candidates", "verified", "rejected", "solo", "damage_model_hits", "alerts", "hints",
];
// what Python's urllib.parse.quote leaves alone: letters, digits, _.-~ and /
const QUOTE: &AsciiSet = &NON_ALPHANUMERIC.remove(b'_').remove(b'.').remove(b'-').remove(b'~').remove(b'/');

type Res<T> = Result<T, String>;

fn quote(s: &str) -> String {
    utf8_percent_encode(s, QUOTE).to_string()
}

fn severity_ui(s: &str) -> &'static str {
    match s {
        "MINOR" => "Low",
        "MODERATE" => "Moderate",
        "SEVERE" | "CRITICAL" => "High",
        _ => "Low",
    }
}

/// The sjroad_v2 folder: where detect_accidents.py and supabase.env live (the current folder, or one above the exe).
fn sjroad_dir() -> PathBuf {
    let cwd = env::current_dir().unwrap_or_default();
    let mut tries = vec![cwd.clone()];
    if let Ok(exe) = env::current_exe() {
        tries.extend(exe.ancestors().skip(1).take(5).map(Path::to_path_buf));
    }
    tries.into_iter().find(|d| d.join("detect_accidents.py").exists()).unwrap_or(cwd)
}

fn load_env(here: &Path) -> Res<(String, String)> {
    let mut values: HashMap<String, String> = HashMap::new();
    if let Ok(text) = fs::read_to_string(here.join("supabase.env")) {
        for line in text.lines().filter(|l| !l.trim_start().starts_with('#')) {
            if let Some((k, v)) = line.split_once('=') {
                values.insert(k.trim().to_string(), v.trim().trim_matches('"').to_string());
            }
        }
    }
    let pick = |n: &str| env::var(n).ok().filter(|v| !v.is_empty()).or_else(|| values.get(n).cloned()).unwrap_or_default();
    let (url, key) = (pick("SUPABASE_URL").trim_end_matches('/').to_string(), pick("SUPABASE_SERVICE_KEY"));
    if url.is_empty() || key.is_empty() {
        return Err("Set SUPABASE_URL and SUPABASE_SERVICE_KEY (environment or supabase.env next to detect_accidents.py).".into());
    }
    Ok((url, key))
}

fn read_jsonl(path: &Path) -> Vec<Map<String, Value>> {
    let Ok(text) = fs::read_to_string(path) else { return vec![] };
    let mut rows = Vec::new();
    for (n, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(Value::Object(m)) => rows.push(m),
            _ => println!("  ! {} line {} is not valid JSON, skipped", path.file_name().unwrap_or_default().to_string_lossy(), n + 1),
        }
    }
    rows
}

fn s<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

fn f(m: &Map<String, Value>, k: &str) -> Option<f64> {
    m.get(k).and_then(Value::as_f64)
}

/// '20261127_105108_test_video_8_3.2s.jpg' -> ('2026-11-27', '10:51 AM')
fn snapshot_stamp(name: Option<&str>) -> (Option<String>, Option<String>) {
    let n = name.unwrap_or("");
    let b = n.as_bytes();
    if b.len() < 13 || !b[..8].iter().all(u8::is_ascii_digit) || b[8] != b'_' || !b[9..13].iter().all(u8::is_ascii_digit) {
        return (None, None);
    }
    let hour: u32 = n[9..11].parse().unwrap_or(0);
    let h12 = if hour % 12 == 0 { 12 } else { hour % 12 };
    (Some(format!("{}-{}-{}", &n[..4], &n[4..6], &n[6..8])), Some(format!("{h12:02}:{} {}", &n[11..13], if hour < 12 { "AM" } else { "PM" })))
}

/// Python's source_key: (source with / slashes, t_event rounded to 0.01)
fn source_key(source: &str, t: f64) -> (String, String) {
    (source.replace('\\', "/"), format!("{t:.2}"))
}

fn local_video(here: &Path, source: Option<&str>) -> Option<PathBuf> {
    let src = source?;
    if src.is_empty() || src.contains("://") || src.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let p = PathBuf::from(src);
    let tries = if p.is_absolute() { vec![p] } else { vec![here.join(&p), env::current_dir().unwrap_or_default().join(&p)] };
    tries.into_iter().find(|c| c.is_file())
}

fn cut_clip(video: &Path, t_event: f64, out: &Path) -> bool {
    let start = (t_event - CLIP_PRE_S).max(0.0);
    let run = Command::new("ffmpeg")
        .args(["-y", "-loglevel", "error", "-ss", &format!("{start:.2}"), "-i"])
        .arg(video)
        .args(["-t", &format!("{:.2}", t_event + CLIP_POST_S - start), "-vf", "scale='min(1280,iw)':-2", "-c:v", "libx264", "-preset", "veryfast",
               "-crf", "28", "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart"])
        .arg(out)
        .output();
    match run {
        Ok(o) if o.status.success() && out.exists() => true,
        Ok(o) => {
            let err = String::from_utf8_lossy(&o.stderr);
            println!("  ! ffmpeg could not cut {}: {}", video.display(), &err[err.len().saturating_sub(200)..]);
            false
        }
        Err(_) => {
            println!("  ! ffmpeg not on PATH: no clip cut");
            false
        }
    }
}

fn find_clip(here: &Path, folder: &Path, alert: &Map<String, Value>) -> Option<PathBuf> {
    let name = s(alert, "clip").map(String::from).or_else(|| s(alert, "snapshot").map(|n| format!("{}.mp4", &n[..n.len().saturating_sub(4)])))?;
    let path = folder.join(&name);
    if path.exists() {
        return Some(path);
    }
    let video = local_video(here, s(alert, "source"))?;
    if cut_clip(&video, f(alert, "t_event").unwrap_or(0.0), &path) {
        println!("  cut clip {name} from {}", video.file_name().unwrap_or_default().to_string_lossy());
        return Some(path);
    }
    None
}

fn ai_clip_name(name: &str) -> String {
    format!("{}_ai.mp4", &name[..name.len().saturating_sub(4)])
}

fn find_ai_clip(folder: &Path, alert: &Map<String, Value>, clip: Option<&Path>) -> Option<PathBuf> {
    let name = s(alert, "clip_ai").map(String::from).or_else(|| clip.map(|c| ai_clip_name(&c.file_name().unwrap_or_default().to_string_lossy())))?;
    let p = folder.join(name);
    p.exists().then_some(p)
}

/// One incidents row (columns: BACKEND_DATA_CONTRACT.md). final = the incidents_final.jsonl line, or empty.
fn incident_row(alert: &Map<String, Value>, fin: &Map<String, Value>, camera: &Map<String, Value>, id: &str) -> Map<String, Value> {
    let (date, time) = snapshot_stamp(s(alert, "snapshot"));
    let sev = fin.get("final_severity").filter(|v| truthy(v)).or_else(|| alert.get("severity"));
    let sev_text = match sev {
        Some(Value::String(x)) => x.to_uppercase(),
        Some(Value::Null) | None => "NONE".into(),
        Some(v) => v.to_string().to_uppercase(),
    };
    let g = |m: &Map<String, Value>, k: &str| m.get(k).cloned().unwrap_or(Value::Null);
    let mut r = Map::new();
    r.insert("id".into(), json!(id));
    r.insert("date".into(), json!(date));
    r.insert("time".into(), json!(time));
    r.insert("severity".into(), json!(severity_ui(&sev_text)));
    r.insert("type".into(), g(alert, "type"));
    let reasons: Vec<String> = alert.get("reasons").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    r.insert("description".into(), json!(reasons.join("; ")));
    r.insert("camera_id".into(), g(camera, "id"));
    for k in ["location", "location_description", "x", "y"] {
        r.insert(k.into(), g(camera, k));
    }
    r.insert("footage_ref".into(), json!(s(alert, "snapshot").map(|n| format!("snapshots/{n}"))));
    for k in ["confidence", "medical", "medical_why"] {
        r.insert(k.into(), g(alert, k));
    }
    r.insert("detector_severity".into(), g(alert, "severity"));
    for k in ["impact", "vehicles", "box", "sound_db", "degraded"] {
        r.insert(k.into(), g(alert, k));
    }
    r.insert("source".into(), json!(source_key(s(alert, "source").unwrap_or(""), 0.0).0));
    for k in ["t_event", "reasons", "kind", "vru", "evidence"] {
        r.insert(k.into(), g(alert, k));
    }
    for k in ["final_severity", "final_medical", "final_medical_why", "final_confidence", "visible_damage", "impact_level", "vehicles_involved", "debris"] {
        r.insert(k.into(), g(fin, k));
    }
    r
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

struct Supabase {
    url: String,
    key: String,
    dry_run: bool,
    agent: ureq::Agent,
}

fn describe(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, r) => format!("HTTP {code} {}", r.into_string().unwrap_or_default()),
        ureq::Error::Transport(t) => t.to_string(),
    }
}

impl Supabase {
    fn new(url: String, key: String, dry_run: bool) -> Self {
        let tls = native_tls::TlsConnector::new().expect("Windows TLS");
        let agent = ureq::AgentBuilder::new().tls_connector(Arc::new(tls)).timeout(Duration::from_secs(600)).build();
        Supabase { url, key, dry_run, agent }
    }

    fn req(&self, method: &str, url: &str) -> ureq::Request {
        let mut r = self.agent.request(method, url).set("apikey", &self.key);
        if self.key.starts_with("eyJ") {
            r = r.set("Authorization", &format!("Bearer {}", self.key)); // legacy JWT keys only
        }
        r
    }

    fn get(&self, table: &str, query: &str) -> Res<Vec<Map<String, Value>>> {
        let resp = self.req("GET", &format!("{}/rest/v1/{table}?{query}", self.url)).call().map_err(describe)?;
        let rows: Vec<Value> = resp.into_json().map_err(|e| e.to_string())?;
        Ok(rows.into_iter().filter_map(|v| if let Value::Object(m) = v { Some(m) } else { None }).collect())
    }

    /// Insert, skipping rows that hit the unique constraint. Returns how many were actually added.
    fn insert(&self, table: &str, rows: &[Value], on_conflict: &str) -> Res<usize> {
        if rows.is_empty() {
            return Ok(0);
        }
        if self.dry_run {
            return Ok(rows.len());
        }
        let resp = self
            .req("POST", &format!("{}/rest/v1/{table}?on_conflict={on_conflict}", self.url))
            .set("Prefer", "resolution=ignore-duplicates,return=representation")
            .send_json(Value::Array(rows.to_vec()))
            .map_err(|e| format!("{table}: {}", describe(e)))?;
        let added: Vec<Value> = resp.into_json().map_err(|e| e.to_string())?;
        Ok(added.len())
    }

    /// One more try on a dropped connection, like the Python one.
    fn retry<T>(&self, send: impl Fn() -> Result<T, ureq::Error>) -> Result<T, ureq::Error> {
        match send() {
            Err(ureq::Error::Transport(_)) => send(),
            other => other,
        }
    }

    fn upload_file(&self, bucket: &str, path: &Path, content_type: &str) -> Res<()> {
        if self.dry_run {
            return Ok(());
        }
        let name = path.file_name().unwrap_or_default().to_string_lossy().to_string();
        let url = format!("{}/storage/v1/object/{bucket}/{}", self.url, quote(&name));
        let data = fs::read(path).map_err(|e| format!("{bucket}/{name}: {e}"))?;
        self.retry(|| self.req("POST", &url).set("Content-Type", content_type).set("x-upsert", "true").send_bytes(&data))
            .map_err(|e| format!("{bucket}/{name}: {}", describe(e)))?;
        Ok(())
    }

    fn update(&self, table: &str, matching: &str, values: Value) -> Res<()> {
        if self.dry_run {
            return Ok(());
        }
        let url = format!("{}/rest/v1/{table}?{matching}", self.url);
        self.retry(|| self.req("PATCH", &url).send_json(values.clone())).map_err(|e| format!("{table}: {}", describe(e)))?;
        Ok(())
    }
}

/// INC-YYYYMMDD-NNN, continuing after the highest number already in Supabase for that day.
fn next_id(db: &Supabase, date: &str, cache: &mut HashMap<String, u32>) -> Res<String> {
    let day = date.replace('-', "");
    if !cache.contains_key(date) {
        let rows = db.get("incidents", &format!("select=id&id=like.INC-{day}-*"))?;
        let top = rows.iter().filter_map(|r| s(r, "id")).filter_map(|i| i.rsplit('-').next()?.parse::<u32>().ok()).max().unwrap_or(0);
        cache.insert(date.to_string(), top);
    }
    let n = cache.get_mut(date).expect("cached day");
    *n += 1;
    Ok(format!("INC-{day}-{:03}", *n))
}

enum Choice {
    Camera(Map<String, Value>),
    Skip,
    Quit,
}

fn ask_camera(alert: &Map<String, Value>, cameras: &[Map<String, Value>], last: Option<&Map<String, Value>>) -> Choice {
    let show = |k: &str| alert.get(k).map(|v| v.to_string().trim_matches('"').to_string()).unwrap_or_else(|| "None".into());
    println!("\n  ALERT  {}  |  severity {}  |  medical {}  ·  confidence {}", show("type"), show("severity"), show("medical"), show("confidence"));
    println!("         source {} at {} s  |  snapshot {}", show("source"), show("t_event"), show("snapshot"));
    let reasons: Vec<String> = alert.get("reasons").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    println!("         why: {}", reasons.join("; "));
    for (n, c) in cameras.iter().enumerate() {
        println!("    {}. {}  {} ({})", n + 1, s(c, "id").unwrap_or(""), s(c, "name").unwrap_or(""), s(c, "location").unwrap_or("no location"));
    }
    let stdin = std::io::stdin();
    loop {
        let hint = last.map(|l| format!(" [Enter = {}]", s(l, "id").unwrap_or(""))).unwrap_or_default();
        print!("  Which camera recorded this? number or ID{hint}, s = skip, q = stop: ");
        let _ = std::io::stdout().flush();
        let mut answer = String::new();
        if stdin.lock().read_line(&mut answer).unwrap_or(0) == 0 {
            return Choice::Quit;
        }
        let a = answer.trim().to_lowercase();
        if a.is_empty() {
            if let Some(l) = last {
                return Choice::Camera(l.clone());
            }
        }
        if a == "s" {
            return Choice::Skip;
        }
        if a == "q" {
            return Choice::Quit;
        }
        if let Some(c) = cameras.iter().find(|c| s(c, "id").map(str::to_lowercase).as_deref() == Some(a.as_str())) {
            return Choice::Camera(c.clone());
        }
        if let Ok(n) = a.parse::<usize>() {
            if (1..=cameras.len()).contains(&n) {
                return Choice::Camera(cameras[n - 1].clone());
            }
        }
        println!("  not a camera from the list");
    }
}

fn backfill_clips(here: &Path, db: &Supabase, folder: &Path) -> Res<()> {
    let mut rows = db.get("incidents", "select=id,source,t_event,footage_ref&clip_ref=is.null&source=not.is.null&archived_at=is.null&order=id.asc")?;
    let mine: HashSet<String> = read_jsonl(&folder.join("incidents.jsonl")).iter().filter_map(|a| s(a, "source")).map(|x| source_key(x, 0.0).0).collect();
    if !mine.is_empty() {
        rows.retain(|r| s(r, "source").is_some_and(|x| mine.contains(&source_key(x, 0.0).0)));
    }
    let mut done = 0;
    for row in &rows {
        let id = s(row, "id").unwrap_or("");
        let snapshot = s(row, "footage_ref").unwrap_or("").rsplit('/').next().unwrap_or("").to_string();
        let mut alert = Map::new();
        alert.insert("source".into(), row.get("source").cloned().unwrap_or(Value::Null));
        alert.insert("t_event".into(), row.get("t_event").cloned().unwrap_or(Value::Null));
        alert.insert("snapshot".into(), json!(if snapshot.is_empty() { format!("{id}.jpg") } else { snapshot }));
        let Some(clip) = find_clip(here, folder, &alert) else {
            println!("  {id}: no clip (source {} not on this PC)", s(row, "source").unwrap_or(""));
            continue;
        };
        db.upload_file("clips", &clip, "video/mp4")?;
        let cname = clip.file_name().unwrap_or_default().to_string_lossy().to_string();
        let mut change = json!({ "clip_ref": format!("clips/{cname}") });
        if let Some(ai) = find_ai_clip(folder, &alert, Some(&clip)) {
            db.upload_file("clips", &ai, "video/mp4")?;
            change["clip_ai_ref"] = json!(format!("clips/{}", ai.file_name().unwrap_or_default().to_string_lossy()));
        }
        db.update("incidents", &format!("id=eq.{}", quote(id)), change)?;
        println!("  {id}: clip {cname} ({:.1} MB)", fs::metadata(&clip).map(|m| m.len() as f64 / 1e6).unwrap_or(0.0));
        done += 1;
    }
    println!("\n{}clips added to {done} of {} incidents without one", if db.dry_run { "[dry run] " } else { "" }, rows.len());
    Ok(())
}

/// The whole source video as the detector sees it, rendered once per video (runs detect_accidents.py headless).
fn ai_full_video(here: &Path, video: &Path, cache: &Path) -> Option<PathBuf> {
    let stem = video.file_stem().unwrap_or_default().to_string_lossy();
    let out = cache.join(format!("{stem}_ai_full.mp4"));
    if out.exists() {
        return Some(out);
    }
    let _ = fs::create_dir_all(cache);
    println!("  rendering the AI view of {} (runs the detector once over the whole video)...", video.display());
    let python = [here.join("venv").join("Scripts").join("python.exe"), PathBuf::from("python")].into_iter().find(|p| p.exists() || p == Path::new("python"))?;
    let done = Command::new(python)
        .arg(here.join("detect_accidents.py"))
        .arg(video)
        .args(["--no-show", "--no-sound", "--no-clips", "--incidents"])
        .arg(cache.join("runs"))
        .arg("--save")
        .arg(&out)
        .current_dir(here)
        .output()
        .ok()?;
    if !done.status.success() || !out.exists() {
        let err = String::from_utf8_lossy(&done.stderr);
        println!("  ! the detector could not render {}: {}", video.display(), &err[err.len().saturating_sub(300)..]);
        return None;
    }
    Some(out)
}

fn backfill_ai_clips(here: &Path, db: &Supabase, folder: &Path) -> Res<()> {
    let rows = db.get("incidents", "select=id,source,t_event,clip_ref&clip_ai_ref=is.null&clip_ref=not.is.null&source=not.is.null&archived_at=is.null&order=id.asc")?;
    let cache = folder.join("ai_full");
    let mut rendered: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
    let mut done = 0;
    for row in &rows {
        let id = s(row, "id").unwrap_or("");
        let Some(video) = local_video(here, s(row, "source")) else {
            println!("  {id}: source {} is not on this PC", s(row, "source").unwrap_or(""));
            continue;
        };
        let full = rendered.entry(video.clone()).or_insert_with(|| ai_full_video(here, &video, &cache)).clone();
        let Some(full) = full else { continue };
        let out = folder.join(ai_clip_name(s(row, "clip_ref").unwrap_or("").rsplit('/').next().unwrap_or("")));
        if !out.exists() && !cut_clip(&full, f(row, "t_event").unwrap_or(0.0), &out) {
            continue;
        }
        db.upload_file("clips", &out, "video/mp4")?;
        let name = out.file_name().unwrap_or_default().to_string_lossy().to_string();
        db.update("incidents", &format!("id=eq.{}", quote(id)), json!({ "clip_ai_ref": format!("clips/{name}") }))?;
        println!("  {id}: AI clip {name} ({:.1} MB)", fs::metadata(&out).map(|m| m.len() as f64 / 1e6).unwrap_or(0.0));
        done += 1;
    }
    println!("\n{}AI-vision clips added to {done} of {} incidents without one", if db.dry_run { "[dry run] " } else { "" }, rows.len());
    Ok(())
}

struct Args {
    folder: String,
    camera: Option<String>,
    dry_run: bool,
    min_age: f64,
    backfill_clips: bool,
    backfill_ai_clips: bool,
}

fn parse_args() -> Res<Args> {
    let mut a = Args { folder: "incidents".into(), camera: None, dry_run: false, min_age: 0.0, backfill_clips: false, backfill_ai_clips: false };
    let mut it = env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--folder" => a.folder = it.next().ok_or("--folder needs a value")?,
            "--camera" => a.camera = Some(it.next().ok_or("--camera needs a value")?),
            "--dry-run" => a.dry_run = true,
            "--min-age" => a.min_age = it.next().ok_or("--min-age needs a value")?.parse().map_err(|_| "--min-age needs a number")?,
            "--backfill-clips" => a.backfill_clips = true,
            "--backfill-ai-clips" => a.backfill_ai_clips = true,
            "-h" | "--help" => {
                println!("{}", include_str!("main.rs").lines().take_while(|l| l.starts_with("//!")).map(|l| l.trim_start_matches("//!")).collect::<Vec<_>>().join("\n"));
                std::process::exit(0);
            }
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(a)
}

fn run() -> Res<()> {
    let args = parse_args()?;
    let here = sjroad_dir();
    let mut folder = PathBuf::from(&args.folder);
    if !folder.is_absolute() {
        let cwd = env::current_dir().unwrap_or_default().join(&folder);
        folder = if cwd.exists() { cwd } else { here.join(&folder) };
    }
    if !folder.exists() {
        return Err(format!("No such folder: {}", folder.display()));
    }
    let (url, key) = load_env(&here)?;
    let db = Supabase::new(url, key, args.dry_run);
    if args.backfill_clips {
        return backfill_clips(&here, &db, &folder);
    }
    if args.backfill_ai_clips {
        return backfill_ai_clips(&here, &db, &folder);
    }
    let cameras = db.get("cameras", "select=*&order=id.asc")?;
    if cameras.is_empty() {
        return Err("The cameras table is empty: add the cameras in Supabase first.".into());
    }
    let fixed = match &args.camera {
        Some(c) => Some(cameras.iter().find(|x| s(x, "id").is_some_and(|i| i.eq_ignore_ascii_case(c))).cloned().ok_or_else(|| {
            format!("--camera {c} is not in the cameras table: {}", cameras.iter().filter_map(|x| s(x, "id")).collect::<Vec<_>>().join(", "))
        })?),
        None => None,
    };
    let alerts = read_jsonl(&folder.join("incidents.jsonl"));
    let finals: HashMap<String, Map<String, Value>> =
        read_jsonl(&folder.join("incidents_final.jsonl")).into_iter().filter_map(|f| s(&f, "snapshot").map(String::from).map(|k| (k, f))).collect();
    let mut have: HashSet<(String, String)> = db
        .get("incidents", "select=source,t_event&source=not.is.null")?
        .iter()
        .map(|r| source_key(s(r, "source").unwrap_or(""), f(r, "t_event").unwrap_or(0.0)))
        .collect();
    let (mut added, mut skipped, mut ids, mut last) = (0, 0, HashMap::new(), None::<Map<String, Value>>);
    let empty = Map::new();
    for alert in &alerts {
        if s(alert, "severity") == Some("NONE") || !alert.contains_key("source") || !alert.contains_key("t_event") {
            continue;
        }
        let key = source_key(s(alert, "source").unwrap_or(""), f(alert, "t_event").unwrap_or(0.0));
        if have.contains(&key) {
            continue;
        }
        let snapshot = s(alert, "snapshot");
        let snap_file = snapshot.map(|n| folder.join(n));
        if args.min_age > 0.0 && snapshot.is_some_and(|n| !finals.contains_key(n)) {
            if let Some(age) = snap_file.as_ref().and_then(|p| fs::metadata(p).ok()).and_then(|m| m.modified().ok()).and_then(|m| SystemTime::now().duration_since(m).ok()) {
                if age.as_secs_f64() < args.min_age {
                    continue; // live: its final values are still coming
                }
            }
        }
        have.insert(key);
        let camera = match &fixed {
            Some(c) => c.clone(),
            None => match ask_camera(alert, &cameras, last.as_ref()) {
                Choice::Quit => break,
                Choice::Skip => {
                    skipped += 1;
                    continue;
                }
                Choice::Camera(c) => c,
            },
        };
        last = Some(camera.clone());
        let fin = snapshot.and_then(|n| finals.get(n)).unwrap_or(&empty);
        if fin.is_empty() {
            println!("  (no incidents_final.jsonl line for this alert: alert-time severity and confidence are used)");
        }
        let (date, _) = snapshot_stamp(snapshot);
        let id = match (&date, args.dry_run) {
            (Some(d), false) => next_id(&db, d, &mut ids)?,
            _ => "INC-DRY-RUN".to_string(),
        };
        let mut row = incident_row(alert, fin, &camera, &id);
        if let Some(snap) = &snap_file {
            if snap.exists() {
                db.upload_file("snapshots", snap, "image/jpeg")?;
            } else {
                println!("  ! snapshot {} not found: row uploaded without an image", snap.file_name().unwrap_or_default().to_string_lossy());
                row.insert("footage_ref".into(), Value::Null);
            }
        }
        match find_clip(&here, &folder, alert) {
            Some(clip) => {
                db.upload_file("clips", &clip, "video/mp4")?;
                row.insert("clip_ref".into(), json!(format!("clips/{}", clip.file_name().unwrap_or_default().to_string_lossy())));
                if let Some(ai) = find_ai_clip(&folder, alert, Some(&clip)) {
                    db.upload_file("clips", &ai, "video/mp4")?;
                    row.insert("clip_ai_ref".into(), json!(format!("clips/{}", ai.file_name().unwrap_or_default().to_string_lossy())));
                }
            }
            None => println!("  (no video clip: the detector saved none and the source video is not on this PC)"),
        }
        let camera_id = s(&camera, "id").unwrap_or("");
        let severity = s(&row, "severity").unwrap_or("").to_string();
        if db.dry_run {
            println!("  would insert: {}", Value::Object(row.clone()));
        } else if db.insert("incidents", &[Value::Object(row)], "source,t_event")? > 0 {
            println!("  uploaded {id}  {severity}  {camera_id}");
        }
        added += 1;
    }
    let runs: Vec<Value> = read_jsonl(&folder.join("runs.jsonl"))
        .iter()
        .map(|r| {
            let mut m = Map::new();
            for k in RUN_COLUMNS {
                m.insert(k.into(), r.get(k).cloned().unwrap_or(Value::Null));
            }
            m.insert("source".into(), json!(source_key(s(r, "source").unwrap_or(""), 0.0).0));
            Value::Object(m)
        })
        .collect();
    let events: Vec<Value> = read_jsonl(&folder.join("events.jsonl"))
        .iter()
        .map(|e| json!({ "source": source_key(s(e, "source").unwrap_or(""), 0.0).0, "event": e.get("event"), "t": e.get("t"), "detail": e.get("detail") }))
        .collect();
    let new_runs = db.insert("detection_runs", &runs, "source,finished")?;
    let new_events = db.insert("detection_events", &events, "source,event,t,detail")?;
    println!(
        "\n{}incidents: {added} uploaded, {skipped} skipped | detection runs: {new_runs} new | detector notes: {new_events} new",
        if args.dry_run { "[dry run] " } else { "" }
    );
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamps_and_keys() {
        assert_eq!(snapshot_stamp(Some("20261127_105108_test_video_8_3.2s.jpg")), (Some("2026-11-27".into()), Some("10:51 AM".into())));
        assert_eq!(snapshot_stamp(Some("20261127_005108_x.jpg")).1, Some("12:51 AM".into()));
        assert_eq!(snapshot_stamp(Some("20261127_135108_x.jpg")).1, Some("01:51 PM".into()));
        assert_eq!(snapshot_stamp(Some("bad.jpg")), (None, None));
        assert_eq!(source_key("a\\b.mp4", 4.771), ("a/b.mp4".into(), "4.77".into()));
        assert_eq!(quote("a b.mp4"), "a%20b.mp4");
        assert_eq!(severity_ui("SEVERE"), "High");
        assert_eq!(severity_ui("NONE"), "Low");
    }
}

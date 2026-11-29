//! Setup (Supabase, MediaMTX, Tailscale Funnel) and the gateway sync loop. Progress goes to the Hub, which the
//! window shows (or which prints to the console with --once).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{self, BufRead, BufReader, Read};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, thread};

use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::scan::Scanner;

const MTX_VERSION: &str = "v1.21.4";
const MTX_ZIP_SHA256: &str = "835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8"; // from the GitHub release checksums
const MTX_YML: &str = include_str!("../../mediamtx.yml");
const API: &str = "http://127.0.0.1:9997";
pub const HLS_PORT: u16 = 8888;
const INTERVAL: Duration = Duration::from_secs(10);
pub const NO_WINDOW: u32 = 0x0800_0000; // CREATE_NO_WINDOW: child consoles stay hidden (and their children's too)
// RFC 3986 unreserved characters stay; everything else in a user name or password is percent-encoded.
const UNRESERVED: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

pub type Res<T> = Result<T, String>;

// ---------------------------------------------------------------- what the window shows

#[derive(Clone, Copy, PartialEq)]
pub enum St {
    Waiting,
    Busy,
    Done,
    Failed,
    Action, // waiting for the person: a link to open or something to fill in
}

pub struct Step {
    pub title: &'static str,
    pub state: St,
    pub detail: String,
    pub link: Option<(String, String)>, // (button text, url)
}

pub const SUPABASE: usize = 0;
pub const MEDIAMTX: usize = 1;
pub const TS_INSTALL: usize = 2;
pub const TS_LOGIN: usize = 3;
pub const FUNNEL: usize = 4;
pub const ADDRESS: usize = 5;
pub const SYNC: usize = 6;

#[derive(Clone, Default)]
pub struct CamRow {
    pub id: String,
    pub name: String,
    pub video: String,    // "live", "offline", "no RTSP address"
    pub scanner: String,  // what the accident scanner is doing
    pub last_alert: String,
}

pub struct Hub {
    pub steps: Vec<Step>,
    pub log: VecDeque<String>,
    pub cams: Vec<CamRow>,
    pub public_url: String,
    pub console: bool,                           // --once: print instead of showing a window
    pub need_key: Option<String>,                // Some(message): the window shows the Supabase form
    pub key_reply: Option<(String, String)>,     // what was typed in it
    pub install_tailscale: bool,                 // the "Install Tailscale" button was clicked
    pub scan_off: BTreeSet<String>,              // cameras the person switched the scanner off for
    pub sjroad: Option<PathBuf>,                 // the sjroad_v2 folder (detector, venv), if found
    pub base: PathBuf,
    pub stopped: Option<String>,                 // setup ended with this error: the window offers Retry
}

pub type Shared = Arc<Mutex<Hub>>;

impl Hub {
    pub fn new(console: bool) -> Self {
        let titles = ["Supabase connection", "MediaMTX video server", "Tailscale installed", "Tailscale signed in",
            "Tailscale Funnel (HTTPS)", "Dashboard address", "Camera sync"];
        Hub {
            steps: titles.iter().map(|t| Step { title: t, state: St::Waiting, detail: String::new(), link: None }).collect(),
            log: VecDeque::new(), cams: Vec::new(), public_url: String::new(), console, need_key: None, key_reply: None,
            install_tailscale: false, scan_off: BTreeSet::new(), sjroad: None, base: PathBuf::new(), stopped: None,
        }
    }
}

pub fn log(hub: &Shared, text: &str) {
    let line = format!("{}  {text}", chrono::Local::now().format("%H:%M:%S"));
    let mut h = hub.lock().unwrap();
    if h.console {
        println!("{line}");
    }
    h.log.push_back(line);
    while h.log.len() > 400 {
        h.log.pop_front();
    }
}

pub fn step(hub: &Shared, i: usize, state: St, detail: &str, link: Option<(&str, &str)>) {
    let mut h = hub.lock().unwrap();
    let s = &mut h.steps[i];
    let changed = s.state != state || s.detail != detail;
    s.state = state;
    s.detail = detail.to_string();
    s.link = link.map(|(a, b)| (a.to_string(), b.to_string()));
    if changed && h.console && !detail.is_empty() {
        println!("{}  [{}] {detail}", chrono::Local::now().format("%H:%M:%S"), h.steps[i].title);
    }
}

pub fn open_url(url: &str) {
    let _ = Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).creation_flags(NO_WINDOW).spawn();
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

pub fn epoch() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn agent(timeout_s: u64, redirects: u32) -> ureq::Agent {
    let tls = native_tls::TlsConnector::new().expect("Windows TLS");
    ureq::AgentBuilder::new().tls_connector(Arc::new(tls)).timeout(Duration::from_secs(timeout_s)).redirects(redirects).build()
}

fn describe(error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(code, response) => {
            let body: String = response.into_string().unwrap_or_default().trim().chars().take(200).collect();
            format!("HTTP {code} {body}")
        }
        ureq::Error::Transport(t) => t.to_string(),
    }
}

/// The folder holding mediamtx.yml: next to the exe, or sjroad_v2\gateway when run with `cargo run` from app\.
pub fn base_dir() -> PathBuf {
    let exe = env::current_exe().unwrap_or_default();
    let here = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut candidates = vec![here.clone()];
    candidates.extend(exe.ancestors().filter(|p| p.ends_with("app")).filter_map(|p| p.parent()).map(Path::to_path_buf));
    candidates.into_iter().find(|dir| dir.join("mediamtx.yml").exists()).unwrap_or(here)
}

// ---------------------------------------------------------------- setup + loop

pub fn run(hub: Shared, once: bool, no_tailscale: bool) {
    if let Err(error) = setup_and_sync(&hub, once, no_tailscale) {
        log(&hub, &format!("stopped: {error}"));
        hub.lock().unwrap().stopped = Some(error);
    }
}

fn setup_and_sync(hub: &Shared, once: bool, no_tailscale: bool) -> Res<()> {
    let base = base_dir();
    let sjroad = base.parent().filter(|p| p.join("detect_accidents.py").exists()).map(Path::to_path_buf);
    {
        let mut h = hub.lock().unwrap();
        h.base = base.clone();
        h.sjroad = sjroad.clone();
        h.stopped = None;
    }
    log(hub, &format!("AcciSense camera gateway in {}", base.display()));

    step(hub, SUPABASE, St::Busy, "Connecting...", None);
    let db = Supabase::connect(&base, hub)?;
    step(hub, SUPABASE, St::Done, &db.url, None);

    step(hub, MEDIAMTX, St::Busy, "Checking...", None);
    ensure_mediamtx(&base, hub)?;

    if no_tailscale {
        for i in [TS_INSTALL, TS_LOGIN, FUNNEL] {
            step(hub, i, St::Done, "Skipped (--no-tailscale): the address set in the dashboard is used", None);
        }
    } else {
        let public = tailscale_funnel(hub)?;
        let current = db.get("alert_settings", "select=stream_gateway_url&id=eq.1")?;
        let current = current.first().and_then(|s| s["stream_gateway_url"].as_str()).unwrap_or("").trim_end_matches('/').to_string();
        if current != public {
            db.patch("alert_settings", "id=eq.1", json!({ "stream_gateway_url": public }))?;
            log(hub, &format!("dashboard gateway address set to {public}{}", if current.is_empty() { String::new() } else { format!(" (was {current})") }));
        }
    }
    step(hub, ADDRESS, St::Busy, "Checking that the address reaches this PC...", None);

    let mut mediamtx = start_mediamtx(&base, hub)?;
    let http = agent(10, 5);
    let checker = agent(8, 0); // the public-address check must see MediaMTX's own answer, not follow redirects
    let mut state = State::load(&base);
    let mut scanner = Scanner::new(hub.clone(), sjroad);
    let mut last = None;
    loop {
        match sync(&db, &http, &checker, &mut state, &base, hub) {
            Ok(pass) => {
                let counts = (pass.sources.len(), pass.streaming());
                step(hub, SYNC, St::Done, &format!("{} of {} cameras with an RTSP address are streaming. Synced every 10 s.", counts.1, counts.0), None);
                if Some(counts) != last {
                    log(hub, &format!("{} of {} cameras streaming", counts.1, counts.0));
                    last = Some(counts);
                }
                if !once {
                    scanner.update(&pass);
                }
                show_cameras(hub, &pass, &scanner);
            }
            Err(error) => {
                step(hub, SYNC, St::Failed, &format!("{error} (tried again in 10 s)"), None);
                log(hub, &format!("error: {error}"));
            }
        }
        if let Some(child) = mediamtx.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                log(hub, &format!("MediaMTX stopped ({status}); starting it again. Its log: {}", base.join("mediamtx.log").display()));
                mediamtx = start_mediamtx(&base, hub)?;
            }
        }
        if once {
            if let Some(mut child) = mediamtx {
                let _ = child.kill();
            }
            return Ok(());
        }
        thread::sleep(INTERVAL);
    }
}

fn show_cameras(hub: &Shared, pass: &Pass, scanner: &Scanner) {
    let rows = pass
        .cameras
        .iter()
        .map(|(id, cam)| {
            let has = pass.sources.contains_key(id);
            let live = has && pass.up.get(pass.streams.get(id).map(String::as_str).unwrap_or("")).copied().unwrap_or(false);
            CamRow {
                id: id.clone(),
                name: cam["name"].as_str().unwrap_or("").to_string(),
                video: if !has { "no RTSP address".into() } else if live { "live".into() } else { "offline".into() },
                scanner: scanner.describe(id, has, live),
                last_alert: scanner.last_alert(id),
            }
        })
        .collect();
    hub.lock().unwrap().cams = rows;
}

// ---------------------------------------------------------------- Supabase (service key, REST)

pub struct Supabase {
    pub url: String,
    key: String,
    agent: ureq::Agent,
}

impl Supabase {
    /// SUPABASE_URL and SUPABASE_SERVICE_KEY from the environment or sjroad_v2\supabase.env (the file
    /// upload_supabase.py uses). Missing or refused: the window asks for them and they are saved there.
    fn connect(base: &Path, hub: &Shared) -> Res<Self> {
        let env_file = base.parent().map(|p| p.join("supabase.env")).filter(|p| p.exists()).unwrap_or_else(|| base.join("supabase.env"));
        let mut values: BTreeMap<String, String> = BTreeMap::new();
        if let Ok(text) = fs::read_to_string(&env_file) {
            for line in text.lines().filter(|l| !l.trim_start().starts_with('#')) {
                if let Some((k, v)) = line.split_once('=') {
                    values.insert(k.trim().to_string(), v.trim().trim_matches('"').to_string());
                }
            }
        }
        let pick = |name: &str| env::var(name).ok().filter(|v| !v.is_empty()).or_else(|| values.get(name).cloned()).unwrap_or_default();
        let (mut url, mut key) = (pick("SUPABASE_URL"), pick("SUPABASE_SERVICE_KEY"));
        let mut typed = false;
        let mut problem = String::new();
        loop {
            if url.is_empty() || key.is_empty() || !problem.is_empty() {
                if hub.lock().unwrap().console {
                    return Err(format!("No working Supabase settings in {}. {problem} Run the gateway without options once to enter them.", env_file.display()));
                }
                let message = if problem.is_empty() {
                    "First run: enter the Supabase project's address and service key. Find them in Supabase > Project Settings > API Keys (the secret / service_role key). They are saved in supabase.env on this PC only.".to_string()
                } else {
                    problem.clone()
                };
                step(hub, SUPABASE, St::Action, "Enter the Supabase address and service key below", None);
                (url, key) = wait_for_key(hub, message);
                typed = true;
            }
            let db = Supabase { url: url.trim().trim_end_matches('/').to_string(), key: key.trim().to_string(), agent: agent(15, 5) };
            match db.get("alert_settings", "select=id&id=eq.1") {
                Ok(_) => {
                    if typed || !env_file.exists() {
                        let target = base.parent().filter(|p| p.join("detect_accidents.py").exists()).map(|p| p.join("supabase.env")).unwrap_or(env_file.clone());
                        fs::write(&target, format!("SUPABASE_URL={}\nSUPABASE_SERVICE_KEY={}\n", db.url, db.key)).map_err(|e| e.to_string())?;
                        log(hub, &format!("saved the Supabase settings to {}", target.display()));
                    }
                    return Ok(db);
                }
                Err(e) if e.starts_with("HTTP 401") || e.starts_with("HTTP 403") => problem = format!("Supabase refused that service key ({e}). Copy the secret / service_role key again."),
                Err(e) => problem = format!("Cannot reach Supabase at {} ({e}). Check the internet connection and the address.", db.url),
            }
        }
    }

    fn request(&self, method: &str, table: &str, query: &str) -> ureq::Request {
        let mut request = self.agent.request(method, &format!("{}/rest/v1/{table}?{query}", self.url)).set("apikey", &self.key);
        if self.key.starts_with("eyJ") {
            // legacy JWT keys also go in Authorization; sb_secret_ keys must not
            request = request.set("Authorization", &format!("Bearer {}", self.key));
        }
        request
    }

    pub fn get(&self, table: &str, query: &str) -> Res<Vec<Value>> {
        let response = self.request("GET", table, query).call().map_err(describe)?;
        response.into_json().map_err(|e| e.to_string())
    }

    pub fn patch(&self, table: &str, query: &str, body: Value) -> Res<()> {
        self.request("PATCH", table, query).set("Prefer", "return=minimal").send_json(body).map_err(|e| format!("{table}: {}", describe(e)))?;
        Ok(())
    }
}

fn wait_for_key(hub: &Shared, message: String) -> (String, String) {
    {
        let mut h = hub.lock().unwrap();
        h.key_reply = None;
        h.need_key = Some(message);
    }
    loop {
        if let Some(reply) = hub.lock().unwrap().key_reply.take() {
            hub.lock().unwrap().need_key = None;
            return reply;
        }
        thread::sleep(Duration::from_millis(200));
    }
}

// ---------------------------------------------------------------- MediaMTX

fn ensure_mediamtx(base: &Path, hub: &Shared) -> Res<()> {
    let yml = base.join("mediamtx.yml");
    // the settings this version needs (RTSP for the scanner): an older copy next to the exe is replaced
    if fs::read_to_string(&yml).map(|t| t != MTX_YML).unwrap_or(true) {
        fs::write(&yml, MTX_YML).map_err(|e| e.to_string())?;
    }
    let exe = base.join("mediamtx.exe");
    if !exe.exists() {
        let name = format!("mediamtx_{MTX_VERSION}_windows_amd64.zip");
        step(hub, MEDIAMTX, St::Busy, &format!("Downloading MediaMTX {MTX_VERSION} (once, about 20 MB)..."), None);
        let url = format!("https://github.com/bluenviron/mediamtx/releases/download/{MTX_VERSION}/{name}");
        let response = agent(180, 5).get(&url).call().map_err(|e| format!("MediaMTX download failed: {}", describe(e)))?;
        let mut zip = Vec::new();
        response.into_reader().take(200 << 20).read_to_end(&mut zip).map_err(|e| e.to_string())?;
        let actual = hex(&Sha256::digest(&zip));
        if actual != MTX_ZIP_SHA256 {
            return Err(format!("Checksum mismatch for {name} (got {actual}). Not installing."));
        }
        let mut archive = zip::ZipArchive::new(io::Cursor::new(zip)).map_err(|e| e.to_string())?;
        let mut file = archive.by_name("mediamtx.exe").map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        fs::write(&exe, bytes).map_err(|e| e.to_string())?;
        log(hub, "MediaMTX installed (checksum verified)");
    }
    step(hub, MEDIAMTX, St::Busy, "Installed, starting after Tailscale", None);
    Ok(())
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok()
}

/// Starts MediaMTX without a window, its output in mediamtx.log. It is in this program's job, so it stops when
/// the program closes. One already answering on the API port (left from an older gateway) is used as it is.
fn start_mediamtx(base: &Path, hub: &Shared) -> Res<Option<Child>> {
    if port_open(9997) {
        let rtsp = if port_open(8554) { "" } else { " Its RTSP port is off, so the accident scanner cannot read cameras: close the other gateway window and restart this one." };
        step(hub, MEDIAMTX, if rtsp.is_empty() { St::Done } else { St::Failed }, &format!("Already running (started by another gateway window).{rtsp}"), None);
        return Ok(None);
    }
    let log_file = fs::File::create(base.join("mediamtx.log")).map_err(|e| e.to_string())?;
    let mut child = Command::new(base.join("mediamtx.exe"))
        .arg(base.join("mediamtx.yml"))
        .current_dir(base)
        .stdin(Stdio::null())
        .stdout(log_file.try_clone().map_err(|e| e.to_string())?)
        .stderr(log_file)
        .creation_flags(NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Cannot start MediaMTX: {e}"))?;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(15) {
        if port_open(9997) && port_open(HLS_PORT) {
            step(hub, MEDIAMTX, St::Done, &format!("Running: video on 127.0.0.1:{HLS_PORT}, scanner feed on 127.0.0.1:8554"), None);
            return Ok(Some(child));
        }
        if let Ok(Some(status)) = child.try_wait() {
            let text = fs::read_to_string(base.join("mediamtx.log")).unwrap_or_default();
            let tail: Vec<&str> = text.lines().rev().take(4).collect();
            let tail: Vec<&str> = tail.into_iter().rev().collect();
            step(hub, MEDIAMTX, St::Failed, &format!("MediaMTX exited ({status}): {}", tail.join(" | ")), None);
            return Err(format!("MediaMTX exited ({status}). See {}", base.join("mediamtx.log").display()));
        }
        thread::sleep(Duration::from_millis(250));
    }
    let _ = child.kill();
    step(hub, MEDIAMTX, St::Failed, "MediaMTX did not open its ports within 15 s. Is another program using port 8888, 8554 or 9997?", None);
    Err("MediaMTX did not start".into())
}

fn mtx(http: &ureq::Agent, method: &str, path: &str, body: Option<Value>) -> Res<Value> {
    let request = http.request(method, &format!("{API}{path}"));
    let result = match body {
        Some(body) => request.send_json(body),
        None => request.call(),
    };
    match result {
        Ok(response) => {
            let json = response.content_type().contains("json");
            let text = response.into_string().unwrap_or_default();
            Ok(if json && !text.is_empty() { serde_json::from_str(&text).unwrap_or(Value::Null) } else { Value::Null })
        }
        Err(ureq::Error::Transport(_)) => Err("cannot reach MediaMTX: is mediamtx running?".into()),
        Err(error) => Err(format!("MediaMTX {method} {path}: {}", describe(error))),
    }
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value["items"].as_array().into_iter().flatten()
}

// ---------------------------------------------------------------- Tailscale Funnel, step by step

fn tailscale_exe() -> Option<PathBuf> {
    let installed = PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe");
    if installed.exists() {
        return Some(installed);
    }
    Command::new("tailscale").arg("version").stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(NO_WINDOW).status().ok().filter(|s| s.success()).map(|_| PathBuf::from("tailscale"))
}

fn tailscale_json(ts: &Path, args: &[&str]) -> Value {
    Command::new(ts).args(args).creation_flags(NO_WINDOW).output().ok().and_then(|o| serde_json::from_slice(&o.stdout).ok()).unwrap_or(Value::Null)
}

/// Runs a tailscale command that may print a login.tailscale.com link and wait until it is used. The link is shown
/// in the step (and opened in the browser once). Returns whether it succeeded and everything it printed.
fn tailscale_interactive(hub: &Shared, ts: &Path, args: &[&str], i: usize, button: &str, instructions: &str) -> (bool, String) {
    let mut child = match Command::new(ts).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).creation_flags(NO_WINDOW).spawn() {
        Ok(child) => child,
        Err(e) => return (false, e.to_string()),
    };
    let output = Arc::new(Mutex::new(String::new()));
    let readers: Vec<_> = [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)]
        .into_iter()
        .flatten()
        .map(|stream| {
            let (output, hub) = (output.clone(), hub.clone());
            let (button, instructions) = (button.to_string(), instructions.to_string());
            thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    output.lock().unwrap().push_str(&format!("{line}\n"));
                    if let Some(url) = line.split_whitespace().find(|w| w.starts_with("https://login.tailscale.com/")) {
                        step(&hub, i, St::Action, &instructions, Some((&button, url)));
                        log(&hub, &format!("Tailscale needs you: {url}"));
                        open_url(url);
                    }
                }
            })
        })
        .collect();
    let ok = child.wait().map(|s| s.success()).unwrap_or(false);
    for reader in readers {
        let _ = reader.join();
    }
    let text = output.lock().unwrap().clone();
    (ok, text)
}

/// Installs and signs in to Tailscale if needed (with a button and the steps to follow), publishes the HLS port
/// with Funnel, and returns the public https address.
fn tailscale_funnel(hub: &Shared) -> Res<String> {
    step(hub, TS_INSTALL, St::Busy, "Looking for Tailscale...", None);
    let mut installing: Option<Child> = None;
    let ts = loop {
        if let Some(ts) = tailscale_exe() {
            break ts;
        }
        if hub.lock().unwrap().console {
            return Err("Tailscale is not installed. Install it from https://tailscale.com/download, or run the gateway without options.".into());
        }
        let clicked = std::mem::take(&mut hub.lock().unwrap().install_tailscale);
        if clicked && installing.is_none() {
            log(hub, "installing Tailscale with winget...");
            installing = Command::new("winget")
                .args(["install", "--id", "Tailscale.Tailscale", "-e", "--silent", "--accept-source-agreements", "--accept-package-agreements"])
                .creation_flags(NO_WINDOW)
                .spawn()
                .ok();
        }
        let busy = installing.as_mut().map(|c| matches!(c.try_wait(), Ok(None))).unwrap_or(false);
        if installing.is_some() && !busy {
            installing = None;
            if tailscale_exe().is_none() {
                step(hub, TS_INSTALL, St::Action, "The install did not finish (was the Windows prompt declined?). Click Install again, or install it from the download page.", Some(("Open download page", "https://tailscale.com/download/windows")));
            }
        } else if busy {
            step(hub, TS_INSTALL, St::Busy, "Installing Tailscale... click Yes if Windows asks for permission.", None);
        } else {
            step(hub, TS_INSTALL, St::Action, "Tailscale publishes the camera video over HTTPS. Click \"Install Tailscale\", or install it yourself from the download page. This continues by itself once it is installed.", Some(("Open download page", "https://tailscale.com/download/windows")));
        }
        thread::sleep(Duration::from_secs(2));
    };
    step(hub, TS_INSTALL, St::Done, &ts.display().to_string(), None);

    step(hub, TS_LOGIN, St::Busy, "Checking...", None);
    let mut status = Value::Null;
    for attempt in 0..120 {
        status = tailscale_json(&ts, &["status", "--json"]);
        match status["BackendState"].as_str() {
            Some("Running") => break,
            Some("NeedsLogin") | Some("Stopped") | Some("NoState") if attempt % 30 == 0 => {
                step(hub, TS_LOGIN, St::Busy, "Starting the Tailscale sign-in...", None);
                let (ok, out) = tailscale_interactive(hub, &ts, &["up"], TS_LOGIN, "Sign in to Tailscale",
                    "1. Click \"Sign in to Tailscale\" (it also opened in your browser).\n2. Sign in with the team's account (any login method works) and click Connect.\n3. This continues by itself.");
                if !ok && !out.is_empty() {
                    step(hub, TS_LOGIN, St::Action, &format!("Tailscale said: {}\nOpen Tailscale from the tray icon (bottom right), choose Log in, then wait here.", out.trim()), None);
                }
            }
            _ => thread::sleep(Duration::from_secs(1)), // the service is still starting (just installed)
        }
    }
    let host = status["Self"]["DNSName"].as_str().unwrap_or("").trim_end_matches('.').to_string();
    if status["BackendState"].as_str() != Some("Running") || host.is_empty() {
        step(hub, TS_LOGIN, St::Failed, "Tailscale is not signed in. Open Tailscale from the tray icon, sign in, then click Retry.", None);
        return Err("Tailscale is not signed in".into());
    }
    step(hub, TS_LOGIN, St::Done, &format!("Signed in as {host}"), None);

    step(hub, FUNNEL, St::Busy, "Checking...", None);
    let key = format!("{host}:443");
    let funnel = tailscale_json(&ts, &["funnel", "status", "--json"]);
    let proxied = funnel["Web"][&key]["Handlers"]["/"]["Proxy"].as_str() == Some(&format!("http://127.0.0.1:{HLS_PORT}"));
    if !(proxied && funnel["AllowFunnel"][&key].as_bool() == Some(true)) {
        step(hub, FUNNEL, St::Busy, "Turning on Funnel for the video port...", None);
        let (ok, out) = tailscale_interactive(hub, &ts, &["funnel", "--bg", &HLS_PORT.to_string()], FUNNEL, "Allow Funnel",
            "Funnel is off for this tailnet (asked once).\n1. Click \"Allow Funnel\" (it also opened in your browser).\n2. Sign in if asked, then click Enable (it turns on HTTPS and Funnel).\n3. This continues by itself.");
        if !ok {
            step(hub, FUNNEL, St::Failed, &format!("tailscale funnel --bg {HLS_PORT} failed: {}\nAllow Funnel in the Tailscale admin page, then click Retry.", out.trim()), Some(("Open Tailscale admin", "https://login.tailscale.com/admin/acls")));
            return Err("Tailscale Funnel could not be turned on".into());
        }
    }
    let public = format!("https://{host}");
    step(hub, FUNNEL, St::Done, &format!("{public} -> 127.0.0.1:{HLS_PORT}"), None);
    hub.lock().unwrap().public_url = public.clone();
    Ok(public)
}

// ---------------------------------------------------------------- sync

#[derive(Serialize, Deserialize, Clone, Copy)]
struct Counters {
    t: f64,
    bytes: f64,
    packets: f64,
    lost: f64,
}

/// gateway_state.json: stream names, what was sent to MediaMTX, the last link counters and when things were last
/// written.
#[derive(Serialize, Deserialize, Default)]
struct State {
    #[serde(default)]
    streams: BTreeMap<String, String>, // camera id -> stream name (MediaMTX path)
    #[serde(default)]
    applied: BTreeMap<String, String>, // stream name -> fingerprint of the settings last sent (MediaMTX hides passwords)
    #[serde(default)]
    link_counters: BTreeMap<String, Counters>,
    #[serde(default)]
    link_written: BTreeMap<String, f64>,
    #[serde(default)]
    public_check: Option<Value>,
    #[serde(default)]
    public_checked: f64,
}

impl State {
    fn load(base: &Path) -> Self {
        fs::read_to_string(base.join("gateway_state.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }
    fn save(&self, base: &Path) {
        let _ = fs::write(base.join("gateway_state.json"), serde_json::to_string_pretty(self).unwrap_or_default());
    }
}

/// One pass's view: the cameras, which have an RTSP address, their stream names, and which are streaming.
pub struct Pass {
    pub cameras: BTreeMap<String, Value>,
    pub sources: BTreeMap<String, Value>,
    pub streams: BTreeMap<String, String>,
    pub up: BTreeMap<String, bool>,
}

impl Pass {
    pub fn live(&self, cam: &str) -> bool {
        self.streams.get(cam).and_then(|s| self.up.get(s)).copied().unwrap_or(false)
    }
    fn streaming(&self) -> usize {
        self.sources.keys().filter(|cam| self.live(cam)).count()
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn token_hex(n: usize) -> String {
    let mut bytes = vec![0u8; n];
    getrandom::getrandom(&mut bytes).expect("random bytes");
    hex(&bytes)
}

fn fingerprint(conf: &Value) -> String {
    hex(&Sha256::digest(conf.to_string().as_bytes()))[..16].to_string() // serde_json objects keep keys sorted
}

pub fn path_part(text: &str) -> String {
    utf8_percent_encode(text, UNRESERVED).to_string()
}

/// Percent-encodes the user name and password, so a password typed as-is ("p@ss#1") still works. Already-encoded
/// credentials stay as they are. The host is whatever follows the last "@".
fn normalize_rtsp(url: &str) -> String {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    let Some(scheme_len) = ["rtsp://", "rtsps://"].iter().find(|s| lower.starts_with(**s)).map(|s| s.len()) else { return url.to_string() };
    let rest = &url[scheme_len..];
    let Some(at) = rest.rfind('@') else { return url.to_string() };
    let (userinfo, host_path) = (&rest[..at], &rest[at + 1..]);
    if host_path.split('/').next().unwrap_or("").is_empty() {
        return url.to_string();
    }
    let encode = |part: &str| path_part(&percent_decode_str(part).decode_utf8_lossy());
    let credentials = match userinfo.split_once(':') {
        Some((user, password)) => format!("{}:{}", encode(user), encode(password)),
        None => encode(userinfo),
    };
    format!("{}{credentials}@{host_path}", &url[..scheme_len])
}

/// The camera's own connection, from MediaMTX's RTSP counters: state, last error, bitrate and packet loss since the
/// previous reading.
fn link_stats(http: &ureq::Agent, name: &str, state: &mut State) -> Value {
    let source = mtx(http, "GET", &format!("/v3/paths/static-sources/get/{}", path_part(name)), None).unwrap_or(Value::Null);
    let counters = &source["typeSpecific"];
    let number = |key: &str| counters[key].as_f64().unwrap_or(0.0);
    let now = Counters { t: epoch(), bytes: number("inboundBytes"), packets: number("inboundRTPPackets"), lost: number("inboundRTPPacketsLost") };
    let before = state.link_counters.insert(name.to_string(), now);
    let mut stats = json!({
        "state": source["state"].as_str().unwrap_or("unknown"),
        "error": source["lastError"].as_str().filter(|e| !e.is_empty()),
        "checked_at": now_iso(),
    });
    // counters restart with MediaMTX: only compare readings that went forward
    if let Some(b) = before.filter(|b| now.t > b.t && now.bytes >= b.bytes && now.packets >= b.packets) {
        stats["kbps"] = json!(((now.bytes - b.bytes) * 8.0 / 1000.0 / (now.t - b.t)).round());
        let (got, lost) = (now.packets - b.packets, (now.lost - b.lost).max(0.0));
        stats["loss_pct"] = json!(if got + lost > 0.0 { (1000.0 * lost / (got + lost)).round() / 10.0 } else { 0.0 });
    }
    stats
}

/// Does the dashboard's gateway address reach this PC's MediaMTX? Every MediaMTX answer (even a 404) carries
/// "Server: mediamtx", so a wrong address (another site, a typo, Funnel off) is caught even when it answers.
fn check_public(checker: &ureq::Agent, gateway: &str) -> Value {
    let mut result = json!({ "url": gateway, "ok": false, "error": null, "checked_at": now_iso() });
    let response = match checker.get(&format!("{gateway}/")).call() {
        Ok(response) | Err(ureq::Error::Status(_, response)) => response,
        Err(ureq::Error::Transport(t)) => {
            let text = t.to_string().to_lowercase();
            result["error"] = json!(if text.contains("certificate") || text.contains("tls") || text.contains("ssl") {
                "Its HTTPS certificate is not valid. With Tailscale, turn on HTTPS for the tailnet.".to_string()
            } else {
                format!("Nothing answers at this address. Check it, and that Tailscale Funnel is on (tailscale funnel --bg {HLS_PORT}).")
            });
            return result;
        }
    };
    if response.header("Server").is_some_and(|s| s.eq_ignore_ascii_case("mediamtx")) {
        result["ok"] = json!(true);
    } else {
        result["error"] = json!(format!("It answers (HTTP {}), but not as this gateway. Check the address, or run: tailscale funnel --bg {HLS_PORT}", response.status()));
    }
    result
}

/// One pass: MediaMTX paths, the dashboard's camera rows, link health, the check-in and the public-address check.
fn sync(db: &Supabase, http: &ureq::Agent, checker: &ureq::Agent, st: &mut State, base: &Path, hub: &Shared) -> Res<Pass> {
    let settings = db.get("alert_settings", "select=stream_gateway_url&id=eq.1")?;
    let gateway = settings.first().and_then(|s| s["stream_gateway_url"].as_str()).unwrap_or("").trim_end_matches('/').to_string();
    let cameras: BTreeMap<String, Value> = db
        .get("cameras", "select=id,name,stream_url,stream_ai_url,status&removed_at=is.null")?
        .into_iter()
        .filter_map(|c| Some((c["id"].as_str()?.to_string(), c)))
        .collect();
    let sources: BTreeMap<String, Value> = db
        .get("camera_sources", "select=camera_id,rtsp_url,rtsp_tcp")?
        .into_iter()
        .filter_map(|s| Some((s["camera_id"].as_str()?.to_string(), s)))
        .filter(|(id, _)| cameras.contains_key(id))
        .collect();
    for cam in sources.keys() {
        st.streams.entry(cam.clone()).or_insert_with(|| format!("{cam}-{}", token_hex(6)));
    }

    // 1. MediaMTX paths: add new cameras, update changed ones, remove cameras that lost their RTSP address
    let listed = mtx(http, "GET", "/v3/config/paths/list?itemsPerPage=1000", None)?;
    let configured: BTreeSet<String> = items(&listed).filter_map(|i| i["name"].as_str().map(String::from)).collect();
    for (cam, src) in &sources {
        let name = st.streams[cam].clone();
        let conf = json!({
            "source": normalize_rtsp(src["rtsp_url"].as_str().unwrap_or("")),
            "sourceOnDemand": false, // always pulling: the status is real
            "rtspTransport": if src["rtsp_tcp"].as_bool().unwrap_or(true) { "tcp" } else { "automatic" },
        });
        let sent = fingerprint(&conf);
        if !configured.contains(&name) {
            // new, or MediaMTX restarted and forgot it
            mtx(http, "POST", &format!("/v3/config/paths/add/{}", path_part(&name)), Some(conf))?;
            log(hub, &format!("added {name}"));
        } else if st.applied.get(&name) != Some(&sent) {
            mtx(http, "PATCH", &format!("/v3/config/paths/patch/{}", path_part(&name)), Some(conf))?;
            log(hub, &format!("updated {name}"));
        }
        st.applied.insert(name.clone(), sent);
        let ai = format!("{name}-ai"); // the scanner publishes the AI view here (see scan.rs)
        if !configured.contains(&ai) {
            mtx(http, "POST", &format!("/v3/config/paths/add/{}", path_part(&ai)), Some(json!({ "source": "publisher" })))?;
        }
    }
    let gone: Vec<String> = st.streams.keys().filter(|c| !sources.contains_key(*c)).cloned().collect();
    for cam in gone {
        let name = st.streams.remove(&cam).unwrap_or_default();
        st.applied.remove(&name);
        if configured.contains(&name) {
            mtx(http, "DELETE", &format!("/v3/config/paths/delete/{}", path_part(&name)), None)?;
            log(hub, &format!("removed {name}"));
        }
        if configured.contains(&format!("{name}-ai")) {
            mtx(http, "DELETE", &format!("/v3/config/paths/delete/{}", path_part(&format!("{name}-ai"))), None)?;
        }
    }

    // 2. the dashboard: where to watch, and whether the camera is up (a "maintenance" status set by hand is kept)
    let paths = mtx(http, "GET", "/v3/paths/list?itemsPerPage=1000", None)?;
    let up: BTreeMap<String, bool> = items(&paths)
        .filter_map(|i| Some((i["name"].as_str()?.to_string(), i["available"].as_bool().or(i["ready"].as_bool()).unwrap_or(false))))
        .collect();
    for (cam, camera) in &cameras {
        let mut change = Map::new();
        if sources.contains_key(cam) {
            let name = &st.streams[cam];
            if !gateway.is_empty() {
                let url = format!("{gateway}/{name}/index.m3u8");
                if camera["stream_url"].as_str() != Some(url.as_str()) {
                    change.insert("stream_url".into(), json!(url));
                }
            }
            // the AI view only while the scanner is publishing it: the dashboard shows its switch then
            let ai_url = (!gateway.is_empty() && up.get(&format!("{name}-ai")).copied().unwrap_or(false)).then(|| format!("{gateway}/{name}-ai/index.m3u8"));
            if camera["stream_ai_url"].as_str() != ai_url.as_deref() && (ai_url.is_some() || camera["stream_ai_url"].as_str().unwrap_or("").starts_with(&format!("{gateway}/"))) {
                change.insert("stream_ai_url".into(), json!(ai_url));
            }
            let status = if up.get(name).copied().unwrap_or(false) { "live" } else { "offline" };
            let current = camera["status"].as_str();
            if matches!(current, None | Some("live") | Some("offline")) && current != Some(status) {
                change.insert("status".into(), json!(status));
            }
        } else if !gateway.is_empty() && camera["stream_url"].as_str().unwrap_or("").starts_with(&format!("{gateway}/")) {
            change.insert("stream_url".into(), Value::Null); // its RTSP address was removed: stop pointing at the gateway
            change.insert("link_stats".into(), Value::Null);
            change.insert("stream_ai_url".into(), Value::Null);
        }
        if !change.is_empty() {
            let change = Value::Object(change);
            db.patch("cameras", &format!("id=eq.{}", path_part(cam)), change.clone())?;
            log(hub, &format!("{cam}: {change}"));
        }
    }

    // 3. camera link health for the dashboard's signal bars, written every 30 s (not logged: it changes every time)
    let now = epoch();
    for cam in sources.keys() {
        if now - st.link_written.get(cam).copied().unwrap_or(0.0) >= 30.0 {
            let name = st.streams[cam].clone();
            let stats = link_stats(http, &name, st);
            db.patch("cameras", &format!("id=eq.{}", path_part(cam)), json!({ "link_stats": stats }))?;
            st.link_written.insert(cam.clone(), now);
        }
    }
    st.link_written.retain(|cam, _| sources.contains_key(cam));

    // 4. check in, and check the public address when it changes and once a minute
    let mut checkin = json!({ "stream_gateway_seen_at": now_iso() });
    let last_url = st.public_check.as_ref().and_then(|c| c["url"].as_str()).map(String::from);
    if !gateway.is_empty() && (last_url.as_deref() != Some(gateway.as_str()) || now - st.public_checked >= 60.0) {
        let check = check_public(checker, &gateway);
        let last_ok = st.public_check.as_ref().map(|c| c["ok"].clone());
        if last_ok.as_ref() != Some(&check["ok"]) || last_url.as_deref() != Some(gateway.as_str()) {
            let verdict = if check["ok"] == json!(true) { "reachable".to_string() } else { check["error"].as_str().unwrap_or("").to_string() };
            log(hub, &format!("public address {gateway}: {verdict}"));
        }
        checkin["stream_gateway_check"] = check.clone();
        st.public_check = Some(check);
        st.public_checked = now;
    } else if gateway.is_empty() && st.public_check.is_some() {
        st.public_check = None;
        checkin["stream_gateway_check"] = Value::Null;
    }
    db.patch("alert_settings", "id=eq.1", checkin)?;
    st.save(base);
    match st.public_check.as_ref() {
        _ if gateway.is_empty() => step(hub, ADDRESS, St::Failed, "No gateway address in the dashboard yet.", None),
        Some(c) if c["ok"] == json!(true) => step(hub, ADDRESS, St::Done, &format!("{gateway} reaches this PC"), None),
        Some(c) => step(hub, ADDRESS, St::Failed, &format!("{gateway}: {}", c["error"].as_str().unwrap_or("not reachable")), None),
        None => {}
    }
    Ok(Pass { cameras, sources, streams: st.streams.clone(), up })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rtsp_passwords_are_encoded_once() {
        assert_eq!(normalize_rtsp("rtsp://admin:p@ss#1@192.168.1.64:554/Streaming/101"), "rtsp://admin:p%40ss%231@192.168.1.64:554/Streaming/101");
        assert_eq!(normalize_rtsp("rtsp://admin:p%40ss@cam/x"), "rtsp://admin:p%40ss@cam/x");
        assert_eq!(normalize_rtsp("RTSP://u@cam:554"), "RTSP://u@cam:554");
        assert_eq!(normalize_rtsp(" rtsp://cam/stream "), "rtsp://cam/stream");
        assert_eq!(normalize_rtsp("rtsp://user:pw@/nohost"), "rtsp://user:pw@/nohost");
    }

    #[test]
    fn fingerprint_ignores_key_order() {
        assert_eq!(fingerprint(&json!({"a": 1, "b": 2})), fingerprint(&json!({"b": 2, "a": 1})));
        assert_eq!(fingerprint(&json!({"a": 1})).len(), 16);
    }
}

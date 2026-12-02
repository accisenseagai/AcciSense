//! Setup (Supabase, MediaMTX, Tailscale Funnel) and the gateway sync loop. Progress goes to the Hub, which the
//! window shows (or which prints to the console with --once).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, thread};

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::rtsp::{normalize_rtsp, without_loc};
use crate::scan::Scanner;

const MTX_VERSION: &str = "v1.21.4";
// (file, SHA-256) from the GitHub release checksums
const MTX_DOWNLOAD: (&str, &str) = if cfg!(windows) {
    ("windows_amd64.zip", "835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8")
} else if cfg!(target_arch = "aarch64") {
    ("darwin_arm64.tar.gz", "20dfa23c1db149b935c2f23439ffbf0820a0ac1d6979a6eb9b21f74fc8376647")
} else {
    ("darwin_amd64.tar.gz", "c8e2423944731bfa11f29029786961492639ffbacd30c0013aa0556a37d112b8")
};
const MTX_YML: &str = include_str!("../../mediamtx.yml");
const API: &str = "http://127.0.0.1:9997";
pub const HLS_PORT: u16 = 8888;
const INTERVAL: Duration = Duration::from_secs(10);
#[cfg(windows)]
pub const NO_WINDOW: u32 = 0x0800_0000; // CREATE_NO_WINDOW: child consoles stay hidden (and their children's too)
// RFC 3986 unreserved characters stay; everything else in a user name or password is percent-encoded.
const UNRESERVED: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

pub type Res<T> = Result<T, String>;

pub const PLATFORM: &str = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" };
const EXE: &str = std::env::consts::EXE_SUFFIX;
const YTDLP_VERSION: &str = "2026.11.23";
// from the release's SHA2-256SUMS
const YTDLP_SHA256: &str = if cfg!(windows) { "622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c" } else { "57654854886d0398a798895aadf5173e2749fbb5e249b9f3728022ab376e11fb" };
const YTDLP_ASSET: &str = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp_macos" };
const YOUTUBE_REFRESH_S: f64 = 3.0 * 3600.0; // YouTube's stream addresses expire after ~6 h: fetch a new one before
const YOUTUBE_RETRY_S: f64 = 120.0;           // a stream that is not playing is looked up again at most this often

/// Child processes start without a console window on Windows (CREATE_NO_WINDOW); elsewhere this does nothing.
pub trait Quiet {
    fn quiet(&mut self) -> &mut Self;
}

impl Quiet for Command {
    fn quiet(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            self.creation_flags(NO_WINDOW);
        }
        self
    }
}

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
pub const SCANNER: usize = 7;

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
    pub me: Me,                                  // this gateway's id and name in the dashboard
}

/// This gateway in the dashboard's gateways table. The id is made once and kept in gateway_id.txt.
#[derive(Clone, Default)]
pub struct Me {
    pub id: String,
    pub name: String,
    pub primary: bool, // the primary gateway also takes the cameras assigned to no gateway
}

pub type Shared = Arc<Mutex<Hub>>;

impl Hub {
    pub fn new(console: bool) -> Self {
        let titles = ["Supabase connection", "MediaMTX video server", "Tailscale installed", "Tailscale signed in",
            "Tailscale Funnel (HTTPS)", "Dashboard address", "Camera sync", "Accident scanner"];
        Hub {
            steps: titles.iter().map(|t| Step { title: t, state: St::Waiting, detail: String::new(), link: None }).collect(),
            log: VecDeque::new(), cams: Vec::new(), public_url: String::new(), console, need_key: None, key_reply: None,
            install_tailscale: false, scan_off: BTreeSet::new(), sjroad: None, base: PathBuf::new(), stopped: None,
            me: Me::default(),
        }
    }
}

pub fn log(hub: &Shared, text: &str) {
    let line = format!("{}  {text}", chrono::Local::now().format("%H:%M:%S"));
    let mut h = hub.lock().unwrap();
    if h.console {
        println!("{line}");
    }
    // also in gateway.log next to the gateway's settings: readable when the window cannot be seen or copied
    if !h.base.as_os_str().is_empty() {
        if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(h.base.join("gateway.log")) {
            let _ = writeln!(file, "{line}");
        }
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
    if cfg!(windows) {
        let _ = Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).quiet().spawn();
    } else {
        let _ = Command::new("open").arg(url).spawn();
    }
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

pub fn epoch() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

pub fn agent(timeout_s: u64, redirects: u32) -> ureq::Agent {
    let tls = native_tls::TlsConnector::new().expect("system TLS");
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
    if let Some(gateway) = crate::bundle::prepare() {
        return gateway; // the Mac app: ~/Library/Application Support/AcciSense/sjroad_v2/gateway
    }
    let exe = env::current_exe().unwrap_or_default();
    let here = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut candidates = vec![here.clone()];
    // macOS: .../gateway/AcciSense Gateway.app/Contents/MacOS/accisense-gateway -> .../gateway
    candidates.extend(exe.ancestors().filter(|p| p.extension().is_some_and(|e| e == "app")).filter_map(|p| p.parent()).map(Path::to_path_buf));
    candidates.extend(exe.ancestors().filter(|p| p.ends_with("app")).filter_map(|p| p.parent()).map(Path::to_path_buf));
    let app_folder = exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")).and_then(Path::parent).map(Path::to_path_buf);
    // first run of a Mac app outside sjroad_v2/gateway: the folder that holds the .app, never inside the bundle
    candidates.into_iter().find(|dir| dir.join("mediamtx.yml").exists()).or(app_folder).unwrap_or(here)
}

// ---------------------------------------------------------------- setup + loop

pub fn run(hub: Shared, once: bool, no_tailscale: bool) {
    // a crash in setup must show as "Stopped" with its reason, not as a step that keeps loading
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| setup_and_sync(&hub, once, no_tailscale)));
    let error = match result {
        Ok(Ok(())) => return,
        Ok(Err(error)) => error,
        Err(panic) => format!("the gateway crashed: {}", panic.downcast_ref::<String>().cloned().or_else(|| panic.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()),
    };
    hub.clear_poison();
    log(&hub, &format!("stopped: {error}"));
    hub.lock().unwrap().stopped = Some(error);
}

fn setup_and_sync(hub: &Shared, once: bool, no_tailscale: bool) -> Res<()> {
    let base = base_dir();
    let sjroad = base.parent().filter(|p| p.join("detect_accidents.py").exists()).map(Path::to_path_buf);
    if fs::metadata(base.join("gateway.log")).is_ok_and(|m| m.len() > 5 << 20) {
        let _ = fs::rename(base.join("gateway.log"), base.join("gateway.old.log"));
    }
    {
        let mut h = hub.lock().unwrap();
        h.base = base.clone();
        h.sjroad = sjroad.clone();
        h.stopped = None;
    }
    log(hub, &format!("AcciSense camera gateway {} ({PLATFORM}) in {}", env!("CARGO_PKG_VERSION"), base.display()));

    step(hub, SUPABASE, St::Busy, "Connecting...", None);
    let db = Supabase::connect(&base, hub)?;
    let mut me = identity(&base);
    register(&db, &mut me, hub)?;
    step(hub, SUPABASE, St::Done, &format!("{}  (this gateway: {}{})", db.url, me.name, if me.primary { ", primary" } else { "" }), None);
    hub.lock().unwrap().me = me.clone();

    step(hub, MEDIAMTX, St::Busy, "Checking...", None);
    ensure_mediamtx(&base, hub)?;

    if no_tailscale {
        for i in [TS_INSTALL, TS_LOGIN, FUNNEL] {
            step(hub, i, St::Done, "Skipped (--no-tailscale): the address set in the dashboard is used", None);
        }
    } else {
        let public = tailscale_funnel(hub)?;
        db.patch("gateways", &format!("id=eq.{}", me.id), json!({ "url": public }))?;
        if me.primary {
            let current = db.get("alert_settings", "select=stream_gateway_url&id=eq.1")?;
            let current = current.first().and_then(|s| s["stream_gateway_url"].as_str()).unwrap_or("").trim_end_matches('/').to_string();
            if current != public {
                db.patch("alert_settings", "id=eq.1", json!({ "stream_gateway_url": public }))?;
                log(hub, &format!("dashboard gateway address set to {public}{}", if current.is_empty() { String::new() } else { format!(" (was {current})") }));
            }
        }
    }
    step(hub, ADDRESS, St::Busy, "Checking that the address reaches this PC...", None);

    let mut mediamtx = start_mediamtx(&base, hub)?;
    let http = agent(10, 5);
    let checker = agent(8, 0); // the public-address check must see MediaMTX's own answer, not follow redirects
    match (&sjroad, crate::bundle::bundled_scanner().is_some()) {
        (Some(sj), true) if !once => {
            // the Mac app sets up the scanner's Python on first run, while the cameras already stream
            let (sj, hub) = (sj.clone(), hub.clone());
            thread::spawn(move || {
                while let Err(e) = crate::bundle::ensure_python(&sj, &hub) {
                    log(&hub, &format!("scanner setup: {e}"));
                    step(&hub, SCANNER, St::Failed, &format!("{e}\nTried again in 1 min (check the internet connection)."), None);
                    thread::sleep(Duration::from_secs(60));
                }
            });
        }
        (Some(_), true) => step(hub, SCANNER, St::Done, "Set up with --setup-scanner", None),
        (Some(sj), false) => step(hub, SCANNER, St::Done, &format!("Detector in {}", sj.display()), None),
        (None, _) => step(hub, SCANNER, St::Done, "Off: put this program in sjroad_v2\\gateway, next to the detector, to scan cameras", None),
    }
    let mut state = State::load(&base);
    let mut scanner = Scanner::new(hub.clone(), sjroad);
    let mut last = None;
    loop {
        match sync(&db, &http, &checker, &mut state, &base, hub, &mut me) {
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
            step(hub, SUPABASE, St::Busy, &format!("Connecting to {}...", db.url), None);
            log(hub, &format!("checking the Supabase key at {}", db.url));
            let (tx, rx) = std::sync::mpsc::channel();
            let probe = Supabase { url: db.url.clone(), key: db.key.clone(), agent: db.agent.clone() };
            thread::spawn(move || {
                let _ = tx.send(probe.get("alert_settings", "select=id&id=eq.1"));
            });
            let answer = rx.recv_timeout(Duration::from_secs(25)).unwrap_or_else(|e| Err(match e {
                std::sync::mpsc::RecvTimeoutError::Timeout => "no answer within 25 s".to_string(),
                std::sync::mpsc::RecvTimeoutError::Disconnected => "the connection check crashed".to_string(),
            }));
            if let Err(e) = &answer {
                log(hub, &format!("Supabase check failed: {e}"));
            }
            match answer {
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

    /// Inserts the row unless one with the same primary key exists (then nothing changes).
    pub fn insert_new(&self, table: &str, body: Value) -> Res<()> {
        self.request("POST", table, "").set("Prefer", "resolution=ignore-duplicates,return=minimal").send_json(body).map_err(|e| format!("{table}: {}", describe(e)))?;
        Ok(())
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
    let exe = base.join(format!("mediamtx{EXE}"));
    if !exe.exists() {
        let name = format!("mediamtx_{MTX_VERSION}_{}", MTX_DOWNLOAD.0);
        step(hub, MEDIAMTX, St::Busy, &format!("Downloading MediaMTX {MTX_VERSION} (once, about 20 MB)..."), None);
        let url = format!("https://github.com/bluenviron/mediamtx/releases/download/{MTX_VERSION}/{name}");
        let response = agent(180, 5).get(&url).call().map_err(|e| format!("MediaMTX download failed: {}", describe(e)))?;
        let mut zip = Vec::new();
        response.into_reader().take(200 << 20).read_to_end(&mut zip).map_err(|e| e.to_string())?;
        let actual = hex(&Sha256::digest(&zip));
        if actual != MTX_DOWNLOAD.1 {
            return Err(format!("Checksum mismatch for {name} (got {actual}). Not installing."));
        }
        if cfg!(windows) {
            let mut archive = zip::ZipArchive::new(io::Cursor::new(zip)).map_err(|e| e.to_string())?;
            let mut file = archive.by_name("mediamtx.exe").map_err(|e| e.to_string())?;
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            fs::write(&exe, bytes).map_err(|e| e.to_string())?;
        } else {
            let archive = base.join(&name);
            fs::write(&archive, zip).map_err(|e| e.to_string())?;
            let ok = Command::new("tar").args(["-xzf", &name, "mediamtx"]).current_dir(base).status().map(|s| s.success()).unwrap_or(false);
            let _ = fs::remove_file(&archive);
            if !ok {
                return Err(format!("Could not unpack {name}"));
            }
        }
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
    let mut child = Command::new(base.join(format!("mediamtx{EXE}")))
        .arg(base.join("mediamtx.yml"))
        .current_dir(base)
        .stdin(Stdio::null())
        .stdout(log_file.try_clone().map_err(|e| e.to_string())?)
        .stderr(log_file)
        .quiet()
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
    let installed = [r"C:\Program Files\Tailscale\tailscale.exe", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"];
    if let Some(found) = installed.iter().map(PathBuf::from).find(|p| p.exists()) {
        return Some(found);
    }
    Command::new("tailscale").arg("version").stdout(Stdio::null()).stderr(Stdio::null()).quiet().status().ok().filter(|s| s.success()).map(|_| PathBuf::from("tailscale"))
}

fn tailscale_json(ts: &Path, args: &[&str]) -> Value {
    Command::new(ts).args(args).quiet().output().ok().and_then(|o| serde_json::from_slice(&o.stdout).ok()).unwrap_or(Value::Null)
}

/// Runs a tailscale command that may print a login.tailscale.com link and wait until it is used. The link is shown
/// in the step (and opened in the browser once). Returns whether it succeeded and everything it printed.
fn tailscale_interactive(hub: &Shared, ts: &Path, args: &[&str], i: usize, button: &str, instructions: &str) -> (bool, String) {
    let mut child = match Command::new(ts).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).quiet().spawn() {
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
const TS_DOWNLOAD: &str = if cfg!(windows) { "https://tailscale.com/download/windows" } else { "https://tailscale.com/download/mac" };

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
        if clicked && !cfg!(windows) {
            open_url(TS_DOWNLOAD); // a Mac installs it from the App Store or the download page
        } else if clicked && installing.is_none() {
            log(hub, "installing Tailscale with winget...");
            installing = Command::new("winget")
                .args(["install", "--id", "Tailscale.Tailscale", "-e", "--silent", "--accept-source-agreements", "--accept-package-agreements"])
                .quiet()
                .spawn()
                .ok();
        }
        let busy = installing.as_mut().map(|c| matches!(c.try_wait(), Ok(None))).unwrap_or(false);
        if installing.is_some() && !busy {
            installing = None;
            if tailscale_exe().is_none() {
                step(hub, TS_INSTALL, St::Action, "The install did not finish (was the permission prompt declined?). Click Install again, or install it from the download page.", Some(("Open download page", TS_DOWNLOAD)));
            }
        } else if busy {
            step(hub, TS_INSTALL, St::Busy, "Installing Tailscale... click Yes if asked for permission.", None);
        } else {
            step(hub, TS_INSTALL, St::Action, "Tailscale publishes the camera video over HTTPS. Click \"Install Tailscale\", or install it yourself from the download page. This continues by itself once it is installed.", Some(("Open download page", TS_DOWNLOAD)));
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
    #[serde(skip)]
    peds: BTreeSet<String>, // last pedestrian-watch setting read, kept when a read fails (see sync)
    #[serde(skip)]
    youtube: BTreeMap<String, (String, String, f64)>, // camera id -> (YouTube link, stream address, when looked up)
    #[serde(skip)]
    was_up: BTreeMap<String, bool>,                   // stream name -> playing at the last pass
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
    pub peds: BTreeSet<String>, // cameras whose scanner also watches for vehicles hitting pedestrians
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
fn sync(db: &Supabase, http: &ureq::Agent, checker: &ureq::Agent, st: &mut State, base: &Path, hub: &Shared, me: &mut Me) -> Res<Pass> {
    let gateways = db.get("gateways", "select=id,name,url,is_primary")?;
    let mine = gateways.iter().find(|g| g["id"].as_str() == Some(me.id.as_str()));
    if mine.is_none() {
        register(db, me, hub)?; // removed in the dashboard while running: come back
    } else {
        me.primary = mine.and_then(|g| g["is_primary"].as_bool()).unwrap_or(false);
        me.name = mine.and_then(|g| g["name"].as_str()).unwrap_or(&me.name).to_string();
        if !gateways.iter().any(|g| g["is_primary"].as_bool() == Some(true)) {
            claim_primary(db, me, hub);
        }
    }
    hub.lock().unwrap().me = me.clone();
    let settings = db.get("alert_settings", "select=stream_gateway_url&id=eq.1")?;
    let legacy = settings.first().and_then(|s| s["stream_gateway_url"].as_str()).unwrap_or("").trim_end_matches('/').to_string();
    let own = mine.and_then(|g| g["url"].as_str()).unwrap_or("").trim_end_matches('/').to_string();
    // --no-tailscale on the primary: the address typed in the dashboard's Settings
    let gateway = if own.is_empty() && me.primary { legacy } else { own };
    let cameras: BTreeMap<String, Value> = db
        .get("cameras", "select=id,name,stream_url,stream_ai_url,status,gateway_id&removed_at=is.null")?
        .into_iter()
        .filter(|c| match c["gateway_id"].as_str() {
            Some(id) => id == me.id,
            None => me.primary, // cameras assigned to no gateway go to the primary one
        })
        .filter_map(|c| Some((c["id"].as_str()?.to_string(), c)))
        .collect();
    // the camera setting "also watch for pedestrians": its own query, so a database without that column yet (or an
    // error reading it) never stops the cameras from streaming. A failed read keeps the last setting: treating it as
    // "off" would restart every pedestrian camera's scanner twice on one network blip.
    if let Ok(rows) = db.get("cameras", "select=id&detect_pedestrians=is.true&removed_at=is.null") {
        st.peds = rows.into_iter().filter_map(|c| c["id"].as_str().map(String::from)).collect();
    }
    let peds = st.peds.clone();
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
    st.youtube.retain(|cam, _| sources.contains_key(cam));
    for (cam, src) in &sources {
        let name = st.streams[cam].clone();
        let link = src["rtsp_url"].as_str().unwrap_or("");
        let conf = if is_youtube(link) {
            // MediaMTX reads YouTube's HLS stream; its address comes from yt-dlp and expires, so it is looked up again
            let now = epoch();
            let cached = st.youtube.get(cam).filter(|(l, _, _)| l.as_str() == link).cloned();
            let playing = st.was_up.get(&name).copied().unwrap_or(false);
            let due = match &cached {
                None => true,
                Some((_, _, at)) => now - at >= YOUTUBE_REFRESH_S || (!playing && now - at >= YOUTUBE_RETRY_S),
            };
            let stream = if due {
                match youtube_stream(base, link, hub) {
                    Ok(stream) => {
                        st.youtube.insert(cam.clone(), (link.to_string(), stream.clone(), now));
                        Some(stream)
                    }
                    Err(e) => {
                        log(hub, &format!("{cam}: YouTube: {e} (tried again in 2 min)"));
                        st.youtube.insert(cam.clone(), (link.to_string(), cached.as_ref().map(|c| c.1.clone()).unwrap_or_default(), now));
                        cached.map(|c| c.1).filter(|s| !s.is_empty())
                    }
                }
            } else {
                cached.map(|c| c.1)
            };
            match stream {
                Some(stream) => json!({ "source": stream, "sourceOnDemand": false }),
                None => continue, // not live, or yt-dlp failed: tried again in 2 min
            }
        } else {
            json!({
                "source": normalize_rtsp(&without_loc(link)),
                "sourceOnDemand": false, // always pulling: the status is real
                "rtspTransport": if src["rtsp_tcp"].as_bool().unwrap_or(true) { "tcp" } else { "automatic" },
            })
        };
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
    st.was_up = up.clone();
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
    let mut stats = crate::machine::stats();
    if let Some(sj) = base.parent() {
        stats["cameras"] = crate::machine::camera_usage(&sj.join("incidents_live")); // per-camera scanner usage
    }
    let mut checkin = json!({ "stream_gateway_seen_at": now_iso(), "stream_gateway_stats": stats.clone() });
    let mut row = json!({ "seen_at": now_iso(), "stats": stats, "platform": PLATFORM });
    let last_url = st.public_check.as_ref().and_then(|c| c["url"].as_str()).map(String::from);
    if !gateway.is_empty() && (last_url.as_deref() != Some(gateway.as_str()) || now - st.public_checked >= 60.0) {
        let check = check_public(checker, &gateway);
        let last_ok = st.public_check.as_ref().map(|c| c["ok"].clone());
        if last_ok.as_ref() != Some(&check["ok"]) || last_url.as_deref() != Some(gateway.as_str()) {
            let verdict = if check["ok"] == json!(true) { "reachable".to_string() } else { check["error"].as_str().unwrap_or("").to_string() };
            log(hub, &format!("public address {gateway}: {verdict}"));
        }
        checkin["stream_gateway_check"] = check.clone();
        row["public_check"] = check.clone();
        st.public_check = Some(check);
        st.public_checked = now;
    } else if gateway.is_empty() && st.public_check.is_some() {
        st.public_check = None;
        checkin["stream_gateway_check"] = Value::Null;
        row["public_check"] = Value::Null;
    }
    db.patch("gateways", &format!("id=eq.{}", me.id), row)?;
    if me.primary {
        db.patch("alert_settings", "id=eq.1", checkin)?; // what single-gateway dashboards and demo_runner.py read
    }
    st.save(base);
    match st.public_check.as_ref() {
        _ if gateway.is_empty() => step(hub, ADDRESS, St::Failed, "No address for this gateway in the dashboard yet.", None),
        Some(c) if c["ok"] == json!(true) => step(hub, ADDRESS, St::Done, &format!("{gateway} reaches this PC"), None),
        Some(c) => step(hub, ADDRESS, St::Failed, &format!("{gateway}: {}", c["error"].as_str().unwrap_or("not reachable")), None),
        None => {}
    }
    Ok(Pass { cameras, sources, streams: st.streams.clone(), up, peds })
}

// ---------------------------------------------------------------- this gateway in the dashboard

fn computer_name() -> String {
    let named = env::var("COMPUTERNAME").ok().filter(|n| !n.is_empty());
    named
        .or_else(|| Command::new("scutil").args(["--get", "ComputerName"]).output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|n| !n.is_empty()))
        .or_else(|| Command::new("hostname").quiet().output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|n| !n.is_empty()))
        .unwrap_or_else(|| "gateway".into())
}

/// A dashboard id from a computer name: lower-case letters, digits and dashes, then a random suffix.
fn new_id(name: &str) -> String {
    let slug: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let slug: String = slug.split('-').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("-").chars().take(40).collect();
    format!("{}-{}", if slug.len() >= 2 { slug } else { "gateway".into() }, token_hex(3))
}

pub fn identity(base: &Path) -> Me {
    let name = computer_name();
    let file = base.join("gateway_id.txt");
    let id = fs::read_to_string(&file).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).unwrap_or_else(|| {
        let id = new_id(&name);
        let _ = fs::write(&file, &id);
        id
    });
    Me { id, name, primary: false }
}

/// Adds this gateway to the dashboard's list (once; a name an admin gave it is kept), and makes it the primary when
/// there is none yet: the first gateway of a setup takes every camera that is not assigned to another one.
fn register(db: &Supabase, me: &mut Me, hub: &Shared) -> Res<()> {
    db.insert_new("gateways", json!({ "id": me.id, "name": me.name, "platform": PLATFORM }))?;
    let rows = db.get("gateways", "select=id,name,is_primary")?;
    if let Some(row) = rows.iter().find(|g| g["id"].as_str() == Some(me.id.as_str())) {
        me.name = row["name"].as_str().unwrap_or(&me.name).to_string();
        me.primary = row["is_primary"].as_bool().unwrap_or(false);
    }
    if !rows.iter().any(|g| g["is_primary"].as_bool() == Some(true)) {
        claim_primary(db, me, hub);
    }
    Ok(())
}

fn claim_primary(db: &Supabase, me: &mut Me, hub: &Shared) {
    // a unique index allows one primary: if another gateway claimed it at the same moment, this one fails
    if db.patch("gateways", &format!("id=eq.{}", me.id), json!({ "is_primary": true })).is_ok() {
        me.primary = true;
        log(hub, "this is now the primary gateway: it also takes the cameras assigned to no gateway");
    }
}

// ---------------------------------------------------------------- YouTube live streams

pub fn is_youtube(url: &str) -> bool {
    let u = url.trim().to_lowercase();
    ["https://www.youtube.com/", "https://youtube.com/", "https://m.youtube.com/", "https://youtu.be/"].iter().any(|p| u.starts_with(p))
}

/// yt-dlp: the one on this computer's PATH, else a pinned copy downloaded next to the gateway (checksum checked).
fn ytdlp(base: &Path, hub: &Shared) -> Res<PathBuf> {
    // the Mac app's scanner Python has one (see bundle.rs)
    if let Some(own) = base.parent().map(|sj| sj.join("venv").join("bin").join("yt-dlp")).filter(|p| p.exists()) {
        return Ok(own);
    }
    if Command::new("yt-dlp").arg("--version").stdout(Stdio::null()).stderr(Stdio::null()).quiet().status().is_ok_and(|s| s.success()) {
        return Ok(PathBuf::from("yt-dlp"));
    }
    let exe = base.join(format!("yt-dlp{EXE}"));
    if !exe.exists() {
        log(hub, &format!("downloading yt-dlp {YTDLP_VERSION} (once, for YouTube cameras)..."));
        let url = format!("https://github.com/yt-dlp/yt-dlp/releases/download/{YTDLP_VERSION}/{YTDLP_ASSET}");
        let response = agent(180, 5).get(&url).call().map_err(|e| format!("yt-dlp download failed: {}", describe(e)))?;
        let mut bytes = Vec::new();
        response.into_reader().take(100 << 20).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        let actual = hex(&Sha256::digest(&bytes));
        if actual != YTDLP_SHA256 {
            return Err(format!("checksum mismatch for {YTDLP_ASSET} (got {actual}): not installed"));
        }
        fs::write(&exe, bytes).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&exe, fs::Permissions::from_mode(0o755));
        }
        log(hub, "yt-dlp installed (checksum verified)");
    }
    Ok(exe)
}

/// The HLS address of a YouTube live stream (H.264, at most 720p: what the scanner and browsers play). YouTube may
/// offer live video only as a video-only track (audio apart, nothing combined): bv* takes it; audio is not needed.
fn youtube_stream(base: &Path, link: &str, hub: &Shared) -> Res<String> {
    let exe = ytdlp(base, hub)?;
    let out = Command::new(&exe)
        .args(["-g", "--no-warnings", "--no-playlist", "-f",
            "bv*[height<=720][vcodec^=avc1][protocol^=m3u8]/b[height<=720][protocol^=m3u8]/bv*[protocol^=m3u8]/b[protocol^=m3u8]", link.trim()])
        .stdin(Stdio::null())
        .quiet()
        .output()
        .map_err(|e| format!("cannot run {}: {e}", exe.display()))?;
    let text = String::from_utf8_lossy(&out.stdout);
    match text.lines().map(str::trim).find(|l| l.starts_with("https://")) {
        Some(url) => Ok(url.to_string()),
        None => {
            let err = String::from_utf8_lossy(&out.stderr);
            let last = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no stream address").trim().to_string();
            Err(if last.to_lowercase().contains("not currently live") || last.contains("will begin") { "the stream is not live now".into() } else { last })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn youtube_links_and_ids() {
        assert!(is_youtube("https://www.youtube.com/watch?v=abc"));
        assert!(is_youtube("https://youtu.be/abc"));
        assert!(!is_youtube("rtsp://cam/stream"));
        let id = new_id("JARED's Laptop (2)");
        assert!(id.starts_with("jared-s-laptop-2-") && id.len() == "jared-s-laptop-2-".len() + 6, "{id}");
        assert!(new_id("!").starts_with("gateway-"));
    }

    #[test]
    fn fingerprint_ignores_key_order() {
        assert_eq!(fingerprint(&json!({"a": 1, "b": 2})), fingerprint(&json!({"b": 2, "a": 1})));
        assert_eq!(fingerprint(&json!({"a": 1})).len(), 16);
    }
}

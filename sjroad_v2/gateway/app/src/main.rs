//! AcciSense camera gateway, in one program. Double-click accisense-gateway.exe (next to mediamtx.yml in
//! sjroad_v2\gateway). It:
//!   1. asks once for the Supabase URL and service key if sjroad_v2\supabase.env is missing,
//!   2. downloads MediaMTX once (checked against its published SHA-256),
//!   3. installs and signs in to Tailscale if needed, turns on Funnel for the HLS port, and saves the public
//!      https://<pc>.ts.net address in the dashboard by itself (no copy and paste),
//!   4. starts MediaMTX and keeps it in sync with the RTSP addresses admins enter in the dashboard: every 10 s it
//!      adds, changes or removes MediaMTX paths, writes each camera's stream address and live/offline status,
//!      the camera link health, a check-in, and whether the public address really reaches this PC.
//!
//! Options: --once (one sync pass, then exit), --no-tailscale (keep the address set in the dashboard, for example a
//! Cloudflare Tunnel). Stop with Ctrl+C or by closing the window: MediaMTX stops with it.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, thread};

use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

const MTX_VERSION: &str = "v1.21.4";
const MTX_ZIP_SHA256: &str = "835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8"; // from the GitHub release page
const MTX_YML: &str = include_str!("../../mediamtx.yml");
const API: &str = "http://127.0.0.1:9997";
const HLS_PORT: u16 = 8888;
const INTERVAL: Duration = Duration::from_secs(10);
// RFC 3986 unreserved characters stay; everything else in a user name or password is percent-encoded.
const USERINFO: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

type Res<T> = Result<T, String>;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "-h" || a == "--help") {
        println!("accisense-gateway [--once] [--no-tailscale]\n  --once          one sync pass, then exit\n  --no-tailscale  skip the Tailscale Funnel setup and keep the gateway address set in the dashboard");
        return;
    }
    if let Err(error) = run(args.iter().any(|a| a == "--once"), args.iter().any(|a| a == "--no-tailscale")) {
        eprintln!("\n  ! {error}\n");
        // double-clicked: keep the window open so the message can be read
        print!("Press Enter to close.");
        let _ = io::stdout().flush();
        let _ = io::stdin().lock().read_line(&mut String::new());
        std::process::exit(1);
    }
}

fn run(once: bool, no_tailscale: bool) -> Res<()> {
    let base = base_dir()?;
    println!("AcciSense camera gateway  ({})\n", base.display());

    let db = Supabase::connect(&base)?;
    log(&format!("Supabase: {} (service key works)", db.url));
    ensure_mediamtx(&base)?;
    if no_tailscale {
        log("Tailscale: skipped (--no-tailscale); using the gateway address set in the dashboard");
    } else {
        let public = tailscale_funnel()?;
        let current = db.get("alert_settings", "select=stream_gateway_url&id=eq.1")?;
        let current = current.first().and_then(|s| s["stream_gateway_url"].as_str()).unwrap_or("").trim_end_matches('/').to_string();
        if current != public {
            db.patch("alert_settings", "id=eq.1", json!({ "stream_gateway_url": public }))?;
            log(&format!("dashboard gateway address set to {public}{}", if current.is_empty() { String::new() } else { format!(" (was {current})") }));
        } else {
            log(&format!("dashboard gateway address: {public}"));
        }
    }
    let mut mediamtx = start_mediamtx(&base)?;

    let http = agent(10, 5);
    let checker = agent(8, 0); // the public-address check must see MediaMTX's own answer, not follow redirects
    let mut state = State::load(&base);
    let mut last = None;
    log("syncing every 10 s. Stop with Ctrl+C or by closing this window.");
    loop {
        match sync(&db, &http, &checker, &mut state, &base) {
            Ok(counts) if Some(counts) != last => {
                log(&format!("{} of {} cameras streaming", counts.1, counts.0));
                last = Some(counts);
            }
            Ok(_) => {}
            Err(error) => log(&format!("error: {error}")), // retried on the next pass
        }
        if let Some(child) = mediamtx.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                log(&format!("MediaMTX stopped ({status}); starting it again. Its log: {}", base.join("mediamtx.log").display()));
                mediamtx = start_mediamtx(&base)?;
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

/// The folder holding mediamtx.yml: next to the exe, or sjroad_v2\gateway when run with `cargo run` from app\.
fn base_dir() -> Res<PathBuf> {
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    let mut candidates = vec![exe.parent().unwrap().to_path_buf()];
    candidates.extend(exe.ancestors().filter(|p| p.ends_with("app")).filter_map(|p| p.parent()).map(Path::to_path_buf));
    if let Ok(cwd) = env::current_dir() {
        candidates.extend([cwd.join("gateway"), cwd]);
    }
    candidates.into_iter().find(|dir| dir.join("mediamtx.yml").exists()).map_or_else(
        || Ok(exe.parent().unwrap().to_path_buf()), // first run somewhere new: mediamtx.yml is written next to the exe
        Ok,
    )
}

fn log(text: &str) {
    println!("{}  {text}", chrono::Local::now().format("%H:%M:%S"));
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn epoch() -> f64 {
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

fn ask(prompt: &str) -> String {
    print!("{prompt}");
    let _ = io::stdout().flush();
    let mut line = String::new();
    let _ = io::stdin().lock().read_line(&mut line);
    line.trim().to_string()
}

// ---------------------------------------------------------------- Supabase (service key, REST)

struct Supabase {
    url: String,
    key: String,
    agent: ureq::Agent,
}

impl Supabase {
    /// SUPABASE_URL and SUPABASE_SERVICE_KEY from the environment or sjroad_v2\supabase.env (the file
    /// upload_supabase.py uses). Missing: asked once and saved there.
    fn connect(base: &Path) -> Res<Self> {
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
        if url.is_empty() || key.is_empty() {
            println!("First run: this PC needs the Supabase project's address and service key.");
            println!("Find them in Supabase > Project Settings > API (the secret/service_role key). It stays in supabase.env on this PC.\n");
            url = ask("Supabase URL (https://<project>.supabase.co): ");
            key = rpassword::prompt_password("Service key (hidden while typing): ").map_err(|e| e.to_string())?.trim().to_string();
            if !url.starts_with("https://") || key.is_empty() {
                return Err("The URL must start with https:// and the key cannot be empty. Run the gateway again.".into());
            }
        }
        let db = Supabase { url: url.trim_end_matches('/').to_string(), key, agent: agent(15, 5) };
        db.get("alert_settings", "select=id&id=eq.1").map_err(|e| {
            if e.starts_with("HTTP 401") || e.starts_with("HTTP 403") {
                format!("Supabase refused the service key ({e}). Check SUPABASE_SERVICE_KEY in {}.", env_file.display())
            } else {
                format!("Cannot reach Supabase at {} ({e}). Check the internet connection and SUPABASE_URL.", db.url)
            }
        })?;
        if !env_file.exists() {
            let target = base.parent().filter(|p| p.join("detect_accidents.py").exists()).map(|p| p.join("supabase.env")).unwrap_or(env_file);
            fs::write(&target, format!("SUPABASE_URL={}\nSUPABASE_SERVICE_KEY={}\n", db.url, db.key)).map_err(|e| e.to_string())?;
            log(&format!("saved the Supabase settings to {}", target.display()));
        }
        Ok(db)
    }

    fn request(&self, method: &str, table: &str, query: &str) -> ureq::Request {
        let mut request = self.agent.request(method, &format!("{}/rest/v1/{table}?{query}", self.url)).set("apikey", &self.key);
        if self.key.starts_with("eyJ") {
            // legacy JWT keys also go in Authorization; sb_secret_ keys must not
            request = request.set("Authorization", &format!("Bearer {}", self.key));
        }
        request
    }

    fn get(&self, table: &str, query: &str) -> Res<Vec<Value>> {
        let response = self.request("GET", table, query).call().map_err(describe)?;
        response.into_json().map_err(|e| e.to_string())
    }

    fn patch(&self, table: &str, query: &str, body: Value) -> Res<()> {
        self.request("PATCH", table, query).set("Prefer", "return=minimal").send_json(body).map_err(|e| format!("{table}: {}", describe(e)))?;
        Ok(())
    }
}

// ---------------------------------------------------------------- MediaMTX

fn ensure_mediamtx(base: &Path) -> Res<()> {
    if !base.join("mediamtx.yml").exists() {
        fs::write(base.join("mediamtx.yml"), MTX_YML).map_err(|e| e.to_string())?;
    }
    let exe = base.join("mediamtx.exe");
    if exe.exists() {
        return Ok(());
    }
    let name = format!("mediamtx_{MTX_VERSION}_windows_amd64.zip");
    log(&format!("downloading MediaMTX {MTX_VERSION} (once)..."));
    let url = format!("https://github.com/bluenviron/mediamtx/releases/download/{MTX_VERSION}/{name}");
    let response = agent(120, 5).get(&url).call().map_err(|e| format!("MediaMTX download failed: {}", describe(e)))?;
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
    log("MediaMTX installed (checksum verified)");
    Ok(())
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok()
}

/// Starts MediaMTX in this console (so Ctrl+C and closing the window stop it too), its output in mediamtx.log.
/// One already answering on the API port (left from an earlier run) is used as it is.
fn start_mediamtx(base: &Path) -> Res<Option<Child>> {
    if port_open(9997) {
        log("MediaMTX is already running; using it");
        return Ok(None);
    }
    let log_file = fs::File::create(base.join("mediamtx.log")).map_err(|e| e.to_string())?;
    let mut child = Command::new(base.join("mediamtx.exe"))
        .arg(base.join("mediamtx.yml"))
        .current_dir(base)
        .stdin(Stdio::null())
        .stdout(log_file.try_clone().map_err(|e| e.to_string())?)
        .stderr(log_file)
        .spawn()
        .map_err(|e| format!("Cannot start MediaMTX: {e}"))?;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(15) {
        if port_open(9997) && port_open(HLS_PORT) {
            log(&format!("MediaMTX started (HLS on 127.0.0.1:{HLS_PORT}, API on 127.0.0.1:9997)"));
            return Ok(Some(child));
        }
        if let Ok(Some(status)) = child.try_wait() {
            let tail: String = fs::read_to_string(base.join("mediamtx.log")).unwrap_or_default().lines().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n    ");
            return Err(format!("MediaMTX exited ({status}). Last lines of mediamtx.log:\n    {tail}"));
        }
        thread::sleep(Duration::from_millis(250));
    }
    let _ = child.kill();
    Err("MediaMTX did not open its ports within 15 s. Is another program using port 8888 or 9997?".into())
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

// ---------------------------------------------------------------- Tailscale Funnel

fn tailscale_exe() -> Option<PathBuf> {
    let installed = PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe");
    if installed.exists() {
        return Some(installed);
    }
    Command::new("tailscale").arg("version").stdout(Stdio::null()).stderr(Stdio::null()).status().ok().filter(|s| s.success()).map(|_| PathBuf::from("tailscale"))
}

fn tailscale_json(ts: &Path, args: &[&str]) -> Res<Value> {
    let out = Command::new(ts).args(args).output().map_err(|e| format!("tailscale {}: {e}", args.join(" ")))?;
    serde_json::from_slice(&out.stdout).map_err(|_| format!("tailscale {} gave no JSON: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()))
}

/// Installs (winget) and signs in to Tailscale if needed, publishes the HLS port with Funnel, and returns the
/// public https address.
fn tailscale_funnel() -> Res<String> {
    let ts = match tailscale_exe() {
        Some(ts) => ts,
        None => {
            let answer = ask("Tailscale is not installed. It publishes the camera video over HTTPS. Install it now with winget? [Y/n] ");
            if answer.to_lowercase().starts_with('n') {
                return Err("Tailscale is needed (or run with --no-tailscale and set the address in the dashboard yourself).".into());
            }
            let ok = Command::new("winget")
                .args(["install", "--id", "Tailscale.Tailscale", "-e", "--accept-source-agreements", "--accept-package-agreements"])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            tailscale_exe().filter(|_| ok).ok_or("Tailscale did not install. Install it from https://tailscale.com/download and run the gateway again.")?
        }
    };
    let mut status = Value::Null;
    for attempt in 0..30 {
        status = tailscale_json(&ts, &["status", "--json"]).unwrap_or(Value::Null);
        match status["BackendState"].as_str() {
            Some("Running") => break,
            Some("NeedsLogin") | Some("Stopped") if attempt == 0 => {
                log("Tailscale: sign in in the browser window that opens (any account works)");
                let _ = Command::new(&ts).arg("up").status();
            }
            _ => thread::sleep(Duration::from_secs(1)), // the service is still starting (just installed)
        }
    }
    let host = status["Self"]["DNSName"].as_str().unwrap_or("").trim_end_matches('.').to_string();
    if status["BackendState"].as_str() != Some("Running") || host.is_empty() {
        return Err("Tailscale is not signed in. Open Tailscale from the tray, sign in, and run the gateway again.".into());
    }
    let key = format!("{host}:443");
    let funnel = tailscale_json(&ts, &["funnel", "status", "--json"]).unwrap_or(Value::Null);
    let proxied = funnel["Web"][&key]["Handlers"]["/"]["Proxy"].as_str() == Some(&format!("http://127.0.0.1:{HLS_PORT}"));
    if !(proxied && funnel["AllowFunnel"][&key].as_bool() == Some(true)) {
        log("Tailscale: turning on Funnel for the video port. If it shows a login.tailscale.com link, open it and allow Funnel.");
        let ok = Command::new(&ts).args(["funnel", "--bg", &HLS_PORT.to_string()]).status().map(|s| s.success()).unwrap_or(false);
        if !ok {
            return Err(format!("tailscale funnel --bg {HLS_PORT} failed. Allow Funnel for this PC at https://login.tailscale.com/admin/acls and run the gateway again."));
        }
    }
    let public = format!("https://{host}");
    log(&format!("Tailscale Funnel: {public} -> 127.0.0.1:{HLS_PORT}"));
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

/// gateway_state.json (same file and keys as stream_gateway.py): stream names, what was sent to MediaMTX, the
/// last link counters and when things were last written.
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

fn path_part(text: &str) -> String {
    utf8_percent_encode(text, USERINFO).to_string()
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

/// One pass. Returns (cameras with an RTSP address, of which streaming).
fn sync(db: &Supabase, http: &ureq::Agent, checker: &ureq::Agent, st: &mut State, base: &Path) -> Res<(usize, usize)> {
    let settings = db.get("alert_settings", "select=stream_gateway_url&id=eq.1")?;
    let gateway = settings.first().and_then(|s| s["stream_gateway_url"].as_str()).unwrap_or("").trim_end_matches('/').to_string();
    let cameras: BTreeMap<String, Value> = db
        .get("cameras", "select=id,stream_url,status&removed_at=is.null")?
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
            log(&format!("added {name}"));
        } else if st.applied.get(&name) != Some(&sent) {
            mtx(http, "PATCH", &format!("/v3/config/paths/patch/{}", path_part(&name)), Some(conf))?;
            log(&format!("updated {name}"));
        }
        st.applied.insert(name, sent);
    }
    let gone: Vec<String> = st.streams.keys().filter(|c| !sources.contains_key(*c)).cloned().collect();
    for cam in gone {
        let name = st.streams.remove(&cam).unwrap_or_default();
        st.applied.remove(&name);
        if configured.contains(&name) {
            mtx(http, "DELETE", &format!("/v3/config/paths/delete/{}", path_part(&name)), None)?;
            log(&format!("removed {name}"));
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
            let status = if up.get(name).copied().unwrap_or(false) { "live" } else { "offline" };
            let current = camera["status"].as_str();
            if matches!(current, None | Some("live") | Some("offline")) && current != Some(status) {
                change.insert("status".into(), json!(status));
            }
        } else if !gateway.is_empty() && camera["stream_url"].as_str().unwrap_or("").starts_with(&format!("{gateway}/")) {
            change.insert("stream_url".into(), Value::Null); // its RTSP address was removed: stop pointing at the gateway
            change.insert("link_stats".into(), Value::Null);
        }
        if !change.is_empty() {
            let change = Value::Object(change);
            db.patch("cameras", &format!("id=eq.{}", path_part(cam)), change.clone())?;
            log(&format!("{cam}: {change}"));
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
            log(&format!("public address {gateway}: {verdict}"));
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
    if gateway.is_empty() && !sources.is_empty() {
        log("no gateway address yet: set it in the dashboard, Settings > Integrations > Camera gateway");
    }
    let streaming = sources.keys().filter(|cam| up.get(&st.streams[*cam]).copied().unwrap_or(false)).count();
    Ok((sources.len(), streaming))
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

//! AcciSense Camera Relay for Windows: the same job as the Mac app (gateway\mac-app), for a teammate on a PC.
//!
//! For a camera that only this PC can reach: MediaMTX pulls the camera's RTSP stream and offers it again on this PC's
//! Tailscale address only (not on the local network, not on the internet). The AcciSense laptop, in the same tailnet,
//! pulls it from there for the dashboard and the accident scanner.
//!
//! The window walks through Tailscale (install, sign in) and the camera's RTSP address, downloads MediaMTX once
//! (checked against its published SHA-256), keeps the PC awake while relaying and shows the address to send.
//! Settings live in %LOCALAPPDATA%\AcciSense Relay. Closing the window stops the relay (job object).
#![windows_subsystem = "windows"]

mod rtsp;
mod theme;

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use std::{env, fs};

use eframe::egui::{self, Color32, CornerRadius, Margin, RichText, Stroke, Vec2};
use sha2::{Digest, Sha256};

use theme::{card, pal, primary, primary_enabled, secondary};

const MTX_VERSION: &str = "v1.21.4";
const MTX_ZIP_SHA256: &str = "835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8"; // from the GitHub release checksums
const PORT: u16 = 8554;
const TAILSCALE: &str = r"C:\Program Files\Tailscale\tailscale.exe";
const NO_WINDOW: u32 = 0x0800_0000; // CREATE_NO_WINDOW

#[derive(Clone, Debug, PartialEq)]
enum Status {
    Idle,
    Preparing(String),
    Starting,
    Connected,
    Waiting(String),
    Stopped(String),
}

struct Relay {
    ts_installed: bool,
    ts_state: String,
    ts_name: String,
    ts_ip: String,
    sign_in_url: Option<String>,
    signing_in: bool,
    installing: bool,
    status: Status,
    child: Option<Child>,
    log: VecDeque<String>,
    locating: bool,
    found: Option<Result<(f64, f64, f64), String>>, // a finished location look-up, for the window to pick up
}

type Shared = Arc<Mutex<Relay>>;

fn say(s: &Shared, text: &str) {
    let line = format!("{}  {}", chrono::Local::now().format("%H:%M:%S"), hide_password(text));
    let mut r = s.lock().unwrap();
    r.log.push_back(line);
    while r.log.len() > 300 {
        r.log.pop_front();
    }
}

/// "rtsp://admin:secret@cam" -> "rtsp://***@cam": never show the camera password.
fn hide_password(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = [rest.find("rtsp://"), rest.find("rtsps://")].into_iter().flatten().min() {
        let scheme = if rest[i..].starts_with("rtsps://") { 8 } else { 7 };
        out.push_str(&rest[..i + scheme]);
        rest = &rest[i + scheme..];
        let end = rest.find([' ', '/']).unwrap_or(rest.len());
        if let Some(at) = rest[..end].rfind('@') {
            out.push_str("***");
            rest = &rest[at..];
        }
    }
    out.push_str(rest);
    out
}

fn open_url(url: &str) {
    let _ = Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).creation_flags(NO_WINDOW).spawn();
}

fn data_dir() -> PathBuf {
    let dir = PathBuf::from(env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into())).join("AcciSense Relay");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn tailscale_json(args: &[&str]) -> Option<serde_json::Value> {
    let out = Command::new(TAILSCALE).args(args).creation_flags(NO_WINDOW).output().ok()?;
    serde_json::from_slice(&out.stdout).ok()
}

/// Every 3 s: is Tailscale installed, signed in, and what is this PC's Tailscale address.
fn poll_tailscale(s: Shared) {
    loop {
        let installed = Path::new(TAILSCALE).exists();
        let (mut state, mut name, mut ip) = (if installed { "not running".to_string() } else { "not installed".to_string() }, String::new(), String::new());
        if let Some(status) = installed.then(|| tailscale_json(&["status", "--json"])).flatten() {
            state = status["BackendState"].as_str().unwrap_or("unknown").to_string();
            name = status["Self"]["DNSName"].as_str().unwrap_or("").trim_end_matches('.').to_string();
            if state == "Running" {
                if let Ok(out) = Command::new(TAILSCALE).args(["ip", "-4"]).creation_flags(NO_WINDOW).output() {
                    ip = String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or("").trim().to_string();
                }
            }
        }
        {
            let mut r = s.lock().unwrap();
            r.ts_installed = installed;
            r.ts_state = state;
            r.ts_name = name;
            r.ts_ip = ip;
            if r.ts_state == "Running" {
                r.sign_in_url = None;
            }
        }
        thread::sleep(Duration::from_secs(3));
    }
}

/// `tailscale up`: it prints a login.tailscale.com link and waits until it is used. The link opens in the browser.
fn sign_in(s: Shared) {
    s.lock().unwrap().signing_in = true;
    let child = Command::new(TAILSCALE).arg("up").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).creation_flags(NO_WINDOW).spawn();
    if let Ok(mut child) = child {
        let streams: Vec<Box<dyn Read + Send>> = [child.stdout.take().map(|o| Box::new(o) as Box<dyn Read + Send>), child.stderr.take().map(|e| Box::new(e) as Box<dyn Read + Send>)].into_iter().flatten().collect();
        let readers: Vec<_> = streams.into_iter().map(|stream| {
            let s = s.clone();
            thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    if let Some(url) = line.split_whitespace().find(|w| w.starts_with("https://login.tailscale.com/")) {
                        s.lock().unwrap().sign_in_url = Some(url.to_string());
                        open_url(url);
                    } else if !line.trim().is_empty() {
                        say(&s, &format!("tailscale: {}", line.trim()));
                    }
                }
            })
        }).collect();
        let _ = child.wait();
        for r in readers {
            let _ = r.join();
        }
    }
    s.lock().unwrap().signing_in = false;
}

fn install_tailscale(s: Shared) {
    s.lock().unwrap().installing = true;
    say(&s, "installing Tailscale with winget (click Yes if Windows asks)...");
    let ok = Command::new("winget")
        .args(["install", "--id", "Tailscale.Tailscale", "-e", "--silent", "--accept-source-agreements", "--accept-package-agreements"])
        .creation_flags(NO_WINDOW)
        .status()
        .map(|st| st.success())
        .unwrap_or(false);
    say(&s, if ok { "Tailscale installed" } else { "the Tailscale install did not finish: use Download page instead" });
    s.lock().unwrap().installing = false;
}

/// MediaMTX for Windows, downloaded once next to the settings and checked against its published checksum.
fn ensure_mediamtx(dir: &Path) -> Result<PathBuf, String> {
    let exe = dir.join("mediamtx.exe");
    if exe.exists() {
        return Ok(exe);
    }
    let name = format!("mediamtx_{MTX_VERSION}_windows_amd64.zip");
    let url = format!("https://github.com/bluenviron/mediamtx/releases/download/{MTX_VERSION}/{name}");
    let tls = native_tls::TlsConnector::new().map_err(|e| e.to_string())?;
    let agent = ureq::AgentBuilder::new().tls_connector(Arc::new(tls)).timeout(Duration::from_secs(180)).build();
    let response = agent.get(&url).call().map_err(|e| format!("MediaMTX download failed: {e}"))?;
    let mut zip = Vec::new();
    response.into_reader().take(200 << 20).read_to_end(&mut zip).map_err(|e| e.to_string())?;
    let actual: String = Sha256::digest(&zip).iter().map(|b| format!("{b:02x}")).collect();
    if actual != MTX_ZIP_SHA256 {
        return Err(format!("The MediaMTX download did not match its checksum (got {actual}), so it was not installed."));
    }
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip)).map_err(|e| e.to_string())?;
    let mut file = archive.by_name("mediamtx.exe").map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    fs::write(&exe, bytes).map_err(|e| e.to_string())?;
    Ok(exe)
}

fn yaml_quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn config(listen: &str, stream: &str, source: &str) -> String {
    format!(
        "# written by AcciSense Relay on every start\nlogLevel: info\napi: false\nmetrics: false\npprof: false\nplayback: false\nhls: false\nwebrtc: false\nrtmp: false\nsrt: false\nmoq: false\n\
         rtsp: true\nrtspAddress: {listen}:{PORT}\nrtspTransports: [tcp]\nauthMethod: internal\nauthInternalUsers:\n  - user: any\n    pass:\n    ips: []\n    permissions:\n      - action: read\n\
         paths:\n  {stream}:\n    source: {}\n    sourceOnDemand: false\n    rtspTransport: tcp\n",
        yaml_quoted(source)
    )
}

fn start(s: Shared, dir: PathBuf, camera: String, stream: String) {
    s.lock().unwrap().status = Status::Preparing("Getting MediaMTX ready (downloaded once, about 20 MB)...".into());
    let fail = |s: &Shared, why: String| {
        say(s, &why);
        s.lock().unwrap().status = Status::Stopped(why);
    };
    let exe = match ensure_mediamtx(&dir) {
        Ok(exe) => exe,
        Err(e) => return fail(&s, e),
    };
    let ip = s.lock().unwrap().ts_ip.clone();
    let _ = fs::write(dir.join("camera.txt"), camera.trim());
    let yml = dir.join("mediamtx.yml");
    if let Err(e) = fs::write(&yml, config(&ip, &stream, &rtsp::normalize_rtsp(&camera))) {
        return fail(&s, format!("Cannot write the settings: {e}"));
    }
    let child = Command::new(&exe).arg(&yml).current_dir(&dir).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).creation_flags(NO_WINDOW).spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return fail(&s, format!("Cannot start MediaMTX: {e}")),
    };
    let out = child.stdout.take();
    {
        let mut r = s.lock().unwrap();
        r.child = Some(child);
        r.status = Status::Starting;
    }
    say(&s, &format!("relay started: rtsp://{ip}:{PORT}/{stream}"));
    // keep the PC awake (not the screen) while this thread reads MediaMTX: it ends with the relay
    unsafe {
        use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
        SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
    }
    if let Some(out) = out {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            say(&s, &line);
            let mut r = s.lock().unwrap();
            let mine = line.contains(&format!("[path {stream}]"));
            if mine && line.contains("available and online") {
                r.status = Status::Connected;
            } else if mine && line.contains("ERR") {
                let reason = line.rsplit("[RTSP source] ").next().unwrap_or(&line);
                r.status = Status::Waiting(hide_password(reason));
            } else if line.contains("address already in use") || line.contains("Only one usage of each socket address") {
                r.status = Status::Stopped(format!("Port {PORT} is already used on this PC. Is the relay open twice?"));
            }
        }
    }
    let mut r = s.lock().unwrap();
    if let Some(mut child) = r.child.take() {
        let _ = child.wait();
    }
    if !matches!(r.status, Status::Stopped(_)) {
        r.status = Status::Idle;
    }
    drop(r);
    say(&s, "relay stopped");
}

/// Everything this process starts (MediaMTX) ends with it, however it ends.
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
    }
}

// ---------------------------------------------------------------- window

struct App {
    s: Shared,
    dir: PathBuf,
    camera: String,
    stream: String,
    logo: Option<egui::TextureHandle>,
    theme_file: PathBuf,
    copied_at: Option<Instant>,
    show_log: bool,
    loc: String, // "lat, lng" of the camera: found from this PC or typed
    loc_note: String,
}

/// "13.7565, 121.0583" -> (13.7565, 121.0583): the camera's location as typed or found.
fn parse_loc(text: &str) -> Option<(f64, f64)> {
    let (lat, lng) = text.split_once(',')?;
    let (lat, lng) = (lat.trim().parse::<f64>().ok()?, lng.trim().parse::<f64>().ok()?);
    ((-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lng)).then_some((lat, lng))
}

/// The address to send: the relay's RTSP address, plus where the camera is (the dashboard places the camera there).
fn share_address(ip: &str, stream: &str, loc: &str) -> String {
    match parse_loc(loc) {
        Some((lat, lng)) => format!("rtsp://{ip}:{PORT}/{stream}?loc={lat:.5},{lng:.5}"),
        None => format!("rtsp://{ip}:{PORT}/{stream}"),
    }
}

/// This PC's position from Windows location services (Wi-Fi, or GPS if there is one), through .NET's
/// GeoCoordinateWatcher in Windows PowerShell: no extra library. About 20-200 m indoors.
fn find_location(s: Shared) {
    const SCRIPT: &str = "Add-Type -AssemblyName System.Device; \
        $w = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::High); $w.Start(); $t = 0; \
        while (($w.Status -ne 'Ready' -or $w.Position.Location.IsUnknown) -and $w.Permission -ne 'Denied' -and $t -lt 200) { Start-Sleep -Milliseconds 100; $t++ }; \
        $l = $w.Position.Location; $c = [Globalization.CultureInfo]::InvariantCulture; \
        if ($w.Permission -eq 'Denied') { 'denied' } elseif ($l.IsUnknown) { 'unknown' } \
        else { 'ok ' + $l.Latitude.ToString($c) + ' ' + $l.Longitude.ToString($c) + ' ' + $l.HorizontalAccuracy.ToString($c) }";
    let out = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT]).creation_flags(NO_WINDOW).output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
    let parts: Vec<&str> = text.split_whitespace().collect();
    let result = match parts.as_slice() {
        ["ok", lat, lng, acc] => match (lat.parse(), lng.parse(), acc.parse()) {
            (Ok(lat), Ok(lng), Ok(acc)) => Ok((lat, lng, acc)),
            _ => Err(format!("Unexpected answer from Windows: {text}")),
        },
        ["denied"] => Err("Location is off for apps. Turn it on in Windows Settings > Privacy & security > Location, or type the location.".into()),
        _ => Err("Windows could not tell this PC's location. Type it instead (in Google Maps, right-click the spot and click the numbers to copy them).".into()),
    };
    let mut r = s.lock().unwrap();
    r.locating = false;
    r.found = Some(result);
}

fn camera_problem(camera: &str) -> Option<&'static str> {
    let c = camera.trim().to_ascii_lowercase();
    if c.is_empty() || c == "rtsp://" {
        Some("Enter the camera's RTSP address.")
    } else if !(c.starts_with("rtsp://") || c.starts_with("rtsps://")) || c.len() < 9 {
        Some("It must start with rtsp://")
    } else {
        None
    }
}

fn step_mark(ui: &mut egui::Ui, done: bool, number: usize) {
    let p = pal(ui.ctx());
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(26.0), egui::Sense::hover());
    let painter = ui.painter();
    let c = rect.center();
    if done {
        painter.circle_filled(c, 12.0, p.good);
        let s = Stroke::new(2.2_f32, Color32::WHITE);
        painter.line_segment([c + Vec2::new(-5.0, 0.0), c + Vec2::new(-1.5, 3.5)], s);
        painter.line_segment([c + Vec2::new(-1.5, 3.5), c + Vec2::new(5.5, -4.0)], s);
    } else {
        painter.circle_filled(c, 12.0, p.field);
        painter.circle_stroke(c, 12.0, Stroke::new(1.0_f32, p.line));
        painter.text(c, egui::Align2::CENTER_CENTER, number.to_string(), egui::FontId::proportional(12.0), p.muted);
    }
}

fn step(ui: &mut egui::Ui, number: usize, title: &str, done: bool, detail: &str, extra: impl FnOnce(&mut egui::Ui)) {
    let p = pal(ui.ctx());
    ui.horizontal_top(|ui| {
        step_mark(ui, done, number);
        ui.vertical(|ui| {
            ui.label(RichText::new(title).strong());
            ui.label(RichText::new(detail).size(12.5).color(p.muted));
            extra(ui);
        });
    });
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        ctx.request_repaint_after(Duration::from_millis(500));
        let p = pal(ctx);
        let (installed, state, name, ip, sign_url, signing, installing, status, log) = {
            let r = self.s.lock().unwrap();
            (r.ts_installed, r.ts_state.clone(), r.ts_name.clone(), r.ts_ip.clone(), r.sign_in_url.clone(), r.signing_in, r.installing, r.status.clone(), r.log.iter().cloned().collect::<Vec<_>>())
        };
        let signed_in = state == "Running" && !ip.is_empty();
        let running = matches!(status, Status::Preparing(_) | Status::Starting | Status::Connected | Status::Waiting(_));
        let (locating, found) = {
            let mut r = self.s.lock().unwrap();
            (r.locating, r.found.take())
        };
        match found {
            Some(Ok((lat, lng, acc))) => {
                self.loc = format!("{lat:.5}, {lng:.5}");
                self.loc_note = format!("Found from this PC's location, within about {} m. Change it if the camera is elsewhere.", acc.round());
                let _ = fs::write(self.dir.join("location.txt"), &self.loc);
            }
            Some(Err(why)) => self.loc_note = why,
            None => {}
        }
        let address = share_address(&ip, &self.stream, &self.loc);

        egui::CentralPanel::default().frame(egui::Frame::new().fill(p.page).inner_margin(Margin::same(20))).show(ctx, |ui| {
            egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                theme::header(ui, self.logo.as_ref(), "AcciSense Camera Relay", |ui| theme::switch(ui, &self.theme_file));
                ui.add_space(10.0);

                let (title, detail, c) = match &status {
                    Status::Connected => ("Relaying the camera".to_string(), "Keep this window open and the PC on.".to_string(), p.good),
                    Status::Preparing(what) => ("Getting ready...".into(), what.clone(), p.busy),
                    Status::Starting => ("Connecting to the camera...".into(), "This takes a few seconds.".into(), p.busy),
                    Status::Waiting(why) => ("Cannot reach the camera yet".into(), format!("{why}. It keeps trying."), p.bad),
                    Status::Stopped(why) => ("Stopped".into(), why.clone(), p.bad),
                    Status::Idle if !installed => ("Set up in 3 steps".into(), "Start with Tailscale below.".into(), p.muted),
                    Status::Idle if !signed_in => ("Sign in to Tailscale".into(), "Step 2 below.".into(), p.warn),
                    Status::Idle => ("Ready".into(), "Enter the camera's address and press Start relay.".into(), p.muted),
                };
                theme::banner(ui, &title, &detail, c, |_| {});
                ui.add_space(10.0);

                card(ui, |ui| {
                    step(ui, 1, "Install Tailscale", installed,
                        if installed { "Installed." } else { "Tailscale connects this PC to the AcciSense laptop privately." },
                        |ui| {
                            if !installed {
                                ui.horizontal(|ui| {
                                    if primary_enabled(ui, !installing, if installing { "Installing..." } else { "Install Tailscale" }).clicked() {
                                        let s = self.s.clone();
                                        thread::spawn(move || install_tailscale(s));
                                    }
                                    if secondary(ui, "Download page").clicked() {
                                        open_url("https://tailscale.com/download/windows");
                                    }
                                });
                            }
                        });
                    ui.separator();
                    let detail = if signed_in {
                        format!("Signed in as {name} ({ip}).")
                    } else {
                        format!("Accept the Tailscale invite email from the AcciSense team first, then sign in with that email. Tailscale now says: {state}.")
                    };
                    step(ui, 2, "Sign in to Tailscale", signed_in, &detail, |ui| {
                        if installed && !signed_in {
                            ui.horizontal(|ui| {
                                if let Some(url) = &sign_url {
                                    if primary(ui, "Open sign-in page").clicked() {
                                        open_url(url);
                                    }
                                } else if primary_enabled(ui, !signing, if signing { "Starting sign-in..." } else { "Sign in" }).clicked() {
                                    let s = self.s.clone();
                                    thread::spawn(move || sign_in(s));
                                }
                            });
                        }
                    });
                    ui.separator();
                    step(ui, 3, "Camera's RTSP address", status == Status::Connected,
                        "From the camera's app or manual, for example rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101. The password may be typed as it is; it stays on this PC.",
                        |ui| {
                            ui.add_enabled(!running, egui::TextEdit::singleline(&mut self.camera).hint_text("rtsp://user:password@192.168.1.64:554/stream").font(egui::TextStyle::Monospace).desired_width(f32::INFINITY));
                            let problem = camera_problem(&self.camera);
                            if let (Some(problem), false) = (problem, self.camera.is_empty() || self.camera == "rtsp://") {
                                ui.label(RichText::new(problem).size(12.0).color(p.bad));
                            }
                            ui.horizontal(|ui| {
                                if running {
                                    if secondary(ui, "Stop relay").clicked() {
                                        if let Some(child) = self.s.lock().unwrap().child.as_mut() {
                                            let _ = child.kill();
                                        }
                                    }
                                } else if primary_enabled(ui, signed_in && problem.is_none(), "Start relay").clicked() {
                                    let (s, dir, camera, stream) = (self.s.clone(), self.dir.clone(), self.camera.clone(), self.stream.clone());
                                    thread::spawn(move || start(s, dir, camera, stream));
                                }
                                if !signed_in {
                                    ui.label(RichText::new("Finish step 2 first.").size(12.0).color(p.muted));
                                }
                            });
                        });
                });

                if running {
                    ui.add_space(10.0);
                    card(ui, |ui| {
                        ui.label(RichText::new("Send this address to the AcciSense team").strong());
                        egui::Frame::new().fill(p.field).corner_radius(CornerRadius::same(10)).inner_margin(Margin::same(10)).show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            ui.horizontal(|ui| {
                                ui.add(egui::Label::new(RichText::new(&address).monospace().size(13.5)).selectable(true));
                                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                    let copied = self.copied_at.is_some_and(|t| t.elapsed() < Duration::from_secs(2));
                                    if primary(ui, if copied { "Copied" } else { "Copy" }).clicked() {
                                        ui.ctx().copy_text(address.clone());
                                        self.copied_at = Some(Instant::now());
                                    }
                                });
                            });
                        });
                        ui.label(RichText::new("It works only inside the AcciSense tailnet. If Windows Firewall asks about \"mediamtx\", allow it (private networks).").size(12.0).color(p.muted));
                        ui.add_space(6.0);
                        ui.label(RichText::new("Camera location").strong());
                        ui.label(RichText::new("Sent inside the address, so the dashboard puts the camera on the map. Latitude, longitude.").size(12.0).color(p.muted));
                        ui.horizontal(|ui| {
                            let edit = ui.add(egui::TextEdit::singleline(&mut self.loc).hint_text("13.75650, 121.05830").font(egui::TextStyle::Monospace).desired_width(220.0));
                            if edit.changed() {
                                let _ = fs::write(self.dir.join("location.txt"), self.loc.trim());
                                self.loc_note = if self.loc.trim().is_empty() || parse_loc(&self.loc).is_some() { String::new() } else { "Type it as latitude, longitude, for example 13.75650, 121.05830".into() };
                            }
                            if primary_enabled(ui, !locating, if locating { "Finding..." } else { "Find my location" }).clicked() {
                                self.s.lock().unwrap().locating = true;
                                let s = self.s.clone();
                                thread::spawn(move || find_location(s));
                            }
                        });
                        if !self.loc_note.is_empty() {
                            ui.label(RichText::new(&self.loc_note).size(12.0).color(p.muted));
                        }
                    });
                }

                ui.add_space(10.0);
                card(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Log").strong().size(15.0));
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if secondary(ui, if self.show_log { "Hide" } else { "Show" }).clicked() {
                                self.show_log = !self.show_log;
                            }
                        });
                    });
                    if self.show_log {
                        let text = log.iter().rev().take(150).cloned().collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                        egui::Frame::new().fill(p.field).corner_radius(CornerRadius::same(10)).inner_margin(Margin::same(10)).show(ui, |ui| {
                            egui::ScrollArea::vertical().id_salt("log").max_height(220.0).stick_to_bottom(true).show(ui, |ui| {
                                ui.add(egui::Label::new(RichText::new(text).monospace().size(11.5).color(p.ink)).wrap());
                            });
                        });
                    }
                });
            });
        });
    }
}

fn main() -> eframe::Result {
    kill_children_on_exit();
    let dir = data_dir();
    let stream = match fs::read_to_string(dir.join("stream.txt")) {
        Ok(saved) if !saved.trim().is_empty() => saved.trim().to_string(),
        _ => {
            // a random part, kept between runs: the address stays the same
            let mut bytes = [0u8; 4];
            let _ = getrandom::getrandom(&mut bytes);
            let name = format!("camera-{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
            let _ = fs::write(dir.join("stream.txt"), &name);
            name
        }
    };
    let camera = fs::read_to_string(dir.join("camera.txt")).unwrap_or_default();
    let s: Shared = Arc::new(Mutex::new(Relay {
        ts_installed: false, ts_state: "checking".into(), ts_name: String::new(), ts_ip: String::new(), sign_in_url: None,
        signing_in: false, installing: false, status: Status::Idle, child: None, log: VecDeque::new(),
        locating: false, found: None,
    }));
    let loc = fs::read_to_string(dir.join("location.txt")).unwrap_or_default().trim().to_string();
    if loc.is_empty() {
        // first run: look it up once; the relay usually sits next to the camera
        s.lock().unwrap().locating = true;
        let s = s.clone();
        thread::spawn(move || find_location(s));
    }
    {
        let s = s.clone();
        thread::spawn(move || poll_tailscale(s));
    }
    let mut viewport = egui::ViewportBuilder::default().with_title("AcciSense Camera Relay").with_inner_size([620.0, 760.0]).with_min_inner_size([520.0, 520.0]);
    if let Some(icon) = theme::window_icon() {
        viewport = viewport.with_icon(icon);
    }
    let options = eframe::NativeOptions { viewport, ..Default::default() };
    eframe::run_native("AcciSense Camera Relay", options, Box::new(move |cc| {
        let theme_file = dir.join("theme.txt");
        theme::install(&cc.egui_ctx, &theme_file);
        let logo = theme::logo_texture(&cc.egui_ctx);
        Ok(Box::new(App { s, dir, camera, stream, logo, theme_file, copied_at: None, show_log: false, loc, loc_note: String::new() }))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn location_goes_into_the_address() {
        assert_eq!(parse_loc(" 13.7565 , 121.0583"), Some((13.7565, 121.0583)));
        assert_eq!(parse_loc("13.7565"), None);
        assert_eq!(parse_loc("95, 121"), None);
        assert_eq!(share_address("100.1.2.3", "camera-ab", "13.756512, 121.0583"), "rtsp://100.1.2.3:8554/camera-ab?loc=13.75651,121.05830");
        assert_eq!(share_address("100.1.2.3", "camera-ab", ""), "rtsp://100.1.2.3:8554/camera-ab");
    }

    #[test]
    fn passwords_never_shown() {
        assert_eq!(hide_password("dial rtsp://admin:secret@10.0.0.2:554/x failed"), "dial rtsp://***@10.0.0.2:554/x failed");
        assert_eq!(hide_password("rtsp://cam/stream"), "rtsp://cam/stream");
        assert_eq!(hide_password("a rtsp://u:p@h b rtsps://x:y@z/c"), "a rtsp://***@h b rtsps://***@z/c");
    }

    /// End to end on this PC: needs Tailscale signed in and a camera at $RELAY_TEST_CAMERA. `cargo test -- --ignored`
    #[test]
    #[ignore]
    fn relays_a_real_camera() {
        let camera = env::var("RELAY_TEST_CAMERA").expect("set RELAY_TEST_CAMERA");
        let s: Shared = Arc::new(Mutex::new(Relay { ts_installed: true, ts_state: String::new(), ts_name: String::new(), ts_ip: String::new(), sign_in_url: None, signing_in: false, installing: false, status: Status::Idle, child: None, log: VecDeque::new(), locating: false, found: None }));
        let ip = String::from_utf8_lossy(&Command::new(TAILSCALE).args(["ip", "-4"]).output().unwrap().stdout).lines().next().unwrap().trim().to_string();
        s.lock().unwrap().ts_ip = ip.clone();
        let dir = env::temp_dir().join("accisense-relay-test");
        fs::create_dir_all(&dir).unwrap();
        let (s2, d2) = (s.clone(), dir.clone());
        thread::spawn(move || start(s2, d2, camera, "camera-test".into()));
        let t = Instant::now();
        while s.lock().unwrap().status != Status::Connected && t.elapsed() < Duration::from_secs(60) {
            thread::sleep(Duration::from_millis(200));
        }
        let (status, log) = { let r = s.lock().unwrap(); (r.status.clone(), r.log.clone()) };
        assert_eq!(status, Status::Connected, "log: {log:?}");
        let probe = Command::new("ffprobe").args(["-v", "error", "-rtsp_transport", "tcp", "-show_entries", "stream=codec_name", "-of", "csv=p=0", &format!("rtsp://{ip}:{PORT}/camera-test")]).output().unwrap();
        assert!(String::from_utf8_lossy(&probe.stdout).contains("h264"), "relay not readable: {}", String::from_utf8_lossy(&probe.stderr));
        let _ = s.lock().unwrap().child.as_mut().unwrap().kill();
    }

    #[test]
    fn config_quotes_the_source() {
        let c = config("100.1.2.3", "camera-1", "rtsp://u:p%22@h/x\"y");
        assert!(c.contains("rtspAddress: 100.1.2.3:8554"));
        assert!(c.contains("source: \"rtsp://u:p%22@h/x\\\"y\""));
    }
}

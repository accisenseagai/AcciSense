//! accisense_core, phase 1 of moving sjroad_v2's plumbing to Rust. A SIDE PROJECT: the live system
//! (detect_accidents.py, one process per camera, run by the camera gateway) does not use it yet.
//!
//! StreamManager reads every camera in ONE process. Per camera, a thread runs ffmpeg (RTSP over TCP, or a video file
//! paced to real time), scales the picture, and keeps only the newest frame; it reconnects by itself with a growing
//! wait. next_batch() hands Python a batch of the newest frames from several cameras at once (numpy arrays, BGR,
//! height x width x 3, moved not copied), so one YOLO call serves many cameras. See sched.rs for who goes first.

mod engine;
mod py_engine;
mod sched;

use numpy::{PyArray1, PyArrayMethods};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList, PyTuple};
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct Frame {
    seq: u64,
    at: f64,
    data: Vec<u8>,
}

struct Slot {
    width: usize,
    height: usize,
    latest: Option<Frame>,
    next_seq: u64,
    received: u64,
    served: u64,
    dropped: u64,
    reconnects: u32,
    status: String,
    priority: u8,
    last_served: Option<Instant>,
    /// Some(fps): a file read frame by frame: the reader waits until its frame is taken (nothing dropped) and frame
    /// times are video time (start + frame number / fps), so the engine sees the video's own speeds.
    every: Option<f64>,
    start: f64,
}

struct Shared {
    slots: Mutex<HashMap<String, Slot>>,
    fresh: Condvar,
}

struct Camera {
    stop: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
    thread: Option<JoinHandle<()>>,
}

fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn ffmpeg() -> String {
    std::env::var("ACCISENSE_FFMPEG").unwrap_or_else(|_| "ffmpeg".into())
}

fn set_status(shared: &Shared, name: &str, status: &str) {
    if let Some(s) = shared.slots.lock().unwrap().get_mut(name) {
        s.status = status.to_string();
    }
}

/// ffmpeg arguments: decode `source`, scale to width x height, raw BGR frames on stdout.
fn ffmpeg_args(source: &str, width: usize, height: usize, realtime: bool, loop_file: bool, hwaccel: bool) -> Vec<String> {
    let mut a: Vec<String> = vec!["-v".into(), "error".into(), "-nostdin".into()];
    let lower = source.to_ascii_lowercase();
    if lower.starts_with("rtsp://") || lower.starts_with("rtsps://") {
        a.extend(["-rtsp_transport", "tcp", "-fflags", "nobuffer", "-flags", "low_delay"].map(String::from));
    } else if !lower.contains("://") {
        if realtime {
            a.push("-re".into()); // a file plays at its own speed, like a camera
        }
        if loop_file {
            a.extend(["-stream_loop", "-1"].map(String::from));
        }
    }
    if hwaccel {
        a.extend(["-hwaccel", "cuda"].map(String::from)); // NVDEC; frames come back to memory for the scale
    }
    a.extend(["-i".into(), source.to_string(), "-an".into(), "-vf".into(), format!("scale={width}:{height}")]);
    a.extend(["-pix_fmt", "bgr24", "-f", "rawvideo", "pipe:1"].map(String::from));
    a
}

/// One camera's reader: run ffmpeg, keep the newest frame, start again after a failure (2, 4, 8 ... 30 s).
fn run_camera(shared: Arc<Shared>, name: String, args: Vec<String>, len: usize, stop: Arc<AtomicBool>, child_slot: Arc<Mutex<Option<Child>>>) {
    let mut failures = 0u32;
    while !stop.load(Ordering::Relaxed) {
        set_status(&shared, &name, "connecting");
        let mut cmd = Command::new(ffmpeg());
        cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // no console window
        }
        match cmd.spawn() {
            Ok(mut child) => {
                let mut out = child.stdout.take().expect("piped stdout");
                *child_slot.lock().unwrap() = Some(child);
                let mut buf = vec![0u8; len];
                let mut live = false;
                while !stop.load(Ordering::Relaxed) && out.read_exact(&mut buf).is_ok() {
                    if !live {
                        live = true;
                        failures = 0;
                        set_status(&shared, &name, "live");
                    }
                    let mut slots = shared.slots.lock().unwrap();
                    while slots.get(&name).is_some_and(|s| s.every.is_some() && s.latest.is_some()) && !stop.load(Ordering::Relaxed) {
                        slots = shared.fresh.wait_timeout(slots, Duration::from_millis(50)).unwrap().0;
                    }
                    let Some(s) = slots.get_mut(&name) else { break };
                    if s.latest.is_some() {
                        s.dropped += 1; // the scheduler did not take the previous one in time: only the newest counts
                    }
                    let seq = s.next_seq;
                    s.next_seq += 1;
                    s.received += 1;
                    let at = match s.every {
                        Some(fps) => s.start + seq as f64 / fps,
                        None => now(),
                    };
                    s.latest = Some(Frame { seq, at, data: std::mem::replace(&mut buf, vec![0u8; len]) });
                    drop(slots);
                    shared.fresh.notify_all();
                }
                if let Some(mut c) = child_slot.lock().unwrap().take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
            Err(e) => set_status(&shared, &name, &format!("cannot start ffmpeg: {e}")),
        }
        if stop.load(Ordering::Relaxed) {
            break;
        }
        failures += 1;
        if let Some(s) = shared.slots.lock().unwrap().get_mut(&name) {
            s.reconnects += 1;
        }
        let wait = (1u64 << failures.min(5)).min(30);
        set_status(&shared, &name, &format!("no video: retrying in {wait} s"));
        let until = Instant::now() + Duration::from_secs(wait);
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(100));
        }
    }
}

#[pyclass]
struct StreamManager {
    shared: Arc<Shared>,
    cameras: HashMap<String, Camera>,
}

impl StreamManager {
    fn stop_camera(&mut self, name: &str) {
        if let Some(mut cam) = self.cameras.remove(name) {
            cam.stop.store(true, Ordering::Relaxed);
            if let Some(mut c) = cam.child.lock().unwrap().take() {
                let _ = c.kill(); // unblocks the reader
                let _ = c.wait();
            }
            if let Some(t) = cam.thread.take() {
                let _ = t.join();
            }
        }
        self.shared.slots.lock().unwrap().remove(name);
    }
}

impl Drop for StreamManager {
    fn drop(&mut self) {
        let names: Vec<String> = self.cameras.keys().cloned().collect();
        for n in names {
            self.stop_camera(&n);
        }
    }
}

#[pymethods]
impl StreamManager {
    #[new]
    fn new() -> Self {
        StreamManager { shared: Arc::new(Shared { slots: Mutex::new(HashMap::new()), fresh: Condvar::new() }), cameras: HashMap::new() }
    }

    /// Starts reading a camera (rtsp://...) or a video file. Files play at real time and loop by default, so they
    /// stand in for cameras in tests. realtime=False with the file's fps: every frame, as fast as they are taken.
    #[pyo3(signature = (name, source, width=1280, height=720, realtime=true, loop_file=true, hwaccel=false, fps=0.0))]
    #[allow(clippy::too_many_arguments)]
    fn add(&mut self, name: String, source: String, width: usize, height: usize, realtime: bool, loop_file: bool, hwaccel: bool, fps: f64) -> PyResult<()> {
        let is_file = !source.contains("://");
        if !realtime && is_file && fps <= 0.0 {
            return Err(PyValueError::new_err("a file read frame by frame (realtime=False) needs its fps"));
        }
        if self.cameras.contains_key(&name) {
            return Err(PyValueError::new_err(format!("camera {name} is already added")));
        }
        if width == 0 || height == 0 || width % 2 == 1 || height % 2 == 1 || width > 7680 || height > 4320 {
            return Err(PyValueError::new_err("width and height must be even and at most 7680 x 4320"));
        }
        self.shared.slots.lock().unwrap().insert(name.clone(), Slot {
            width, height, latest: None, next_seq: 0, received: 0, served: 0, dropped: 0, reconnects: 0,
            status: "starting".into(), priority: 0, last_served: None,
            every: if !realtime && is_file { Some(fps) } else { None }, start: now(),
        });
        let stop = Arc::new(AtomicBool::new(false));
        let child = Arc::new(Mutex::new(None));
        let args = ffmpeg_args(&source, width, height, realtime, loop_file, hwaccel);
        let (s, n, st, ch) = (self.shared.clone(), name.clone(), stop.clone(), child.clone());
        let thread = thread::spawn(move || run_camera(s, n, args, width * height * 3, st, ch));
        self.cameras.insert(name, Camera { stop, child, thread: Some(thread) });
        Ok(())
    }

    /// Stops a camera and forgets it.
    fn remove(&mut self, name: &str) {
        self.stop_camera(name);
    }

    /// Stops every camera.
    fn close(&mut self) {
        let names: Vec<String> = self.cameras.keys().cloned().collect();
        for n in names {
            self.stop_camera(&n);
        }
    }

    /// 0 = normal. Higher = served first and at (1 + level) x max_fps, for a camera where something is happening.
    fn set_priority(&self, name: &str, level: u8) -> PyResult<()> {
        match self.shared.slots.lock().unwrap().get_mut(name) {
            Some(s) => {
                s.priority = level.min(9);
                Ok(())
            }
            None => Err(PyValueError::new_err(format!("no camera {name}"))),
        }
    }

    /// The next batch: up to max_batch (camera, frame number, capture time, frame) tuples, each the newest frame of
    /// a different camera. Waits up to timeout_ms for at least one; returns [] if none came. max_fps caps how often
    /// one camera is served (0 = as often as frames arrive). gather_ms: once one frame is ready, wait up to this long
    /// for the other cameras' frames, so one YOLO call serves them all (a model call costs nearly the same for 1
    /// frame as for 3). The GIL is released while waiting.
    #[pyo3(signature = (max_batch=8, timeout_ms=100, max_fps=0.0, gather_ms=0))]
    fn next_batch<'py>(&self, py: Python<'py>, max_batch: usize, timeout_ms: u64, max_fps: f64, gather_ms: u64) -> PyResult<Bound<'py, PyList>> {
        let shared = self.shared.clone();
        let taken: Vec<(String, u64, f64, usize, usize, Vec<u8>)> = py.detach(move || {
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            let mut gather_until: Option<Instant> = None;
            let mut slots = shared.slots.lock().unwrap();
            loop {
                let names: Vec<String> = slots.keys().cloned().collect();
                let cands: Vec<sched::Candidate> = names
                    .iter()
                    .map(|n| {
                        let s = &slots[n];
                        sched::Candidate { fresh: s.latest.is_some(), priority: s.priority, since_served: s.last_served.map(|t| t.elapsed().as_secs_f64()) }
                    })
                    .collect();
                let chosen = sched::pick(&cands, max_batch.max(1), max_fps);
                let full = max_batch.max(1).min(names.len());
                let gather = *gather_until.get_or_insert_with(|| Instant::now() + Duration::from_millis(gather_ms));
                if !chosen.is_empty() && (chosen.len() >= full || Instant::now() >= gather || Instant::now() >= deadline) {
                    let got: Vec<_> = chosen
                        .into_iter()
                        .map(|i| {
                            let s = slots.get_mut(&names[i]).expect("listed camera");
                            let f = s.latest.take().expect("fresh frame"); // a frame-by-frame reader waits for this
                            s.served += 1;
                            s.last_served = Some(Instant::now());
                            (names[i].clone(), f.seq, f.at, s.height, s.width, f.data)
                        })
                        .collect();
                    shared.fresh.notify_all(); // wakes a frame-by-frame reader waiting for its frame to be taken
                    return got;
                }
                if chosen.is_empty() {
                    gather_until = None; // the gathering window starts when the first frame is ready
                }
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Vec::new();
                }
                // a new frame wakes us; the short wait also lets a rate-capped camera become due
                slots = shared.fresh.wait_timeout(slots, left.min(Duration::from_millis(5))).unwrap().0;
            }
        });
        let out = PyList::empty(py);
        for (name, seq, at, h, w, data) in taken {
            let frame = PyArray1::from_vec(py, data).reshape([h, w, 3])?;
            out.append(PyTuple::new(py, [name.into_pyobject(py)?.into_any(), seq.into_pyobject(py)?.into_any(), at.into_pyobject(py)?.into_any(), frame.into_any()])?)?;
        }
        Ok(out)
    }

    /// Per camera: status, frames received / served / dropped (replaced before the scheduler took them), reconnects,
    /// priority and frame size.
    fn stats<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let out = PyDict::new(py);
        for (name, s) in self.shared.slots.lock().unwrap().iter() {
            let d = PyDict::new(py);
            d.set_item("status", &s.status)?;
            d.set_item("received", s.received)?;
            d.set_item("served", s.served)?;
            d.set_item("dropped", s.dropped)?;
            d.set_item("reconnects", s.reconnects)?;
            d.set_item("priority", s.priority)?;
            d.set_item("size", (s.width, s.height))?;
            out.set_item(name, d)?;
        }
        Ok(out)
    }

    fn __len__(&self) -> usize {
        self.cameras.len()
    }
}

#[pymodule]
fn accisense_core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<StreamManager>()?;
    m.add_class::<py_engine::PyEngine>()?;
    m.add_function(wrap_pyfunction!(py_engine::triage, m)?)?;
    Ok(())
}

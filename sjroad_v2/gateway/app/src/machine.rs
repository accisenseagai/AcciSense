//! This PC's load for the dashboard's System status panel: CPU, RAM (Windows API; sysctl, vm_stat and ps on a
//! Mac), GPU and VRAM (nvidia-smi).

use std::process::Command;
#[cfg(windows)]
use std::sync::Mutex;

use serde_json::{json, Value};
#[cfg(windows)]
use windows_sys::Win32::Foundation::FILETIME;
#[cfg(windows)]
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::GetSystemTimes;

use crate::core::{now_iso, Quiet};

#[cfg(windows)]
static CPU_LAST: Mutex<Option<(u64, u64)>> = Mutex::new(None); // (idle, total) at the previous call

#[cfg(windows)]
fn ticks(t: &FILETIME) -> u64 {
    ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64
}

/// Share of CPU time busy since the previous call (None on the first call).
#[cfg(windows)]
fn cpu_percent() -> Option<f64> {
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut idle, mut kernel, mut user) = (zero, zero, zero);
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let (idle, total) = (ticks(&idle), ticks(&kernel) + ticks(&user)); // kernel time includes idle time
    let last = CPU_LAST.lock().unwrap().replace((idle, total));
    let (i0, t0) = last?;
    let dt = total.saturating_sub(t0);
    (dt > 0).then(|| (100.0 * (1.0 - idle.saturating_sub(i0) as f64 / dt as f64)).clamp(0.0, 100.0))
}

#[cfg(windows)]
fn ram_mb() -> Option<(u64, u64)> {
    let mut m: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut m) } == 0 {
        return None;
    }
    Some(((m.ullTotalPhys - m.ullAvailPhys) >> 20, m.ullTotalPhys >> 20))
}

#[cfg(not(windows))]
fn run(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Sum of every process's CPU share, over the number of cores.
#[cfg(not(windows))]
fn cpu_percent() -> Option<f64> {
    let cores: f64 = run("sysctl", &["-n", "hw.ncpu"])?.trim().parse().ok()?;
    let sum: f64 = run("ps", &["-A", "-o", "%cpu="])?.lines().filter_map(|l| l.trim().replace(',', ".").parse::<f64>().ok()).sum();
    Some((sum / cores).clamp(0.0, 100.0))
}

/// Used = total - (free + inactive + speculative pages), as Activity Monitor roughly counts it.
#[cfg(not(windows))]
fn ram_mb() -> Option<(u64, u64)> {
    let total: u64 = run("sysctl", &["-n", "hw.memsize"])?.trim().parse().ok()?;
    let vm = run("vm_stat", &[])?;
    let page: u64 = vm.split("page size of ").nth(1)?.split_whitespace().next()?.parse().ok()?;
    let pages = |key: &str| -> u64 {
        vm.lines().find(|l| l.starts_with(key)).and_then(|l| l.rsplit(':').next()).and_then(|v| v.trim().trim_end_matches('.').parse().ok()).unwrap_or(0)
    };
    let free = (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative")) * page;
    Some((total.saturating_sub(free) >> 20, total >> 20))
}

/// First line of `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`.
fn parse_gpu(line: &str) -> Option<Value> {
    let f: Vec<&str> = line.split(',').map(str::trim).collect();
    if f.len() < 4 {
        return None;
    }
    Some(json!({ "name": f[0], "percent": f[1].parse::<f64>().ok()?, "used_mb": f[2].parse::<f64>().ok()?, "total_mb": f[3].parse::<f64>().ok()? }))
}

fn gpu() -> Option<Value> {
    let out = Command::new("nvidia-smi")
        .args(["--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"])
        .quiet()
        .output()
        .ok()?;
    parse_gpu(String::from_utf8_lossy(&out.stdout).lines().next()?)
}

/// { at, cpu: {percent}, ram: {used_mb, total_mb}, gpu: {name, percent, used_mb, total_mb} }; a part it cannot read is null.
pub fn stats() -> Value {
    json!({
        "at": now_iso(),
        "cpu": cpu_percent().map(|p| json!({ "percent": (p * 10.0).round() / 10.0 })),
        "ram": ram_mb().map(|(used, total)| json!({ "used_mb": used, "total_mb": total })),
        "gpu": gpu(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_nvidia_smi() {
        let g = parse_gpu("NVIDIA GeForce RTX 3050 Laptop GPU, 37, 822, 4096").unwrap();
        assert_eq!(g["name"], "NVIDIA GeForce RTX 3050 Laptop GPU");
        assert_eq!(g["percent"], 37.0);
        assert_eq!(g["total_mb"], 4096.0);
        assert!(parse_gpu("[N/A], x").is_none());
    }

    #[test]
    fn reads_this_pc() {
        cpu_percent();
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(cpu_percent().is_some_and(|p| (0.0..=100.0).contains(&p)));
        let (used, total) = ram_mb().unwrap();
        assert!(used > 0 && used <= total);
        println!("{}", stats());
    }
}

/// Each camera scanner's own share of this PC, from the usage.json it writes every 5 s into
/// sjroad_v2/incidents_live/<camera>/ (detect_accidents.py UsageReporter): { "CAM-010": {cpu_percent, ram_mb,
/// gpu_percent, vram_mb, fps, at}, ... }. Only scanners heard from in the last 30 s, so a stopped camera drops out.
pub fn camera_usage(incidents_live: &std::path::Path) -> Value {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let mut out = serde_json::Map::new();
    let Ok(dirs) = std::fs::read_dir(incidents_live) else { return Value::Object(out) };
    for dir in dirs.flatten() {
        let Ok(text) = std::fs::read_to_string(dir.path().join("usage.json")) else { continue };
        let Ok(mut usage) = serde_json::from_str::<Value>(&text) else { continue };
        let at = usage["at"].as_f64().unwrap_or(0.0);
        if now - at > 30.0 {
            continue;
        }
        if let Some(o) = usage.as_object_mut() {
            o.remove("pid");
        }
        out.insert(dir.file_name().to_string_lossy().into_owned(), usage);
    }
    Value::Object(out)
}

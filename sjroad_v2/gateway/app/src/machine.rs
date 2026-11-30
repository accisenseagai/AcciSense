//! This PC's load for the dashboard's System status panel: CPU, RAM (Windows API), GPU and VRAM (nvidia-smi).

use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::Mutex;

use serde_json::{json, Value};
use windows_sys::Win32::Foundation::FILETIME;
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::GetSystemTimes;

use crate::core::{now_iso, NO_WINDOW};

static CPU_LAST: Mutex<Option<(u64, u64)>> = Mutex::new(None); // (idle, total) at the previous call

fn ticks(t: &FILETIME) -> u64 {
    ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64
}

/// Share of CPU time busy since the previous call (None on the first call).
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

fn ram_mb() -> Option<(u64, u64)> {
    let mut m: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut m) } == 0 {
        return None;
    }
    Some(((m.ullTotalPhys - m.ullAvailPhys) >> 20, m.ullTotalPhys >> 20))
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
        .creation_flags(NO_WINDOW)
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

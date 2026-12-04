//! How busy this computer or server is, as a tool of the device's own (`load_now`) that Device Activity (the app
//! `server-load`) asks each of its person's devices: its processors, its load over the last 1, 5 and 15 minutes
//! (none on Windows, which has no such thing), its memory and disk in use, how busy its CPU and GPU were every 5
//! seconds over the last two minutes, the containers it hosts, its own name if it's a container, and when it started
//! measuring. A thread measures in the background from the first time it's asked, so an answer is at once: CPU and
//! GPU every 5 seconds, the rest every 30. A phone isn't measured: it says only whether it's on its charger.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Result, bail};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

/// CPU and GPU are measured this often, and the rest every `SLOW` times.
const EVERY: Duration = Duration::from_secs(5);
const SLOW: usize = 6;
/// Two minutes of CPU and GPU.
const KEEP: usize = 24;

/// This device's meter.
pub struct Load;

impl crate::DeviceTools for Load {
    fn app(&self) -> &'static str {
        "load"
    }

    fn call<'a>(&'a self, tool: &'a str, _arguments: Value) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let answer = match tool {
                "about" => json!({"name": crate::name(), "os": std::env::consts::OS}),
                "now" => now(),
                _ => bail!("this device has no tool load_{tool}"),
            };
            Ok(json!({"content": [{"type": "text", "text": answer.to_string()}], "structuredContent": answer}))
        })
    }

    /// Device Activity's server reads each device's meter for any call of its own, which only reads.
    fn allows(&self, _tool: &str, _arguments: &Value, call: &crate::signed::Call) -> bool {
        crate::signed::of(&["server-load"], call)
    }
}

/// Bytes in use, of how many there are. A container with no limit of its own has a total of 0.
#[derive(Clone, Copy)]
struct Space {
    used: u64,
    total: u64,
}

#[derive(Clone)]
struct Container {
    name: String,
    kind: &'static str,
    memory: Option<Space>,
}

#[derive(Clone, Default)]
struct Measured {
    since: u64,
    memory: Option<Space>,
    disk: Option<Space>,
    cpu: Vec<u8>,
    gpu: Vec<u8>,
    containers: Vec<Container>,
}

/// What's measured so far, measuring from the first time it's asked.
fn measured() -> &'static Arc<Mutex<Measured>> {
    static MEASURED: OnceLock<Arc<Mutex<Measured>>> = OnceLock::new();
    MEASURED.get_or_init(|| {
        let since = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs());
        // What's measured every 30 seconds is measured once first, so the first answer has it.
        let containers = if in_container() { Vec::new() } else { containers() };
        let measured = Arc::new(Mutex::new(Measured { since, memory: memory(), disk: disk(), containers, ..Measured::default() }));
        let measuring = measured.clone();
        std::thread::spawn(move || measure(&measuring));
        measured
    })
}

fn now() -> Value {
    let now = measured().lock().expect("no panics").clone();
    let space = |space: Option<Space>| space.map(|s| json!({"used": s.used, "total": s.total}));
    let containers: Vec<Value> =
        now.containers.iter().map(|c| json!({"name": c.name, "kind": c.kind, "memory": space(c.memory)})).collect();
    let mut answer = json!({
        "processors": std::thread::available_parallelism().map_or(1, |processors| processors.get()),
        "since": now.since,
        "os": match std::env::consts::OS { "macos" => "macos", "windows" => "windows", _ => "linux" },
        "memory": space(now.memory),
        "disk": space(now.disk),
        "cpu": now.cpu,
        "gpu": now.gpu,
        "containers": containers,
    });
    if let Some(load) = load() {
        answer["load"] = json!(load.map(|average| (average * 100.0).round() / 100.0));
    }
    if in_container() {
        answer["container"] = json!(std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default().trim());
    }
    answer
}

fn measure(measured: &Mutex<Measured>) {
    let in_container = in_container();
    let mut last = None;
    let mut n = 0usize;
    loop {
        n += 1;
        let slow = n.is_multiple_of(SLOW).then(|| (memory(), disk(), if in_container { Vec::new() } else { containers() }));
        let ticks = cpu_ticks();
        let cpu = match (last, ticks) {
            (Some((busy, total)), Some((now_busy, now_total))) if now_total > total => {
                Some(((now_busy - busy) * 100 / (now_total - total)) as u8)
            }
            _ => None,
        };
        last = ticks;
        let gpu = if in_container { None } else { gpu() };
        {
            let mut m = measured.lock().expect("no panics");
            if let Some((memory, disk, containers)) = slow {
                (m.memory, m.disk, m.containers) = (memory, disk, containers);
            }
            push(&mut m.cpu, cpu);
            push(&mut m.gpu, gpu);
        }
        std::thread::sleep(EVERY);
    }
}

fn push(to: &mut Vec<u8>, sample: Option<u8>) {
    if let Some(sample) = sample {
        to.push(sample.min(100));
        let extra = to.len().saturating_sub(KEEP);
        to.drain(..extra);
    }
}

/// Whether this machine is a container itself, whose GPU and containers are its host's.
fn in_container() -> bool {
    cfg!(target_os = "linux")
        && ["/run/systemd/container", "/run/.containerenv", "/.dockerenv"].iter().any(|p| std::path::Path::new(p).exists())
}

#[cfg(unix)]
fn run(program: &str, args: &[&str]) -> Option<String> {
    use std::process::{Command, Stdio};
    let out = Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(unix)]
unsafe extern "C" {
    /// The C library's load averages, on Linux and Mac.
    fn getloadavg(averages: *mut f64, count: i32) -> i32;
}

#[cfg(unix)]
fn load() -> Option<[f64; 3]> {
    let mut load = [0f64; 3];
    // SAFETY: `load` has room for the three averages asked for.
    (unsafe { getloadavg(load.as_mut_ptr(), 3) } == 3).then_some(load)
}

/// The disk the user's files are on, as `df -Pk` says it, the same on Linux and Mac: in use, and in use or free.
/// What's kept back for the system counts as neither, as Finder and `df` have it.
#[cfg(unix)]
fn disk() -> Option<Space> {
    let path = if cfg!(target_os = "macos") { "/System/Volumes/Data" } else { "/" };
    let entry = run("df", &["-Pk", path])?;
    let fields: Vec<&str> = entry.lines().nth(1)?.split_whitespace().collect();
    let capacity = fields.iter().position(|f| f.ends_with('%'))?;
    let kb = |at: usize| -> Option<u64> { fields.get(capacity.checked_sub(at)?)?.parse().ok() };
    let (used, free) = (kb(2)? * 1024, kb(1)? * 1024);
    Some(Space { used, total: used + free })
}

/// /proc/meminfo: total, less what's available.
#[cfg(target_os = "linux")]
fn memory() -> Option<Space> {
    let entry = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb = |key: &str| -> Option<u64> {
        entry.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix(':')?.trim().strip_suffix("kB")?.trim().parse().ok())
    };
    let (total, available) = (kb("MemTotal")?, kb("MemAvailable")?);
    (available <= total).then(|| Space { used: (total - available) * 1024, total: total * 1024 })
}

/// `vm_stat`, as Activity Monitor counts "Memory Used": app memory (anonymous pages, less purgeable ones), wired
/// and compressed.
#[cfg(target_os = "macos")]
fn memory() -> Option<Space> {
    let total: u64 = run("/usr/sbin/sysctl", &["-n", "hw.memsize"])?.trim().parse().ok()?;
    let entry = run("/usr/bin/vm_stat", &[])?;
    let page: u64 = entry.lines().next()?.split("page size of ").nth(1)?.split_whitespace().next()?.parse().ok()?;
    let pages = |key: &str| -> u64 {
        entry
            .lines()
            .find_map(|l| l.strip_prefix(key)?.strip_prefix(':')?.trim().trim_end_matches('.').parse().ok())
            .unwrap_or(0)
    };
    let app = pages("Anonymous pages").saturating_sub(pages("Pages purgeable"));
    let used = (app + pages("Pages wired down") + pages("Pages occupied by compressor")) * page;
    Some(Space { used: used.min(total), total })
}

/// CPU time busy, and in all, since the machine started: /proc/stat's first line, `cpu user nice system idle
/// iowait irq softirq steal`.
#[cfg(target_os = "linux")]
fn cpu_ticks() -> Option<(u64, u64)> {
    let entry = std::fs::read_to_string("/proc/stat").ok()?;
    let mut fields = entry.lines().next()?.split_whitespace();
    if fields.next()? != "cpu" {
        return None;
    }
    let ticks: Vec<u64> = fields.take(8).map(|t| t.parse().ok()).collect::<Option<_>>()?;
    let total: u64 = ticks.iter().sum();
    let idle = ticks.get(3)? + ticks.get(4).unwrap_or(&0);
    Some((total - idle, total))
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn mach_host_self() -> u32;
    fn host_statistics(host: u32, flavor: i32, info: *mut u32, count: *mut u32) -> i32;
}

/// CPU time busy, and in all, since the machine started: the kernel's `host_cpu_load_info`, whose ticks are user,
/// system, idle and nice, in that order.
#[cfg(target_os = "macos")]
fn cpu_ticks() -> Option<(u64, u64)> {
    const HOST_CPU_LOAD_INFO: i32 = 3;
    let mut ticks = [0u32; 4];
    let mut count = 4u32;
    // SAFETY: `ticks` has room for the `count` integers host_cpu_load_info is.
    if unsafe { host_statistics(mach_host_self(), HOST_CPU_LOAD_INFO, ticks.as_mut_ptr(), &mut count) } != 0 {
        return None;
    }
    let total: u64 = ticks.iter().map(|&t| u64::from(t)).sum();
    Some((total - u64::from(ticks[2]), total))
}

/// The busiest GPU, in percent: AMD's and Intel's as the kernel says, NVIDIA's as nvidia-smi does.
#[cfg(target_os = "linux")]
fn gpu() -> Option<u8> {
    let mut busiest: Option<u8> = None;
    let mut seen = |busy: u8| busiest = Some(busiest.map_or(busy, |b| b.max(busy)));
    for card in std::fs::read_dir("/sys/class/drm").into_iter().flatten().flatten() {
        if let Ok(busy) = std::fs::read_to_string(card.path().join("device/gpu_busy_percent")) {
            busy.trim().parse().map(&mut seen).ok();
        }
    }
    for line in run("nvidia-smi", &["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"]).unwrap_or_default().lines() {
        line.trim().parse().map(&mut seen).ok();
    }
    busiest
}

/// Every `"Device Utilization %"=N` in `ioreg -c IOAccelerator`.
#[cfg(target_os = "macos")]
fn gpu() -> Option<u8> {
    let entry = run("/usr/sbin/ioreg", &["-r", "-d", "1", "-c", "IOAccelerator"])?;
    entry.split("\"Device Utilization %\"=").skip(1).filter_map(|r| r.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()).max()
}

/// The containers running here: Incus or LXD system containers, from their cgroups, and this user's podman ones.
#[cfg(target_os = "linux")]
fn containers() -> Vec<Container> {
    let mut out = Vec::new();
    for dir in std::fs::read_dir("/sys/fs/cgroup").into_iter().flatten().flatten() {
        let name = dir.file_name().to_string_lossy().into_owned();
        let Some(name) = name.strip_prefix("lxc.payload.") else { continue };
        let read = |file: &str| std::fs::read_to_string(dir.path().join(file)).unwrap_or_default();
        // Its memory, less the files it caches, and its limit if it has one.
        let memory = read("memory.current").trim().parse::<u64>().ok().map(|current| {
            let stat = read("memory.stat");
            let of = |key: &str| -> u64 { stat.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix(' ')?.trim().parse().ok()).unwrap_or(0) };
            Space { used: current.saturating_sub(of("active_file") + of("inactive_file")), total: read("memory.max").trim().parse().unwrap_or(0) }
        });
        out.push(Container { name: name.to_string(), kind: "system", memory });
    }
    // Each line is a name and its memory, as podman writes sizes: "29.93MB / 4.295GB".
    for line in run("podman", &["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"]).unwrap_or_default().lines() {
        let Some((name, memory)) = line.split_once('\t') else { continue };
        let memory = memory.split_once(" / ").and_then(|(used, total)| Some(Space { used: size(used)?, total: size(total).unwrap_or(0) }));
        out.push(Container { name: name.to_string(), kind: "podman", memory });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[cfg(not(target_os = "linux"))]
fn containers() -> Vec<Container> {
    Vec::new()
}

/// A size as podman writes it: `4.295GB`, `29.93MB`, `512kB`, `1.5GiB`, `0B`.
#[cfg(target_os = "linux")]
fn size(entry: &str) -> Option<u64> {
    let entry = entry.trim();
    let (number, unit) = entry.split_at(entry.find(|c: char| !(c.is_ascii_digit() || c == '.'))?);
    let scale = match unit.to_ascii_lowercase().as_str() {
        "b" => 1.0,
        "kb" => 1e3,
        "mb" => 1e6,
        "gb" => 1e9,
        "tb" => 1e12,
        "kib" => 1024.0,
        "mib" => 1048576.0,
        "gib" => 1073741824.0,
        "tib" => 1099511627776.0,
        _ => return None,
    };
    Some((number.parse::<f64>().ok()? * scale) as u64)
}

/// Windows has no load average.
#[cfg(windows)]
fn load() -> Option<[f64; 3]> {
    None
}

/// Physical memory in use, as Task Manager's Memory has it.
#[cfg(windows)]
fn memory() -> Option<Space> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX { dwLength: size_of::<MEMORYSTATUSEX>() as u32, ..unsafe { std::mem::zeroed() } };
    // SAFETY: `status` is a MEMORYSTATUSEX with its length set, as the call asks.
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0)
        .then(|| Space { used: status.ullTotalPhys - status.ullAvailPhys, total: status.ullTotalPhys })
}

/// The system drive, in use and in all, as Explorer shows it.
#[cfg(windows)]
fn disk() -> Option<Space> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()) + "\\";
    let drive: Vec<u16> = drive.encode_utf16().chain([0]).collect();
    let (mut free, mut total) = (0u64, 0u64);
    // SAFETY: `drive` ends in a 0, and the sizes are written to the two u64s given.
    (unsafe { GetDiskFreeSpaceExW(drive.as_ptr(), std::ptr::null_mut(), &mut total, &mut free) } != 0)
        .then(|| Space { used: total - free, total })
}

/// CPU time busy, and in all, across every processor: `GetSystemTimes`, whose kernel time includes its idle time.
#[cfg(windows)]
fn cpu_ticks() -> Option<(u64, u64)> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetSystemTimes;
    let ticks = |t: FILETIME| u64::from(t.dwHighDateTime) << 32 | u64::from(t.dwLowDateTime);
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut idle, mut kernel, mut user) = (zero, zero, zero);
    // SAFETY: each FILETIME is written to.
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let total = ticks(kernel) + ticks(user);
    Some((total - ticks(idle), total))
}

/// The busiest GPU engine, as Task Manager's GPU column has it: each engine's utilisation, summed over the processes
/// using it, from the counters `\GPU Engine(*)\Utilization Percentage`. A query is kept open, as a counter's rate is
/// between two collections.
#[cfg(windows)]
fn gpu() -> Option<u8> {
    use std::collections::HashMap;
    use windows_sys::Win32::System::Performance::{
        PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PdhAddEnglishCounterW, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhOpenQueryW,
    };
    // The query and its counter, as handles, opened once.
    static QUERY: OnceLock<Option<(usize, usize)>> = OnceLock::new();
    let (query, counter) = (*QUERY.get_or_init(|| {
        let path: Vec<u16> = "\\GPU Engine(*)\\Utilization Percentage".encode_utf16().chain([0]).collect();
        let (mut query, mut counter) = (std::ptr::null_mut(), std::ptr::null_mut());
        // SAFETY: the handles are written to, and the path ends in a 0.
        unsafe {
            if PdhOpenQueryW(std::ptr::null(), 0, &mut query) != 0 || PdhAddEnglishCounterW(query, path.as_ptr(), 0, &mut counter) != 0 {
                return None;
            }
            PdhCollectQueryData(query);
        }
        Some((query as usize, counter as usize))
    }))?;
    // SAFETY: the handles are the query's and counter's, which stay open; the buffer is as large as the first call says.
    unsafe {
        if PdhCollectQueryData(query as _) != 0 {
            return None;
        }
        let (mut size, mut count) = (0u32, 0u32);
        PdhGetFormattedCounterArrayW(counter as _, PDH_FMT_DOUBLE, &mut size, &mut count, std::ptr::null_mut());
        let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
        let items = buffer.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
        if PdhGetFormattedCounterArrayW(counter as _, PDH_FMT_DOUBLE, &mut size, &mut count, items) != 0 {
            return None;
        }
        // An instance is `pid_<n>_luid_<a>_<b>_phys_<n>_eng_<n>_engtype_<type>`: its engine is all after its pid.
        let mut engines: HashMap<String, f64> = HashMap::new();
        for item in std::slice::from_raw_parts(items, count as usize) {
            let mut end = item.szName;
            while *end != 0 {
                end = end.add(1);
            }
            let name = String::from_utf16_lossy(std::slice::from_raw_parts(item.szName, end.offset_from(item.szName) as usize));
            let engine = name.split_once("_luid_").map_or(name.clone(), |(_, engine)| engine.to_owned());
            *engines.entry(engine).or_default() += item.FmtValue.Anonymous.doubleValue;
        }
        engines.values().copied().reduce(f64::max).map(|busy| busy.round().min(100.0) as u8)
    }
}

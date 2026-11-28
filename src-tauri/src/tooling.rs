//! Locating (and, on first run, installing) the external tools Frequency drives:
//! the `yt-dlp` binary that does the actual downloading, and `ffmpeg` for
//! muxing video with audio or converting to MP3.

use std::ffi::OsStr;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// Cached results of the toolchain lookups.
#[derive(Default)]
pub struct ToolCache {
    pub yt_dlp: Option<PathBuf>,
    pub version: Option<String>,
    pub js_runtimes: bool,
    pub remote_components: bool,
    pub flags_checked: bool,
    pub ffmpeg: Option<PathBuf>,
}

#[derive(Clone, Copy, Serialize, Default)]
pub struct Flags {
    pub js_runtimes: bool,
    pub remote_components: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    pub path: String,
    pub version: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolProgress {
    pub stage: String,
    pub percent: Option<f64>,
    pub message: String,
}

/// Windows ships an `.exe`; every other platform gets the plain script/binary.
pub fn ytdlp_binary_name() -> &'static str {
    if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    }
}

pub fn download_url() -> String {
    format!(
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/{}",
        ytdlp_binary_name()
    )
}

/// Spawn a console program without flashing a console window on Windows.
pub fn hidden_command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn emit(app: &AppHandle, stage: &str, percent: Option<f64>, message: impl Into<String>) {
    let _ = app.emit(
        "tooling://status",
        ToolProgress {
            stage: stage.to_string(),
            percent,
            message: message.into(),
        },
    );
}

fn is_executable_path(path: &Path) -> bool {
    path.is_file()
}

/// Search `PATH` for an executable by name.
pub fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(name);
        if is_executable_path(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// An environment override by its current name, else by its old (pre-rename) name.
pub fn env_override(name: &str, legacy: &str) -> Option<std::ffi::OsString> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os(legacy).filter(|value| !value.is_empty()))
}

/// All the places worth checking for a yt-dlp binary, most specific first.
fn candidate_paths(app: &AppHandle) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let name = ytdlp_binary_name();

    if let Some(custom) = env_override("FREQUENCY_YTDLP", "GRABBIT_YTDLP") {
        out.push(PathBuf::from(custom));
    }
    if let Ok(dir) = app.path().app_data_dir() {
        out.push(dir.join("bin").join(name));
    }
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join("bin").join(name));
        if let Some(parent) = cwd.parent() {
            out.push(parent.join("bin").join(name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("bin").join(name));
            out.push(dir.join(name));
        }
    }
    out
}

/// Resolve an already-installed yt-dlp, if there is one.
pub fn find_installed(app: &AppHandle) -> Option<PathBuf> {
    for candidate in candidate_paths(app) {
        if is_executable_path(&candidate) {
            return Some(candidate);
        }
    }
    find_on_path(ytdlp_binary_name()).or_else(|| find_on_path("yt-dlp"))
}

/// Where Frequency keeps its own copy of yt-dlp.
pub fn managed_bin_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Cannot resolve the app data folder: {e}"))?;
    Ok(base.join("bin"))
}

pub fn read_version(bin: &Path) -> Option<String> {
    let output = hidden_command(bin).arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if raw.is_empty() {
        None
    } else {
        Some(raw)
    }
}

pub fn find_ffmpeg() -> Option<PathBuf> {
    let name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    find_on_path(name)
}

/// Detect optional yt-dlp CLI features once, so older builds keep working.
pub fn probe_flags(bin: &Path) -> Flags {
    let help = hidden_command(bin)
        .arg("--help")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();

    Flags {
        js_runtimes: help.contains("--js-runtimes"),
        remote_components: help.contains("--remote-components"),
    }
}

/// Download the current yt-dlp release into the app's data folder.
pub fn download_ytdlp(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = managed_bin_dir(app)?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let target = dir.join(ytdlp_binary_name());
    let partial = dir.join(format!("{}.part", ytdlp_binary_name()));

    emit(app, "downloading", Some(0.0), "Downloading the downloader engine (yt-dlp)…");

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(30))
        .timeout_read(Duration::from_secs(120))
        .build();

    let response = agent
        .get(&download_url())
        .call()
        .map_err(|e| format!("Could not reach GitHub to download yt-dlp: {e}"))?;

    let total: Option<u64> = response
        .header("Content-Length")
        .and_then(|v| v.parse::<u64>().ok());

    let mut reader = response.into_reader();
    let mut file = std::fs::File::create(&partial)
        .map_err(|e| format!("Cannot write to {}: {e}", partial.display()))?;

    let mut buffer = vec![0u8; 128 * 1024];
    let mut written: u64 = 0;
    let mut last_report: u64 = 0;

    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|e| format!("Download failed: {e}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(|e| format!("Cannot write to {}: {e}", partial.display()))?;
        written += read as u64;

        if written - last_report >= 512 * 1024 {
            last_report = written;
            let percent = total.map(|t| (written as f64 / t as f64) * 100.0);
            let mb = written as f64 / (1024.0 * 1024.0);
            emit(
                app,
                "downloading",
                percent,
                format!("Downloading the downloader engine — {mb:.1} MB"),
            );
        }
    }

    file.flush().ok();
    drop(file);

    if written < 1024 * 1024 {
        let _ = std::fs::remove_file(&partial);
        return Err("The yt-dlp download came back too small — check your connection and retry.".into());
    }

    std::fs::rename(&partial, &target)
        .map_err(|e| format!("Cannot finish installing yt-dlp: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755));
    }

    emit(app, "verifying", Some(100.0), "Verifying the engine…");

    if read_version(&target).is_none() {
        let _ = std::fs::remove_file(&target);
        return Err("The downloaded yt-dlp binary could not run. Please try again.".into());
    }

    emit(app, "ready", Some(100.0), "Engine ready.");
    Ok(target)
}

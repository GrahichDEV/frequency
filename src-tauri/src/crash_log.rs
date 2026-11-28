//! Writes Rust panics to a log file before the process aborts.
//!
//! Release builds use `panic = "abort"` and have no console, so without this a panic
//! leaves nothing but an exception code in the Windows event log. The log lives at
//! `%LOCALAPPDATA%\Frequency\crash.log` (Windows) or the platform's local data dir,
//! keeps only the last ~64 KB, and holds no personal data beyond file paths in messages.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 64 * 1024;

fn log_path() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_DATA_HOME").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))?;
    Some(base.join("Frequency").join("crash.log"))
}

/// Installs the panic hook; the default hook still runs afterwards (stderr in dev).
pub fn install() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(path) = log_path() {
            let _ = write(&path, info);
        }
        default(info);
    }));
}

fn write(path: &PathBuf, info: &std::panic::PanicHookInfo<'_>) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // Start over when the log has grown; the newest crash is the one that matters.
    let truncate = std::fs::metadata(path).map(|m| m.len() > MAX_BYTES).unwrap_or(false);
    let mut file = OpenOptions::new()
        .create(true)
        .append(!truncate)
        .write(true)
        .truncate(truncate)
        .open(path)?;

    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let thread = std::thread::current();
    let backtrace = std::backtrace::Backtrace::force_capture();
    writeln!(
        file,
        "--- panic at unix {secs} · Frequency {} · thread {}\n{info}\n{backtrace}\n",
        env!("CARGO_PKG_VERSION"),
        thread.name().unwrap_or("unnamed"),
    )
}

//! One download job = one `yt-dlp` process. stdout is parsed for progress and
//! for the final file path, and every state change is pushed to the UI as an
//! event on `download://progress`.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::tooling::{hidden_command, Flags};

pub const PROGRESS_EVENT: &str = "download://progress";
const FILENAME_TEMPLATE: &str = "%(title).80B [%(id)s].%(ext)s";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Mp4,
    Mp3,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    pub job_id: String,
    pub status: String,
    pub percent: f64,
    pub downloaded: u64,
    pub total: u64,
    pub speed: Option<f64>,
    pub eta: Option<u64>,
    pub file_path: Option<String>,
    pub file_name: Option<String>,
    pub file_size: Option<u64>,
    pub message: Option<String>,
    pub error: Option<String>,
}

impl JobProgress {
    fn new(job_id: &str) -> Self {
        Self {
            job_id: job_id.to_string(),
            status: "starting".into(),
            percent: 0.0,
            downloaded: 0,
            total: 0,
            speed: None,
            eta: None,
            file_path: None,
            file_name: None,
            file_size: None,
            message: Some("Starting…".into()),
            error: None,
        }
    }
}

pub struct JobHandle {
    pub pid: u32,
    cancel_flag: AtomicBool,
    pub last: Mutex<JobProgress>,
    dest_from_log: Mutex<Option<PathBuf>>,
}

impl JobHandle {
    pub fn is_canceled(&self) -> bool {
        self.cancel_flag.load(Ordering::SeqCst)
    }
}

pub type JobMap = Arc<Mutex<HashMap<String, Arc<JobHandle>>>>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStarted {
    pub id: String,
    pub out_dir: String,
}

pub fn new_job_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("job-{nanos:x}")
}

fn get_handle(jobs: &JobMap, id: &str) -> Option<Arc<JobHandle>> {
    jobs.lock().ok()?.get(id).cloned()
}

fn emit(app: &AppHandle, payload: &JobProgress) {
    let _ = app.emit(PROGRESS_EVENT, payload.clone());
}

// ---------------------------------------------------------------------------
// Argument building
// ---------------------------------------------------------------------------

fn mp4_selector(quality: &str) -> String {
    // Prefer H.264 video + AAC audio so the merged file plays everywhere.
    let height = quality.trim();
    if height.is_empty() || height.eq_ignore_ascii_case("best") {
        "bv*[vcodec^=avc1]+ba[ext=m4a]/bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b".to_string()
    } else {
        let h: u32 = height.parse().unwrap_or(1080);
        format!(
            "bv*[vcodec^=avc1][height<={h}]+ba[ext=m4a]/bv*[height<={h}]+ba[ext=m4a]/bv*[height<={h}]+ba/b[height<={h}]/b"
        )
    }
}

pub fn build_args(
    url: &str,
    mode: Mode,
    quality: &str,
    out_dir: &Path,
    done_file: &Path,
    flags: Flags,
    ffmpeg: bool,
    headers: &crate::commands::StreamHeaders,
) -> Vec<String> {
    let mut a: Vec<String> = Vec::new();
    let mut push = |v: &str| a.push(v.to_string());

    push("--newline");
    push("--no-playlist");
    push("--no-mtime");
    push("--no-warnings");
    push("--retries");
    push("10");
    push("--fragment-retries");
    push("10");
    push("--socket-timeout");
    push("20");

    if let Some(cookies) = crate::tooling::env_override("FREQUENCY_COOKIES", "GRABBIT_COOKIES") {
        push("--cookies");
        push(&cookies.to_string_lossy());
    }

    // Streams captured by the extension carry the browser context with them.
    if let Some(referer) = headers.referer.as_deref().filter(|value| value.starts_with("http")) {
        push("--referer");
        push(referer);
    }
    if let Some(origin) = headers.origin.as_deref().filter(|value| value.starts_with("http")) {
        push("--add-header");
        push(&format!("Origin: {origin}"));
    }
    if let Some(agent) = headers.user_agent.as_deref().filter(|value| !value.is_empty()) {
        push("--user-agent");
        push(agent);
    }
    if let Some(cookie) = headers.cookie.as_deref().filter(|value| !value.is_empty()) {
        push("--add-header");
        push(&format!("Cookie: {cookie}"));
    }

    // Let yt-dlp look like a real browser; Cloudflare fingerprints TLS too.
    push("--extractor-args");
    push("generic:impersonate");

    // Machine-readable progress: "PROG|downloaded|total|estimate|speed|eta"
    push("--progress-template");
    push(
        "download:PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
    );

    // yt-dlp writes the exact final path here once muxing/conversion is done.
    push("--print-to-file");
    push("after_move:%(filepath)s");
    push(&done_file.to_string_lossy());

    push("-o");
    push(&out_dir.join(FILENAME_TEMPLATE).to_string_lossy());

    #[cfg(windows)]
    push("--windows-filenames");

    match mode {
        Mode::Mp4 => {
            push("--merge-output-format");
            push("mp4");
            push("-f");
            if ffmpeg {
                push(&mp4_selector(quality));
            } else {
                // No ffmpeg: fall back to a single progressive MP4 stream.
                push("b[ext=mp4]/b");
            }
        }
        Mode::Mp3 => {
            push("-f");
            push("ba/b");
            push("-x");
            push("--audio-format");
            push("mp3");
            push("--audio-quality");
            let q = quality.trim().trim_end_matches('k').trim_end_matches('K');
            let kbps = match q {
                "320" | "256" | "192" | "128" => q,
                _ => "192",
            };
            push(&format!("{kbps}K"));
        }
    }

    if ffmpeg {
        push("--embed-metadata");
    }
    if flags.js_runtimes {
        push("--js-runtimes");
        push("node");
    }
    if flags.remote_components {
        push("--remote-components");
        push("ejs:github");
    }

    push(url);
    a
}

// ---------------------------------------------------------------------------
// Process handling
// ---------------------------------------------------------------------------

pub fn spawn_job(
    app: &AppHandle,
    jobs: &JobMap,
    bin: &Path,
    args: Vec<String>,
    out_dir: &Path,
    done_file: &Path,
) -> Result<JobStarted, String> {
    let job_id = new_job_id();

    let mut cmd = hidden_command(bin);
    cmd.args(&args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start yt-dlp: {e}"))?;

    let stdout = child.stdout.take().ok_or("Could not read yt-dlp output.")?;
    let stderr = child.stderr.take().ok_or("Could not read yt-dlp errors.")?;
    let pid = child.id();

    let handle = Arc::new(JobHandle {
        pid,
        cancel_flag: AtomicBool::new(false),
        last: Mutex::new(JobProgress::new(&job_id)),
        dest_from_log: Mutex::new(None),
    });

    if let Ok(mut map) = jobs.lock() {
        map.insert(job_id.clone(), handle.clone());
        // Keep the bookkeeping bounded in long sessions.
        if map.len() > 64 {
            let stale: Vec<String> = map
                .iter()
                .filter(|(_, h)| {
                    let s = h.last.lock().map(|l| l.status.clone()).unwrap_or_default();
                    s == "completed" || s == "error" || s == "canceled"
                })
                .map(|(k, _)| k.clone())
                .take(32)
                .collect();
            for key in stale {
                map.remove(&key);
            }
        }
    }

    emit(app, &JobHandle::snapshot(&handle));

    let out_dir_owned = out_dir.to_path_buf();
    {
        let app = app.clone();
        let jobs = jobs.clone();
        let id = job_id.clone();
        std::thread::spawn(move || read_stdout(app, jobs, id, stdout, out_dir_owned));
    }

    let err_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    {
        let sink = err_lines.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buf: Vec<u8> = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let line = String::from_utf8_lossy(&buf).trim().to_string();
                        if line.is_empty() {
                            continue;
                        }
                        if let Ok(mut v) = sink.lock() {
                            v.push(line);
                            if v.len() > 40 {
                                v.remove(0);
                            }
                        }
                    }
                }
            }
        });
    }

    {
        let app = app.clone();
        let jobs = jobs.clone();
        let id = job_id.clone();
        let done_file = done_file.to_path_buf();
        let out_dir = out_dir.to_path_buf();
        std::thread::spawn(move || {
            let status = child.wait();
            // Give the stderr reader a moment to drain before reporting.
            std::thread::sleep(Duration::from_millis(120));
            let errors = err_lines.lock().map(|v| v.clone()).unwrap_or_default();
            finish(app, jobs, id, status, done_file, out_dir, errors);
        });
    }

    Ok(JobStarted {
        id: job_id,
        out_dir: out_dir.to_string_lossy().to_string(),
    })
}

impl JobHandle {
    fn snapshot(&self) -> JobProgress {
        self.last
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| JobProgress::new("unknown"))
    }
}

fn number(raw: &str) -> Option<f64> {
    let t = raw.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("na") || t.eq_ignore_ascii_case("none") {
        return None;
    }
    t.parse::<f64>().ok()
}

fn read_stdout(
    app: AppHandle,
    jobs: JobMap,
    job_id: String,
    stream: impl Read,
    out_dir: PathBuf,
) {
    let mut reader = BufReader::new(stream);
    let mut buf: Vec<u8> = Vec::new();
    let mut last_emit = Instant::now()
        .checked_sub(Duration::from_secs(5))
        .unwrap_or_else(Instant::now);

    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }

        let line = String::from_utf8_lossy(&buf)
            .trim_end_matches(['\r', '\n'])
            .to_string();
        if line.is_empty() {
            continue;
        }

        let Some(handle) = get_handle(&jobs, &job_id) else {
            break;
        };

        if let Some(rest) = line.strip_prefix("PROG|") {
            let parts: Vec<&str> = rest.split('|').collect();
            let downloaded = parts.first().and_then(|v| number(v)).unwrap_or(0.0) as u64;
            let total = parts
                .get(1)
                .and_then(|v| number(v))
                .or_else(|| parts.get(2).and_then(|v| number(v)))
                .unwrap_or(0.0) as u64;
            let speed = parts.get(3).and_then(|v| number(v));
            let eta = parts.get(4).and_then(|v| number(v)).map(|e| e as u64);

            let percent = if total > 0 {
                ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };

            let payload = {
                let mut snap = match handle.last.lock() {
                    Ok(s) => s,
                    Err(_) => break,
                };
                if snap.status == "starting" || snap.status == "queued" {
                    snap.status = "downloading".into();
                    snap.message = Some("Downloading…".into());
                }
                snap.percent = percent;
                snap.downloaded = downloaded;
                snap.total = total;
                snap.speed = speed;
                snap.eta = eta;
                snap.clone()
            };

            if last_emit.elapsed() >= Duration::from_millis(120) {
                last_emit = Instant::now();
                emit(&app, &payload);
            }
            continue;
        }

        if line.starts_with("[download] Destination: ") {
            let path = line.trim_start_matches("[download] Destination: ").trim();
            if !path.is_empty() {
                if let Ok(mut slot) = handle.dest_from_log.lock() {
                    *slot = Some(PathBuf::from(path));
                }
            }
            continue;
        }

        if line.ends_with("has already been downloaded") {
            let path = line
                .trim_start_matches("[download] ")
                .trim_end_matches(" has already been downloaded")
                .trim();
            if !path.is_empty() {
                if let Ok(mut slot) = handle.dest_from_log.lock() {
                    *slot = Some(PathBuf::from(path));
                }
            }
            continue;
        }

        let is_postprocessing = line.starts_with("[ExtractAudio]")
            || line.starts_with("[Merger]")
            || line.starts_with("[Metadata]")
            || line.starts_with("[FixupM3u8]")
            || line.starts_with("[VideoConvertor]")
            || line.starts_with("[EmbedThumbnail]");

        if is_postprocessing {
            let payload = {
                let mut snap = match handle.last.lock() {
                    Ok(s) => s,
                    Err(_) => break,
                };
                if snap.status != "completed" && snap.status != "error" {
                    snap.status = "processing".into();
                    snap.message = Some("Finishing up…".into());
                    snap.percent = snap.percent.max(99.0);
                }
                snap.clone()
            };
            emit(&app, &payload);
        }
    }

    let _ = out_dir;
}

fn pick_output_file(done_file: &Path, logged: Option<PathBuf>, out_dir: &Path) -> Option<PathBuf> {
    if let Ok(raw) = std::fs::read_to_string(done_file) {
        if let Some(first) = raw.lines().map(str::trim).find(|l| !l.is_empty()) {
            let path = PathBuf::from(first);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    if let Some(path) = logged {
        if path.is_file() {
            return Some(path);
        }
    }
    // Last resort: newest non-temporary file in the download folder.
    let entries = std::fs::read_dir(out_dir).ok()?;
    let mut best: Option<(SystemTime, PathBuf)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if name.ends_with(".part") || name.ends_with(".ytdl") || name.starts_with('.') {
            continue;
        }
        let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(UNIX_EPOCH);
        match &best {
            Some((t, _)) if *t >= modified => {}
            _ => best = Some((modified, path)),
        }
    }
    best.map(|(_, p)| p)
}

fn finish(
    app: AppHandle,
    jobs: JobMap,
    job_id: String,
    status: Result<ExitStatus, std::io::Error>,
    done_file: PathBuf,
    out_dir: PathBuf,
    error_lines: Vec<String>,
) {
    let Some(handle) = get_handle(&jobs, &job_id) else {
        return;
    };

    let logged = handle.dest_from_log.lock().ok().and_then(|p| p.clone());
    let canceled = handle.is_canceled();
    let file = pick_output_file(&done_file, logged, &out_dir);
    let _ = std::fs::remove_file(&done_file);

    let outcome = if canceled {
        JobProgress {
            status: "canceled".into(),
            message: Some("Download canceled.".into()),
            error: None,
            ..JobProgress::new(&job_id)
        }
    } else if matches!(status, Ok(s) if s.success()) {
        match file {
            Some(path) => {
                let size = std::fs::metadata(&path).ok().map(|m| m.len());
                JobProgress {
                    job_id: job_id.clone(),
                    status: "completed".into(),
                    percent: 100.0,
                    downloaded: size.unwrap_or(0),
                    total: size.unwrap_or(0),
                    speed: None,
                    eta: None,
                    file_path: Some(path.to_string_lossy().to_string()),
                    file_name: path
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string()),
                    file_size: size,
                    message: Some("Download complete.".into()),
                    error: None,
                }
            }
            None => JobProgress {
                status: "error".into(),
                message: Some("yt-dlp finished but no output file was found.".into()),
                error: Some(
                    "The download reported success but the file is missing. Check the download folder."
                        .into(),
                ),
                ..JobProgress::new(&job_id)
            },
        }
    } else {
        let exit_note = match status {
            Ok(s) => format!("yt-dlp exited with {}", s),
            Err(e) => format!("yt-dlp could not be waited on: {e}"),
        };
        let message = error_lines
            .iter()
            .rev()
            .find(|l| l.contains("ERROR"))
            .or_else(|| error_lines.iter().rev().find(|l| !l.trim().is_empty()))
            .cloned()
            .unwrap_or_else(|| exit_note.clone());
        let cleaned = message
            .trim()
            .trim_start_matches("ERROR:")
            .trim_start_matches("[youtube]")
            .trim()
            .to_string();
        JobProgress {
            status: "error".into(),
            message: Some("The download failed.".into()),
            error: Some(if cleaned.is_empty() { exit_note } else { cleaned }),
            ..JobProgress::new(&job_id)
        }
    };

    if let Ok(mut last) = handle.last.lock() {
        *last = outcome.clone();
    }
    emit(&app, &outcome);
}

pub fn cancel(jobs: &JobMap, job_id: &str) -> Result<(), String> {
    let handle = get_handle(jobs, job_id)
        .ok_or_else(|| "That download is not running anymore.".to_string())?;
    if matches!(
        handle.last.lock().map(|l| l.status.clone()).unwrap_or_default().as_str(),
        "completed" | "error" | "canceled"
    ) {
        return Ok(());
    }
    handle.cancel_flag.store(true, Ordering::SeqCst);
    kill_tree(handle.pid);
    Ok(())
}

fn kill_tree(pid: u32) {
    let pid = pid.to_string();
    #[cfg(windows)]
    {
        let _ = hidden_command("taskkill")
            .args(["/PID", &pid, "/T", "/F"])
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = hidden_command("kill").args(["-TERM", &format!("-{pid}")]).output();
        let _ = hidden_command("kill").args(["-TERM", &pid]).output();
    }
}
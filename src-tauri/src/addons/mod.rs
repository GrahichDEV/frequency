//! Add-ons: separately distributed programs that extend Frequency.
//!
//! An add-on is a `.zip` with a `manifest.json` (see `manifest.rs` and
//! docs/addons.md). Installed add-ons live in `<app data>/addons/<id>/`, their own
//! files in `<app data>/addons-data/<id>/`, and the on/off state plus settings in
//! `<app data>/addons.json`.
//!
//! An enabled add-on runs as a child process. It binds `127.0.0.1:0`, prints one
//! ready line with its port on stdout, and from then on answers HTTP requests that
//! carry its per-start bearer token. The UI talks to it through `addons_call` (JSON)
//! and the `addon://` protocol (media, with ranges); the phone server through
//! `/addon/<id>/v1/...`. Nothing here knows what an add-on does: capabilities are
//! just strings the UI can look for.

pub mod firewall;
pub mod job;
pub mod manifest;
pub mod package;
pub mod proxy;

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager};

use manifest::{Manifest, SettingSpec};
use proxy::Target;

/// How long a starting add-on has to print its ready line.
const READY_TIMEOUT: Duration = Duration::from_secs(10);
/// Unexpected exits allowed per [`RESTART_WINDOW`] before the add-on is marked failed.
const MAX_RESTARTS: usize = 3;
const RESTART_WINDOW: Duration = Duration::from_secs(5 * 60);
/// Grace period after `POST /v1/shutdown` before the process is killed.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
/// stderr lines kept per add-on for the Settings page.
const LOG_LINES: usize = 40;
const EVENT: &str = "addons://changed";
/// Add-ons with this capability are told where the phone server is (see `phone_changed`).
/// Frequency has its own "Phone app (anywhere)" now (`phone/remote/`); the capability
/// stays for alternatives (other tunnels, VPNs, relays).
pub const REMOTE_ACCESS: &str = "remote-access";
/// The id of the first-party "Remote access" add-on that became the built-in feature in
/// 0.7.0. It is never started again (see `phone::remote::migrate`).
pub const LEGACY_REMOTE: &str = "remote";
/// The route that tells them; Frequency's own, like `/v1/settings`.
const PHONE_ROUTE: &str = "/v1/remote/phone";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Status {
    Starting,
    Running,
    Stopped,
    Failed,
}

impl Status {
    fn label(self) -> &'static str {
        match self {
            Status::Starting => "starting",
            Status::Running => "running",
            Status::Stopped => "stopped",
            Status::Failed => "failed",
        }
    }
}

/// One add-on's process state. A new `generation` invalidates every thread still
/// watching an older process (it was stopped or replaced on purpose).
struct Proc {
    status: Status,
    error: Option<String>,
    generation: u64,
    port: Option<u16>,
    token: String,
    child: Option<Arc<Mutex<Child>>>,
    restarts: VecDeque<Instant>,
    log: Arc<Mutex<VecDeque<String>>>,
}

impl Default for Proc {
    fn default() -> Self {
        Proc {
            status: Status::Stopped,
            error: None,
            generation: 0,
            port: None,
            token: String::new(),
            child: None,
            restarts: VecDeque::new(),
            log: Arc::new(Mutex::new(VecDeque::new())),
        }
    }
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Stored {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    settings: Map<String, Value>,
}

pub struct AddonHost {
    app: AppHandle,
    procs: Mutex<HashMap<String, Proc>>,
    /// Serialises reads and writes of addons.json.
    state_file: Mutex<()>,
    job: Option<job::Job>,
}

/// What the Settings page shows per installed add-on (the port stays inside).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonInfo {
    id: String,
    name: String,
    version: String,
    author: String,
    description: String,
    homepage: Option<String>,
    capabilities: Vec<String>,
    warnings: Vec<String>,
    settings_schema: Vec<SettingSpec>,
    settings: Map<String, Value>,
    enabled: bool,
    status: &'static str,
    error: Option<String>,
    /// Last lines the add-on wrote to stderr.
    log: Vec<String>,
}

/// A package checked before installing, for the confirmation sheet.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddonPreview {
    #[serde(flatten)]
    manifest: Manifest,
    /// The version already installed, if this is an update.
    installed_version: Option<String>,
}

fn app_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn data_root(app: &AppHandle) -> PathBuf {
    app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn addons_dir(app: &AppHandle) -> PathBuf {
    data_root(app).join("addons")
}

fn addon_data_dir(app: &AppHandle, id: &str) -> PathBuf {
    data_root(app).join("addons-data").join(id)
}

fn state_path(app: &AppHandle) -> PathBuf {
    data_root(app).join("addons.json")
}

fn fresh_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("No random numbers available: {e}"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

fn push_log(log: &Mutex<VecDeque<String>>, line: String) {
    if let Ok(mut log) = log.lock() {
        if log.len() >= LOG_LINES {
            log.pop_front();
        }
        log.push_back(line.chars().take(500).collect());
    }
}

fn log_tail(log: &Mutex<VecDeque<String>>, lines: usize) -> Vec<String> {
    log.lock()
        .map(|log| log.iter().skip(log.len().saturating_sub(lines)).cloned().collect())
        .unwrap_or_default()
}

/// The ready line: `{"ready":true,"port":<n>,"api":<n>}`.
fn parse_ready(line: &str, api: u64) -> Result<u16, String> {
    let value: Value = serde_json::from_str(line.trim())
        .map_err(|_| "The add-on printed something other than its ready line.".to_string())?;
    if value.get("ready") != Some(&Value::Bool(true)) {
        return Err("The add-on's first line didn't say it was ready.".into());
    }
    if value.get("api").and_then(Value::as_u64) != Some(api) {
        return Err(format!("The add-on reported a different protocol version than its manifest ({api})."));
    }
    value
        .get("port")
        .and_then(Value::as_u64)
        .filter(|port| (1..=65535).contains(port))
        .map(|port| port as u16)
        .ok_or_else(|| "The add-on's ready line has no valid port.".to_string())
}

impl AddonHost {
    fn new(app: AppHandle) -> Self {
        let job = job::Job::new();
        if job.is_none() {
            eprintln!("addons: could not create a job object; add-ons may outlive a crash");
        }
        AddonHost {
            app,
            procs: Mutex::new(HashMap::new()),
            state_file: Mutex::new(()),
            job,
        }
    }

    fn changed(&self) {
        let _ = self.app.emit(EVENT, ());
    }

    // -- addons.json ----------------------------------------------------------

    fn read_state(&self) -> BTreeMap<String, Stored> {
        let _guard = self.state_file.lock();
        std::fs::read_to_string(state_path(&self.app))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn update_state(&self, change: impl FnOnce(&mut BTreeMap<String, Stored>)) -> Result<(), String> {
        let _guard = self.state_file.lock();
        let path = state_path(&self.app);
        let mut state: BTreeMap<String, Stored> = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        change(&mut state);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let json = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
        let temp = path.with_extension("json.tmp");
        std::fs::write(&temp, json).map_err(|e| format!("Could not save add-on settings: {e}"))?;
        std::fs::rename(&temp, &path).map_err(|e| format!("Could not save add-on settings: {e}"))
    }

    fn load_manifest(&self, id: &str) -> Result<Manifest, String> {
        let bytes = std::fs::read(addons_dir(&self.app).join(id).join("manifest.json"))
            .map_err(|_| "This add-on is not installed.".to_string())?;
        manifest::parse(&bytes, &app_version(&self.app))
    }

    /// The add-on's program for this PC, inside its install folder.
    fn program_path(&self, id: &str) -> Result<PathBuf, String> {
        let manifest = self.load_manifest(id)?;
        let entry = manifest
            .entry_for_platform()
            .ok_or_else(|| format!("{} has no program for this PC.", manifest.name))?;
        Ok(entry.split(['/', '\\']).fold(addons_dir(&self.app).join(id), |path, part| path.join(part)))
    }

    /// Where a running add-on can be reached, if it is running.
    pub fn target(&self, id: &str) -> Option<Target> {
        let procs = self.procs.lock().ok()?;
        let proc = procs.get(id)?;
        match (proc.status, proc.port) {
            (Status::Running, Some(port)) => Some(Target {
                port,
                token: proc.token.clone(),
            }),
            _ => None,
        }
    }

    // -- processes ------------------------------------------------------------

    fn set_failed(&self, id: &str, generation: u64, error: String) {
        if let Ok(mut procs) = self.procs.lock() {
            if let Some(proc) = procs.get_mut(id) {
                if proc.generation == generation {
                    proc.status = Status::Failed;
                    proc.error = Some(error);
                    proc.port = None;
                    proc.child = None;
                }
            }
        }
        self.changed();
    }

    /// Starts the add-on unless it is already starting or running. Blocks until it
    /// is ready (at most [`READY_TIMEOUT`]); run it off the UI thread.
    fn start(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let started = Instant::now();
        let (generation, log, token) = {
            let mut procs = self.procs.lock().map_err(|_| "Add-on state is unavailable".to_string())?;
            let proc = procs.entry(id.to_string()).or_default();
            if matches!(proc.status, Status::Starting | Status::Running) && proc.child.is_some() {
                return Ok(());
            }
            proc.generation += 1;
            proc.status = Status::Starting;
            proc.error = None;
            proc.port = None;
            proc.token = fresh_token()?;
            (proc.generation, proc.log.clone(), proc.token.clone())
        };
        self.changed();

        let result = self.spawn(id, generation, &log, &token, started);
        if let Err(error) = &result {
            self.set_failed(id, generation, error.clone());
        }
        result
    }

    fn spawn(
        self: &Arc<Self>,
        id: &str,
        generation: u64,
        log: &Arc<Mutex<VecDeque<String>>>,
        token: &str,
        started: Instant,
    ) -> Result<(), String> {
        let manifest = self.load_manifest(id)?;
        let install_dir = addons_dir(&self.app).join(id);
        let entry = manifest
            .entry_for_platform()
            .ok_or_else(|| format!("{} has no program for this PC.", manifest.name))?;
        let program = entry.split(['/', '\\']).fold(install_dir.clone(), |path, part| path.join(part));
        if !program.is_file() {
            return Err(format!("The add-on's program “{entry}” is missing. Reinstall the add-on."));
        }

        let data_dir = addon_data_dir(&self.app, id);
        std::fs::create_dir_all(&data_dir).map_err(|e| format!("Could not create the add-on's data folder: {e}"))?;
        let stored = self.read_state().remove(id).unwrap_or_default();
        let settings = Value::Object(manifest.effective_settings(Some(&stored.settings)));

        let mut command = crate::tooling::hidden_command(&program);
        command
            .current_dir(&install_dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("FREQUENCY_ADDON_ID", id)
            .env("FREQUENCY_ADDON_TOKEN", token)
            .env("FREQUENCY_ADDON_DATA", &data_dir)
            .env("FREQUENCY_ADDON_SETTINGS", settings.to_string())
            .env("FREQUENCY_LIBRARY_DIR", crate::commands::download_dir(&self.app))
            .env("FREQUENCY_VERSION", app_version(&self.app))
            .env("FREQUENCY_ADDON_API", manifest.api.to_string())
            .env_remove("FREQUENCY_YTDLP")
            .env_remove("FREQUENCY_FFMPEG");
        if let Some(path) = crate::tooling::find_installed(&self.app) {
            command.env("FREQUENCY_YTDLP", path);
        }
        if let Some(path) = crate::commands::ffmpeg_for_addons(&self.app) {
            command.env("FREQUENCY_FFMPEG", path);
        }

        let mut child = command
            .spawn()
            .map_err(|e| format!("Could not start {}: {e}", manifest.name))?;
        if let Some(job) = &self.job {
            if !job.assign(&child) {
                push_log(log, "[frequency] could not add the process to the job object".into());
            }
        }

        // stderr: kept as a short tail for the Settings page.
        if let Some(stderr) = child.stderr.take() {
            let log = log.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines() {
                    match line {
                        Ok(line) => push_log(&log, line),
                        Err(_) => break,
                    }
                }
            });
        }
        // stdout: the first line is the ready line; later output is drained.
        let (ready_tx, ready_rx) = mpsc::channel::<String>();
        if let Some(stdout) = child.stdout.take() {
            let log = log.clone();
            std::thread::spawn(move || {
                let mut first = true;
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    if first {
                        if line.trim().is_empty() {
                            continue;
                        }
                        first = false;
                        let _ = ready_tx.send(line);
                    } else {
                        push_log(&log, line);
                    }
                }
            });
        }

        let child = Arc::new(Mutex::new(child));
        if let Ok(mut procs) = self.procs.lock() {
            match procs.get_mut(id) {
                Some(proc) if proc.generation == generation => proc.child = Some(child.clone()),
                _ => {
                    kill(&child);
                    return Ok(());
                }
            }
        }

        let remaining = READY_TIMEOUT.saturating_sub(started.elapsed());
        let ready = match ready_rx.recv_timeout(remaining) {
            Ok(line) => parse_ready(&line, manifest.api),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                Err("The add-on didn't report that it was ready within 10 seconds.".to_string())
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                // Give stderr a moment to arrive before showing it.
                std::thread::sleep(Duration::from_millis(150));
                Err("The add-on stopped right after starting.".to_string())
            }
        };
        let port = match ready {
            Ok(port) => port,
            Err(error) => {
                kill(&child);
                return Err(error);
            }
        };

        {
            let mut procs = self.procs.lock().map_err(|_| "Add-on state is unavailable".to_string())?;
            match procs.get_mut(id) {
                Some(proc) if proc.generation == generation => {
                    proc.status = Status::Running;
                    proc.port = Some(port);
                }
                // Stopped while it was starting.
                _ => {
                    drop(procs);
                    kill(&child);
                    return Ok(());
                }
            }
        }
        self.changed();
        if manifest.capabilities.iter().any(|cap| cap == REMOTE_ACCESS) {
            self.tell_phone_server(id);
        }

        let host = self.clone();
        let id = id.to_string();
        std::thread::spawn(move || host.watch(&id, generation, child));
        Ok(())
    }

    /// `POST /v1/remote/phone` with the phone server's loopback URL and key, or nulls
    /// while it is off. Failures land in the add-on's log; the next change retries.
    fn tell_phone_server(&self, id: &str) {
        let Some(target) = self.target(id) else { return };
        let body = match crate::phone::local_access(&self.app) {
            Some((url, key)) => serde_json::json!({ "url": url, "key": key }),
            None => serde_json::json!({ "url": null, "key": null }),
        };
        if let Err(error) = proxy::call_json(&target, "POST", PHONE_ROUTE, Some(&body), Duration::from_secs(5)) {
            if let Ok(procs) = self.procs.lock() {
                if let Some(proc) = procs.get(id) {
                    push_log(&proc.log, format!("[frequency] could not pass on the phone server: {error}"));
                }
            }
        }
    }

    /// Waits for the process to exit and applies the restart policy.
    fn watch(self: Arc<Self>, id: &str, generation: u64, child: Arc<Mutex<Child>>) {
        loop {
            std::thread::sleep(Duration::from_millis(400));
            let exited = match child.lock() {
                Ok(mut child) => child.try_wait().map(|status| status.map(|s| s.to_string())),
                Err(_) => return,
            };
            match exited {
                Ok(None) => {
                    // Stop watching once the process was replaced or stopped on purpose.
                    let current = self
                        .procs
                        .lock()
                        .map(|procs| procs.get(id).is_some_and(|p| p.generation == generation))
                        .unwrap_or(false);
                    if !current {
                        return;
                    }
                }
                Ok(Some(code)) => return self.exited(id, generation, code),
                Err(_) => return self.exited(id, generation, "unknown status".into()),
            }
        }
    }

    fn exited(self: Arc<Self>, id: &str, generation: u64, code: String) {
        let restart = {
            let Ok(mut procs) = self.procs.lock() else { return };
            let Some(proc) = procs.get_mut(id) else { return };
            if proc.generation != generation || proc.status != Status::Running {
                return;
            }
            push_log(&proc.log, format!("[frequency] the add-on stopped unexpectedly ({code})"));
            let now = Instant::now();
            while proc.restarts.front().is_some_and(|at| now.duration_since(*at) > RESTART_WINDOW) {
                proc.restarts.pop_front();
            }
            proc.port = None;
            proc.child = None;
            if proc.restarts.len() >= MAX_RESTARTS {
                proc.status = Status::Failed;
                proc.error = Some(format!(
                    "Stopped unexpectedly {} times within 5 minutes, so Frequency gave up. Turn it off and on to try again.",
                    MAX_RESTARTS + 1
                ));
                false
            } else {
                proc.restarts.push_back(now);
                proc.status = Status::Starting;
                true
            }
        };
        self.changed();
        if restart {
            std::thread::sleep(Duration::from_secs(1));
            let still_wanted = self
                .procs
                .lock()
                .map(|procs| procs.get(id).is_some_and(|p| p.generation == generation && p.status == Status::Starting))
                .unwrap_or(false);
            if still_wanted {
                // `start` skips add-ons that look alive; this one has no child any more.
                let _ = self.start(id);
            }
        }
    }

    /// Stops the add-on: `POST /v1/shutdown`, then a kill after [`SHUTDOWN_GRACE`].
    fn stop(&self, id: &str) {
        let (child, target) = {
            let Ok(mut procs) = self.procs.lock() else { return };
            let Some(proc) = procs.get_mut(id) else { return };
            proc.generation += 1;
            proc.status = Status::Stopped;
            proc.error = None;
            proc.restarts.clear();
            let target = proc.port.map(|port| Target {
                port,
                token: proc.token.clone(),
            });
            proc.port = None;
            (proc.child.take(), target)
        };
        self.changed();
        let Some(child) = child else { return };
        if let Some(target) = target {
            let _ = proxy::call_json(&target, "POST", "/v1/shutdown", None, Duration::from_millis(800));
        }
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        while Instant::now() < deadline {
            let done = child
                .lock()
                .map(|mut child| !matches!(child.try_wait(), Ok(None)))
                .unwrap_or(true);
            if done {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        kill(&child);
    }

    /// Stops every add-on in parallel (app exit).
    pub fn stop_all(self: &Arc<Self>) {
        let ids: Vec<String> = self
            .procs
            .lock()
            .map(|procs| procs.iter().filter(|(_, p)| p.child.is_some()).map(|(id, _)| id.clone()).collect())
            .unwrap_or_default();
        let handles: Vec<_> = ids
            .into_iter()
            .map(|id| {
                let host = self.clone();
                std::thread::spawn(move || host.stop(&id))
            })
            .collect();
        for handle in handles {
            let _ = handle.join();
        }
    }

    fn start_in_background(self: &Arc<Self>, id: String) {
        let host = self.clone();
        std::thread::spawn(move || {
            if let Err(error) = host.start(&id) {
                eprintln!("addons: {id}: {error}");
            }
        });
    }

    // -- listing --------------------------------------------------------------

    fn info(&self, id: &str, manifest: Result<Manifest, String>, stored: Option<&Stored>) -> AddonInfo {
        let (status, error, log) = self
            .procs
            .lock()
            .ok()
            .and_then(|procs| {
                procs
                    .get(id)
                    .map(|p| (p.status, p.error.clone(), log_tail(&p.log, 12)))
            })
            .unwrap_or((Status::Stopped, None, Vec::new()));
        let enabled = stored.is_some_and(|s| s.enabled);
        match manifest {
            Ok(manifest) => AddonInfo {
                settings: manifest.effective_settings(stored.map(|s| &s.settings)),
                id: manifest.id,
                name: manifest.name,
                version: manifest.version,
                author: manifest.author,
                description: manifest.description,
                homepage: manifest.homepage,
                capabilities: manifest.capabilities,
                warnings: manifest.warnings,
                settings_schema: manifest.settings,
                enabled,
                status: status.label(),
                error,
                log,
            },
            Err(problem) => AddonInfo {
                id: id.to_string(),
                name: id.to_string(),
                version: String::new(),
                author: String::new(),
                description: String::new(),
                homepage: None,
                capabilities: Vec::new(),
                warnings: Vec::new(),
                settings_schema: Vec::new(),
                settings: Map::new(),
                enabled,
                status: Status::Failed.label(),
                error: Some(problem),
                log,
            },
        }
    }

    fn list(&self) -> Vec<AddonInfo> {
        let state = self.read_state();
        package::installed_dirs(&addons_dir(&self.app))
            .into_iter()
            .map(|(id, _)| {
                let manifest = self.load_manifest(&id);
                self.info(&id, manifest, state.get(&id))
            })
            .collect()
    }

    fn one(&self, id: &str) -> Result<AddonInfo, String> {
        let manifest = self.load_manifest(id)?;
        let state = self.read_state();
        Ok(self.info(id, Ok(manifest), state.get(id)))
    }
}

const LEGACY_REMOTE_MESSAGE: &str =
    "Remote access is built into Frequency now (Settings › Listen on your phone › Phone app), so this add-on isn't needed any more. You can remove it.";

/// The first-party Remote access add-on, replaced by the built-in feature.
fn is_legacy_remote(id: &str, manifest: &Manifest) -> bool {
    id == LEGACY_REMOTE && manifest.capabilities.iter().any(|cap| cap == REMOTE_ACCESS)
}

/// What the 0.7.0 migration needs to know about the old Remote access add-on, read
/// straight from disk (it runs before the add-on host starts anything).
pub struct LegacyRemote {
    /// Installed, with the `remote-access` capability.
    pub installed: bool,
    /// Switched on in addons.json.
    pub enabled: bool,
    /// Its data folder (`addons-data/remote/`), where its iroh key and pairing secret live.
    pub data_dir: PathBuf,
}

pub fn legacy_remote(app: &AppHandle) -> LegacyRemote {
    let manifest = std::fs::read(addons_dir(app).join(LEGACY_REMOTE).join("manifest.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let installed = manifest
        .as_ref()
        .and_then(|value| value.get("capabilities"))
        .and_then(Value::as_array)
        .is_some_and(|caps| caps.iter().any(|cap| cap.as_str() == Some(REMOTE_ACCESS)));
    let enabled = std::fs::read_to_string(state_path(app))
        .ok()
        .and_then(|text| serde_json::from_str::<BTreeMap<String, Stored>>(&text).ok())
        .and_then(|state| state.get(LEGACY_REMOTE).map(|stored| stored.enabled))
        .unwrap_or(false);
    LegacyRemote {
        installed,
        enabled,
        data_dir: addon_data_dir(app, LEGACY_REMOTE),
    }
}

/// Switches the old Remote access add-on off in addons.json (its files stay).
pub fn disable_legacy_remote(app: &AppHandle) -> Result<(), String> {
    let path = state_path(app);
    let mut state: BTreeMap<String, Stored> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    match state.get_mut(LEGACY_REMOTE) {
        Some(entry) if entry.enabled => entry.enabled = false,
        _ => return Ok(()),
    }
    let json = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, json).map_err(|e| format!("Could not save add-on settings: {e}"))?;
    std::fs::rename(&temp, &path).map_err(|e| format!("Could not save add-on settings: {e}"))
}

fn kill(child: &Arc<Mutex<Child>>) {
    if let Ok(mut child) = child.lock() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn host(app: &AppHandle) -> Arc<AddonHost> {
    app.state::<Arc<AddonHost>>().inner().clone()
}

fn check_id(id: &str) -> Result<(), String> {
    if manifest::valid_id(id) {
        Ok(())
    } else {
        Err("That is not a valid add-on id.".into())
    }
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

// -- lifecycle hooks ------------------------------------------------------------

/// Manages the host and starts every enabled add-on in the background.
pub fn init(app: &AppHandle) {
    let host = Arc::new(AddonHost::new(app.clone()));
    app.manage(host.clone());
    let dir = addons_dir(app);
    package::clean_leftovers(&dir);
    let state = host.read_state();
    for (id, _) in package::installed_dirs(&dir) {
        if !state.get(&id).is_some_and(|stored| stored.enabled) {
            continue;
        }
        if host.load_manifest(&id).is_ok_and(|manifest| is_legacy_remote(&id, &manifest)) {
            continue;
        }
        host.start_in_background(id);
    }
}

/// App exit: stop add-ons politely (the job object covers crashes).
pub fn shutdown(app: &AppHandle) {
    if let Some(host) = app.try_state::<Arc<AddonHost>>() {
        host.inner().clone().stop_all();
    }
}

/// The library folder changed: running add-ons restart to see the new one.
pub fn library_changed(app: &AppHandle) {
    let Some(host) = app.try_state::<Arc<AddonHost>>() else { return };
    let host = host.inner().clone();
    std::thread::spawn(move || {
        let running: Vec<String> = host
            .procs
            .lock()
            .map(|procs| {
                procs
                    .iter()
                    .filter(|(_, p)| matches!(p.status, Status::Running | Status::Starting))
                    .map(|(id, _)| id.clone())
                    .collect()
            })
            .unwrap_or_default();
        for id in running {
            host.stop(&id);
            host.start_in_background(id);
        }
    });
}

/// Running add-ons that offer `capability`, in id order (for the phone server).
pub fn running_with_capability(app: &AppHandle, capability: &str) -> Vec<String> {
    let Some(host) = app.try_state::<Arc<AddonHost>>() else { return Vec::new() };
    let mut running: Vec<String> = host
        .procs
        .lock()
        .map(|procs| {
            procs
                .iter()
                .filter(|(_, p)| p.status == Status::Running)
                .map(|(id, _)| id.clone())
                .collect()
        })
        .unwrap_or_default();
    running.retain(|id| {
        host.load_manifest(id)
            .is_ok_and(|manifest| manifest.capabilities.iter().any(|cap| cap == capability))
    });
    running.sort();
    running
}

/// The phone server was switched on or off, or got a new key: running add-ons with
/// `remote-access` hear about it (in the background; they are local HTTP calls).
pub fn phone_changed(app: &AppHandle) {
    let Some(host) = app.try_state::<Arc<AddonHost>>() else { return };
    let host = host.inner().clone();
    let app = app.clone();
    std::thread::spawn(move || {
        for id in running_with_capability(&app, REMOTE_ACCESS) {
            host.tell_phone_server(&id);
        }
    });
}

/// A JSON `GET` to a running add-on from Rust code (same rules as `addons_call`).
pub fn get_json(app: &AppHandle, id: &str, path: &str, timeout: Duration) -> Result<Value, String> {
    if !manifest::valid_id(id) || !proxy::valid_api_path(path) {
        return Err("Unknown add-on route.".into());
    }
    let host = app.try_state::<Arc<AddonHost>>().ok_or("Add-ons are not ready yet.")?;
    let target = host.target(id).ok_or("This add-on is not running.")?;
    proxy::call_json(&target, "GET", path, None, timeout)
}

/// Media from a running add-on (shared by the `addon://` protocol and the phone).
pub fn fetch_media(app: &AppHandle, id: &str, path: &str, range: Option<&str>) -> proxy::Media {
    if !manifest::valid_id(id) {
        return proxy::Media::error(404, "Unknown add-on.");
    }
    let Some(host) = app.try_state::<Arc<AddonHost>>() else {
        return proxy::Media::error(503, "Add-ons are not ready yet.");
    };
    match host.target(id) {
        Some(target) => proxy::get_media(&target, path, range),
        None => proxy::Media::error(503, "This add-on is not running."),
    }
}

/// `http://addon.localhost/<id>/v1/...` (Windows) / `addon://localhost/<id>/v1/...`.
pub fn protocol(app: &AppHandle, request: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{Method, Response};

    let origin = request
        .headers()
        .get("Origin")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let finish = |builder: tauri::http::response::Builder, body: Vec<u8>| {
        let mut builder = builder
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", "sandbox; default-src 'none'")
            .header("Cache-Control", "no-store")
            .header("Content-Length", body.len().to_string());
        if let Some(origin) = &origin {
            builder = builder
                .header("Access-Control-Allow-Origin", origin.as_str())
                .header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
                .header("Vary", "Origin");
        }
        builder.body(body).unwrap_or_default()
    };

    if request.method() == Method::OPTIONS {
        return finish(
            Response::builder()
                .status(204)
                .header("Access-Control-Allow-Methods", "GET, HEAD")
                .header("Access-Control-Allow-Headers", "Range"),
            Vec::new(),
        );
    }
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return finish(Response::builder().status(405), b"Only GET".to_vec());
    }

    let uri = request.uri();
    let raw = uri.path().trim_start_matches('/');
    let (id, rest) = raw.split_once('/').unwrap_or((raw, ""));
    let mut path = format!("/{rest}");
    if let Some(query) = uri.query() {
        path.push('?');
        path.push_str(query);
    }
    let range = request
        .headers()
        .get("Range")
        .and_then(|value| value.to_str().ok());
    let media = fetch_media(app, id, &path, range);

    let mut builder = Response::builder().status(media.status);
    for (name, value) in &media.headers {
        builder = builder.header(*name, value.as_str());
    }
    let body = if request.method() == Method::HEAD { Vec::new() } else { media.body };
    finish(builder, body)
}

// -- commands -------------------------------------------------------------------

#[tauri::command]
pub async fn addons_list(app: AppHandle) -> Result<Vec<AddonInfo>, String> {
    blocking(move || Ok(host(&app).list())).await
}

/// Reads and checks a package for the confirmation sheet; installs nothing.
#[tauri::command]
pub async fn addons_inspect(app: AppHandle, zip_path: String) -> Result<AddonPreview, String> {
    blocking(move || {
        let manifest = package::inspect(Path::new(&zip_path), &app_version(&app))?;
        let installed_version = host(&app).load_manifest(&manifest.id).ok().map(|m| m.version);
        Ok(AddonPreview {
            manifest,
            installed_version,
        })
    })
    .await
}

/// Installs (or updates) a package and returns its manifest. A new add-on starts
/// enabled (the user just confirmed it); an update keeps its on/off state and data.
#[tauri::command]
pub async fn addons_install(app: AppHandle, zip_path: String, expected_id: Option<String>) -> Result<Manifest, String> {
    blocking(move || {
        let host = host(&app);
        let preview = package::inspect(Path::new(&zip_path), &app_version(&app))?;
        if let Some(expected) = &expected_id {
            if expected != &preview.id {
                return Err("The add-on file changed since you opened it. Choose it again.".into());
            }
        }
        let update = addons_dir(&app).join(&preview.id).join("manifest.json").is_file();
        // Windows can't replace the files of a running program.
        host.stop(&preview.id);
        let manifest = package::install(Path::new(&zip_path), &addons_dir(&app), &app_version(&app), Some(&preview.id))?;
        let legacy = is_legacy_remote(&manifest.id, &manifest);
        let mut enabled = true;
        host.update_state(|state| {
            // Settings kept from an earlier removal stay; a fresh install is switched on.
            let entry = state.entry(manifest.id.clone()).or_default();
            if !update {
                entry.enabled = true;
            }
            // The old Remote access add-on would fight the built-in one over the same id.
            if legacy {
                entry.enabled = false;
            }
            enabled = entry.enabled;
        })?;
        if enabled {
            host.start_in_background(manifest.id.clone());
        }
        // Direct phone connections need an inbound firewall rule: ask Windows once, now
        // (one UAC prompt), in the background. Settings offers it again if declined.
        if !legacy && manifest.capabilities.iter().any(|cap| cap == REMOTE_ACCESS) {
            if let Ok(program) = host.program_path(&manifest.id) {
                let id = manifest.id.clone();
                std::thread::spawn(move || {
                    if firewall::status(&program) == firewall::FirewallStatus::Blocked {
                        if let Err(error) = firewall::allow(&firewall::addon_rule(&id), &program) {
                            eprintln!("addons: firewall for {id}: {error}");
                        }
                    }
                });
            }
        }
        host.changed();
        Ok(manifest)
    })
    .await
}

/// Whether Windows lets direct connections reach a `remote-access` add-on.
#[tauri::command]
pub async fn addons_firewall_status(app: AppHandle, id: String) -> Result<firewall::FirewallStatus, String> {
    check_id(&id)?;
    blocking(move || {
        let host = host(&app);
        let program = remote_access_program(&host, &id)?;
        Ok(firewall::status(&program))
    })
    .await
}

/// Asks Windows (UAC prompt) for the add-on's inbound UDP rule, then reports again.
#[tauri::command]
pub async fn addons_firewall_allow(app: AppHandle, id: String) -> Result<firewall::FirewallStatus, String> {
    check_id(&id)?;
    blocking(move || {
        let host = host(&app);
        let program = remote_access_program(&host, &id)?;
        firewall::allow(&firewall::addon_rule(&id), &program)?;
        Ok(firewall::status(&program))
    })
    .await
}

/// Firewall rules are only for add-ons that declare `remote-access`.
fn remote_access_program(host: &Arc<AddonHost>, id: &str) -> Result<PathBuf, String> {
    let manifest = host.load_manifest(id)?;
    if !manifest.capabilities.iter().any(|cap| cap == REMOTE_ACCESS) {
        return Err("This add-on doesn't take direct connections.".into());
    }
    host.program_path(id)
}

#[tauri::command]
pub async fn addons_set_enabled(app: AppHandle, id: String, enabled: bool) -> Result<AddonInfo, String> {
    check_id(&id)?;
    blocking(move || {
        let host = host(&app);
        let manifest = host.load_manifest(&id)?;
        if enabled && is_legacy_remote(&id, &manifest) {
            return Err(LEGACY_REMOTE_MESSAGE.into());
        }
        host.update_state(|state| state.entry(id.clone()).or_default().enabled = enabled)?;
        if enabled {
            // Waits for the ready line, so the answer already says running or failed.
            let _ = host.start(&id);
        } else {
            host.stop(&id);
        }
        host.one(&id)
    })
    .await
}

#[tauri::command]
pub async fn addons_remove(app: AppHandle, id: String, keep_data: bool) -> Result<(), String> {
    check_id(&id)?;
    blocking(move || {
        let host = host(&app);
        host.stop(&id);
        let dir = addons_dir(&app).join(&id);
        if dir.exists() {
            // Move aside first so a half-deleted folder never looks installed.
            let trash = addons_dir(&app).join(format!(".old-{id}-removed"));
            let _ = std::fs::remove_dir_all(&trash);
            std::fs::rename(&dir, &trash).map_err(|e| format!("Could not remove the add-on: {e}"))?;
            let _ = std::fs::remove_dir_all(&trash);
        }
        if keep_data {
            host.update_state(|state| {
                if let Some(entry) = state.get_mut(&id) {
                    entry.enabled = false;
                }
            })?;
        } else {
            let data = addon_data_dir(&app, &id);
            if data.exists() {
                std::fs::remove_dir_all(&data).map_err(|e| format!("Could not delete the add-on's data: {e}"))?;
            }
            host.update_state(|state| {
                state.remove(&id);
            })?;
        }
        if let Ok(mut procs) = host.procs.lock() {
            procs.remove(&id);
        }
        host.changed();
        Ok(())
    })
    .await
}

/// Saves settings (checked against the manifest) and sends the full set to a
/// running add-on with `POST /v1/settings`.
#[tauri::command]
pub async fn addons_set_settings(app: AppHandle, id: String, settings: Map<String, Value>) -> Result<AddonInfo, String> {
    check_id(&id)?;
    blocking(move || {
        let host = host(&app);
        let manifest = host.load_manifest(&id)?;
        let full = manifest.check_settings(&settings)?;
        host.update_state(|state| state.entry(id.clone()).or_default().settings = full.clone())?;
        if let Some(target) = host.target(&id) {
            proxy::call_json(&target, "POST", "/v1/settings", Some(&Value::Object(full)), Duration::from_secs(10))
                .map_err(|e| format!("Saved, but the add-on didn't take the new settings: {e}"))?;
        }
        host.changed();
        host.one(&id)
    })
    .await
}

/// A JSON call to a running add-on, for capability UIs.
#[tauri::command]
pub async fn addons_call(
    app: AppHandle,
    id: String,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    check_id(&id)?;
    let method = method.to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
        return Err("Unsupported method.".into());
    }
    if !proxy::valid_api_path(&path) {
        return Err("Add-on paths start with /v1/ and stay below it.".into());
    }
    let route = path.split('?').next().unwrap_or("");
    if route == "/v1/shutdown" || route == "/v1/settings" || route == PHONE_ROUTE {
        return Err("Use the add-on switch and settings for that.".into());
    }
    blocking(move || {
        let target = host(&app).target(&id).ok_or("This add-on is not running.")?;
        let body = if method == "GET" { None } else { body };
        proxy::call_json(&target, &method, &path, body.as_ref(), Duration::from_secs(120))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_ready_line() {
        assert_eq!(parse_ready(r#"{"ready":true,"port":4321,"api":1}"#, 1), Ok(4321));
        assert!(parse_ready(r#"{"ready":false,"port":4321,"api":1}"#, 1).is_err());
        assert!(parse_ready(r#"{"ready":true,"port":0,"api":1}"#, 1).is_err());
        assert!(parse_ready(r#"{"ready":true,"port":70000,"api":1}"#, 1).is_err());
        assert!(parse_ready(r#"{"ready":true,"port":4321,"api":2}"#, 1).is_err());
        assert!(parse_ready("listening on 4321", 1).is_err());
    }
}

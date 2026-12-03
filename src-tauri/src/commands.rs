//! The `#[tauri::command]` surface: environment probing, metadata lookup,
//! starting/canceling downloads and file operations.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::jobs::{self, JobMap, JobProgress, JobStarted, Mode};
use crate::tooling::{self, Flags, ToolInfo};
use crate::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvInfo {
    pub yt_dlp: Option<ToolInfo>,
    pub ffmpeg: Option<String>,
    pub download_dir: String,
    pub platform: String,
}

/// One downloaded file as the UI library sees it.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryItem {
    pub id: String,
    pub path: String,
    pub title: String,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default)]
    pub added_at: u64,
    /// Source link, so a library.json on its own can re-download everything.
    #[serde(default)]
    pub url: Option<String>,
    /// Channel page, used to fetch the artist picture.
    #[serde(default)]
    pub channel_url: Option<String>,
    /// Free-form labels such as "podcast" or "coding".
    #[serde(default)]
    pub tags: Vec<String>,
}

/// A user-made playlist. `paths` are absolute while in memory, relative on disk.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub paths: Vec<String>,
}

/// Everything persisted next to the media files, so the folder can be copied as-is.
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDoc {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub items: Vec<LibraryItem>,
    #[serde(default)]
    pub playlists: Vec<Playlist>,
}

pub(crate) fn download_dir(app: &AppHandle) -> PathBuf {
    app.state::<AppState>()
        .download_dir
        .lock()
        .map(|dir| dir.clone())
        .unwrap_or_default()
}

/// Browser context captured by the extension: Cloudflare clears its challenge
/// based on the cookie + user agent + referer combination.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct StreamHeaders {
    #[serde(default)]
    pub referer: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub user_agent: Option<String>,
    #[serde(default)]
    pub cookie: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Folder that owns library.json, artists.json and the media files.
    #[serde(default)]
    pub media_dir: Option<String>,
    /// Where the app would put things if nothing was chosen.
    #[serde(default)]
    pub default_media_dir: String,
    /// Extra folders indexed alongside the media folder (local or SMB/UNC).
    #[serde(default)]
    pub sources: Vec<String>,
    /// "Listen on your phone": the LAN server runs (and starts with the app).
    #[serde(default)]
    pub phone_enabled: bool,
    /// "Phone app (anywhere)": the built-in remote access (phone/remote/) runs and
    /// starts with the app.
    #[serde(default)]
    pub remote_enabled: bool,
    /// Windows Firewall was asked once for Frequency's own rule (first switch-on).
    #[serde(default)]
    pub remote_firewall_asked: bool,
    /// Show "Remote access is now built in" once: the old add-on was switched off.
    #[serde(default)]
    pub remote_notice: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub path: String,
    pub available: bool,
    pub files: usize,
}

/// Where the per-source index files live (outside the media folder, so a
/// read-only share is never written to).
fn index_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("sources")
}

fn write_index(app: &AppHandle, source: &str, items: &[crate::sources::ScannedFile]) {
    let dir = index_dir(app);
    let _ = std::fs::create_dir_all(&dir);
    let index = crate::sources::SourceIndex {
        version: 1,
        source: source.to_string(),
        scanned_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|time| time.as_secs())
            .unwrap_or_default(),
        items: items.to_vec(),
    };
    if let Ok(json) = serde_json::to_string_pretty(&index) {
        let _ = std::fs::write(crate::sources::index_path(&dir, source), json);
    }
}

/// Everything already known from the per-source index files. Entries whose file
/// disappeared are pruned here, so a deleted track cannot come back as "missing".
#[tauri::command]
pub fn load_source_index(app: AppHandle) -> Vec<crate::sources::ScannedFile> {
    let dir = index_dir(&app);
    let mut all = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let Ok(text) = std::fs::read_to_string(entry.path()) else {
                continue;
            };
            let Ok(mut index) = serde_json::from_str::<crate::sources::SourceIndex>(&text) else {
                continue;
            };

            let before = index.items.len();
            index
                .items
                .retain(|item| Path::new(&item.path).is_file());
            if index.items.len() != before {
                if let Ok(json) = serde_json::to_string_pretty(&index) {
                    let _ = std::fs::write(entry.path(), json);
                }
            }

            all.extend(index.items);
        }
    }
    all
}

/// Indexes every folder the user added, plus the media folder itself, and
/// refreshes each source's own index file.
fn ffprobe_seconds(ffmpeg: &std::path::Path, media: &std::path::Path) -> Option<f64> {
    let probe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let output = std::process::Command::new(probe)
        .args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"])
        .arg(media)
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<f64>()
        .ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertedFile {
    pub path: String,
    pub size: u64,
}

/// Extracts the audio of a local video into an MP3 next to it — no download.
#[tauri::command]
pub async fn convert_to_mp3(
    app: AppHandle,
    path: String,
    quality: Option<String>,
) -> Result<ConvertedFile, String> {
    let snap = snapshot(&app);
    let ffmpeg = snap
        .ffmpeg
        .clone()
        .ok_or_else(|| "ffmpeg is not available yet.".to_string())?;

    let source = PathBuf::from(&path);
    if !source.is_file() {
        return Err("That file is not on disk any more.".to_string());
    }

    let bitrate = match quality.as_deref() {
        Some("192") => "192k",
        Some("128") => "128k",
        _ => "320k",
    }
    .to_string();

    let target = source.with_extension("mp3");
    if target.is_file() {
        let size = std::fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0);
        return Ok(ConvertedFile {
            path: target.to_string_lossy().to_string(),
            size,
        });
    }

    let input = source.clone();
    let output = target.clone();
    let handle = app.clone();
    let report_path = path.clone();

    tauri::async_runtime::spawn_blocking(move || {
        // Length of the source, so progress can be a percentage.
        let total = ffprobe_seconds(&ffmpeg, &input).unwrap_or(0.0);

        let mut child = crate::tooling::hidden_command(&ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .arg("-i")
            .arg(&input)
            .args(["-vn", "-c:a", "libmp3lame", "-b:a", &bitrate])
            .args(["-progress", "pipe:1", "-nostats"])
            .arg(&output)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("Could not start ffmpeg: {e}"))?;

        if let Some(stdout) = child.stdout.take() {
            use std::io::BufRead;
            for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
                let Some(value) = line.strip_prefix("out_time_ms=") else {
                    continue;
                };
                let Ok(micros) = value.trim().parse::<f64>() else {
                    continue;
                };
                let percent = if total > 0.0 {
                    ((micros / 1_000_000.0) / total * 100.0).min(100.0) as f32
                } else {
                    0.0
                };
                let _ = tauri::Emitter::emit(
                    &handle,
                    "convert://progress",
                    serde_json::json!({ "path": report_path, "percent": percent }),
                );
            }
        }

        let status = child.wait().map_err(|e| e.to_string())?;

        if !status.success() {
            let _ = std::fs::remove_file(&output);
            return Err("Conversion failed.".to_string());
        }

        let size = std::fs::metadata(&output).map(|meta| meta.len()).unwrap_or(0);
        Ok(ConvertedFile {
            path: output.to_string_lossy().to_string(),
            size,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Forgets a path in every per-source index, so a deleted track is not
/// re-indexed on the next launch and cannot reappear as "missing".
#[tauri::command]
pub fn forget_indexed(app: AppHandle, path: String) -> Result<(), String> {
    let dir = index_dir(&app);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(());
    };

    let target = path.to_lowercase();
    for entry in entries.flatten() {
        let Ok(text) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        let Ok(mut index) = serde_json::from_str::<crate::sources::SourceIndex>(&text) else {
            continue;
        };
        let before = index.items.len();
        index
            .items
            .retain(|item| item.path.to_lowercase() != target);
        if index.items.len() == before {
            continue;
        }
        if let Ok(json) = serde_json::to_string_pretty(&index) {
            let _ = std::fs::write(entry.path(), json);
        }
    }
    Ok(())
}

/// Where embedded covers of indexed files are cached (app cache dir, `covers/`).
pub fn covers_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_cache_dir().ok().map(|dir| dir.join("covers"))
}

#[tauri::command]
pub async fn scan_sources(app: AppHandle) -> Result<Vec<crate::sources::ScannedFile>, String> {
    let settings = read_settings(&app);
    let mut roots: Vec<PathBuf> = vec![download_dir(&app)];
    for source in settings.sources {
        roots.push(PathBuf::from(source));
    }
    // Embedded covers of indexed files (see media_meta.rs); served via the asset scope.
    let covers = covers_dir(&app);
    // What the last scans stored: unchanged files reuse their tags and cover.
    let known: crate::sources::Known = load_source_index(app.clone())
        .into_iter()
        .map(|item| (item.path.to_lowercase(), item))
        .collect();

    let scanned = tauri::async_runtime::spawn_blocking(move || {
        roots
            .into_iter()
            .filter(|root| crate::sources::is_available(root))
            .map(|root| {
                let items = crate::sources::scan(&root, 4, covers.as_deref(), &known);
                (root.to_string_lossy().to_string(), items)
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| e.to_string())?;

    let mut all = Vec::new();
    for (source, items) in scanned {
        write_index(&app, &source, &items);
        all.extend(items);
    }
    Ok(all)
}

/// Availability + file count per source, for the settings list.
#[tauri::command]
pub fn source_info(app: AppHandle) -> Vec<SourceInfo> {
    let settings = read_settings(&app);
    let mut paths: Vec<String> = settings.sources;
    let own = download_dir(&app).to_string_lossy().to_string();
    if !paths.contains(&own) {
        paths.insert(0, own);
    }

    paths
        .into_iter()
        .map(|path| {
            let target = PathBuf::from(&path);
            let available = crate::sources::is_available(&target);
            let files = if available {
                crate::sources::scan(&target, 4, None, &crate::sources::Known::new()).len()
            } else {
                0
            };
            SourceInfo {
                path,
                available,
                files,
            }
        })
        .collect()
}

#[tauri::command]
pub fn add_source(app: AppHandle, path: String) -> Result<Settings, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("Pick a folder first.".to_string());
    }
    if !PathBuf::from(&trimmed).is_dir() {
        return Err("That folder is not reachable right now.".to_string());
    }

    let mut settings = read_settings(&app);
    if !settings.sources.iter().any(|entry| entry == &trimmed) {
        settings.sources.push(trimmed.clone());
    }
    write_settings(&app, &settings)?;

    // Remote folders are outside the default scope, so playback needs this.
    let _ = app
        .asset_protocol_scope()
        .allow_directory(Path::new(&trimmed), true);

    Ok(settings)
}

#[tauri::command]
pub fn remove_source(app: AppHandle, path: String) -> Result<Settings, String> {
    let mut settings = read_settings(&app);
    settings.sources.retain(|entry| entry != &path);
    write_settings(&app, &settings)?;
    Ok(settings)
}

pub(crate) fn write_settings(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let file = settings_file(app);
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(&file, json).map_err(|e| format!("Could not save settings: {e}"))
}

fn settings_file(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("settings.json")
}

pub(crate) fn read_settings(app: &AppHandle) -> Settings {
    let default_media_dir = app
        .path()
        .download_dir()
        .map(|dir| dir.join("Frequency").to_string_lossy().to_string())
        .unwrap_or_default();
    let mut settings = std::fs::read_to_string(settings_file(app))
        .ok()
        .and_then(|text| serde_json::from_str::<Settings>(&text).ok())
        .unwrap_or_default();
    settings.default_media_dir = default_media_dir;
    settings
}

/// Brings an existing library.json into the current media folder.
#[tauri::command]
pub fn import_library(app: AppHandle, file: String) -> Result<usize, String> {
    let text = std::fs::read_to_string(&file)
        .map_err(|e| format!("Could not read that file: {e}"))?;
    let mut doc: LibraryDoc = serde_json::from_str(&text)
        .map_err(|_| "That file is not a Frequency library.json".to_string())?;

    let base = download_dir(&app);
    std::fs::create_dir_all(&base).ok();
    for item in &mut doc.items {
        item.path = to_stored(&base, &item.path);
    }
    for playlist in &mut doc.playlists {
        playlist.paths = playlist
            .paths
            .iter()
            .map(|path| to_stored(&base, path))
            .collect();
    }

    let count = doc.items.len();
    let json = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    std::fs::write(base.join("library.json"), json)
        .map_err(|e| format!("Could not save the library: {e}"))?;
    Ok(count)
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Settings {
    read_settings(&app)
}

/// Points the app at a new library folder and keeps the asset scope in sync.
#[tauri::command]
pub fn set_media_dir(app: AppHandle, path: String) -> Result<Settings, String> {
    let target = PathBuf::from(path.trim());
    if target.as_os_str().is_empty() {
        return Err("Pick a folder first.".to_string());
    }
    std::fs::create_dir_all(&target)
        .map_err(|e| format!("Could not use that folder: {e}"))?;

    let mut settings = read_settings(&app);
    settings.media_dir = Some(target.to_string_lossy().to_string());

    let file = settings_file(&app);
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&file, json).map_err(|e| format!("Could not save settings: {e}"))?;

    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut dir) = state.download_dir.lock() {
            *dir = target.clone();
        }
    }
    let _ = app
        .asset_protocol_scope()
        .allow_directory(&target, true);
    crate::addons::library_changed(&app);

    Ok(settings)
}

fn legacy_library_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("library.json"))
}

/// A title without the ` [<video id>]` our file names carry (`Title [p00EF6_b5pI]` → `Title`).
/// Only an 11-character YouTube id in brackets at the very end is removed.
pub fn clean_title(title: &str) -> String {
    let trimmed = title.trim_end();
    if let Some(start) = trimmed.rfind(" [") {
        let tail = &trimmed[start + 2..];
        if let Some(id) = tail.strip_suffix(']') {
            if id.len() == 11 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                let cleaned = trimmed[..start].trim_end();
                if !cleaned.is_empty() {
                    return cleaned.to_string();
                }
            }
        }
    }
    trimmed.to_string()
}

/// Falls back to the YouTube id that our filename template embeds (`… [<id>].ext`).
fn guess_url(path: &str) -> Option<String> {
    let stem = Path::new(path).file_stem()?.to_string_lossy().to_string();
    let start = stem.rfind('[')?;
    let end = stem.rfind(']')?;
    if end <= start + 1 {
        return None;
    }
    let id = &stem[start + 1..end];
    let valid = id.len() == 11
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if valid {
        Some(format!("https://www.youtube.com/watch?v={id}"))
    } else {
        None
    }
}

/// A playlist entry that is an item a `link-player` add-on streams
/// (`addon:<add-on id>:<item id>`), not a file. Such entries are kept as they are,
/// whether or not the add-on is installed or running.
pub(crate) fn is_addon_ref(path: &str) -> bool {
    path.starts_with("addon:")
}

/// Absolute path of a stored entry; `addon:` refs stay as they are.
fn to_absolute(base: &Path, path: &str) -> String {
    if is_addon_ref(path) {
        path.to_string()
    } else {
        base.join(path).to_string_lossy().to_string()
    }
}

/// Paths are stored relative to the media folder so the folder is portable.
pub(crate) fn to_stored(base: &Path, path: &str) -> String {
    if is_addon_ref(path) {
        return path.to_string();
    }
    let target = Path::new(path);
    match target.strip_prefix(base) {
        Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
        Err(_) => path.to_string(),
    }
}

/// Reads the index that lives beside the media, resolving paths to absolute.
#[tauri::command]
pub fn load_library(app: AppHandle) -> Result<LibraryDoc, String> {
    let (doc, pruned) = read_library(&app);
    if pruned {
        let base = download_dir(&app);
        let mut stored = LibraryDoc {
            version: doc.version,
            items: doc.items.clone(),
            playlists: doc.playlists.clone(),
        };
        for item in &mut stored.items {
            item.path = to_stored(&base, &item.path);
        }
        for playlist in &mut stored.playlists {
            playlist.paths = playlist.paths.iter().map(|path| to_stored(&base, path)).collect();
        }
        if let Ok(json) = serde_json::to_string_pretty(&stored) {
            let _ = std::fs::write(base.join("library.json"), json);
        }
    }
    Ok(doc)
}

/// The library with absolute paths and only files that exist, without writing
/// anything back. The flag says whether entries were dropped for missing files.
/// Shared with the phone server (phone/server.rs), which only ever reads.
pub(crate) fn read_library(app: &AppHandle) -> (LibraryDoc, bool) {
    let base = download_dir(app);
    let doc_path = base.join("library.json");

    let mut doc: LibraryDoc = std::fs::read_to_string(&doc_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    doc.version = 1;

    // One-time migration from the old app-data index (absolute paths).
    if doc.items.is_empty() {
        if let Some(legacy) = legacy_library_file(app) {
            if let Ok(raw) = std::fs::read_to_string(&legacy) {
                if let Ok(items) = serde_json::from_str::<Vec<LibraryItem>>(&raw) {
                    doc.items = items;
                }
            }
        }
    }

    for item in &mut doc.items {
        item.path = base.join(&item.path).to_string_lossy().to_string();
    }
    for playlist in &mut doc.playlists {
        playlist.paths = playlist.paths.iter().map(|path| to_absolute(&base, path)).collect();
    }

    for item in &mut doc.items {
        if item.url.is_none() {
            item.url = guess_url(&item.path);
        }
        item.size = std::fs::metadata(&item.path).ok().map(|meta| meta.len());
        // Older entries took their title from the file name, video id included.
        item.title = clean_title(&item.title);
    }
    // Entries whose file is gone are dropped: deleting a track must stay deleted
    // instead of resurfacing as a "missing" row. Remote sources come back on scan.
    let before = doc.items.len();
    doc.items.retain(|item| Path::new(&item.path).is_file());
    let pruned = doc.items.len() != before;

    let existing: std::collections::HashSet<String> =
        doc.items.iter().map(|item| item.path.clone()).collect();
    doc.playlists.retain(|playlist| !playlist.name.trim().is_empty());
    for playlist in &mut doc.playlists {
        playlist.paths.retain(|path| existing.contains(path) || is_addon_ref(path));
    }
    doc.items.sort_by(|a, b| b.added_at.cmp(&a.added_at));

    (doc, pruned)
}

#[tauri::command]
pub fn save_library(
    app: AppHandle,
    items: Vec<LibraryItem>,
    playlists: Vec<Playlist>,
) -> Result<(), String> {
    let base = download_dir(&app);
    std::fs::create_dir_all(&base).ok();

    let mut doc = LibraryDoc {
        version: 1,
        items,
        playlists,
    };
    for item in &mut doc.items {
        item.path = to_stored(&base, &item.path);
    }
    for playlist in &mut doc.playlists {
        playlist.paths = playlist
            .paths
            .iter()
            .map(|path| to_stored(&base, path))
            .collect();
    }

    let json = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;

    // Write to a temp file and rename over the real one, so a crash mid-write
    // cannot leave a truncated library, and keep one generation as a backup.
    let target = base.join("library.json");
    let temp = base.join("library.json.tmp");
    std::fs::write(&temp, json).map_err(|e| format!("Could not save the library: {e}"))?;
    if target.is_file() {
        std::fs::copy(&target, base.join("library.json.bak")).ok();
    }
    std::fs::rename(&temp, &target).map_err(|e| format!("Could not save the library: {e}"))
}
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Artist {
    pub name: String,
    #[serde(default)]
    pub channel_url: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
    /// Local copy inside `<media>/artists`, so avatars load from disk.
    #[serde(default)]
    pub avatar_path: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
}

/// Artist records live in `artists.json` next to the media, so pictures and
/// channel links travel with the folder.
#[tauri::command]
pub fn load_artists(app: AppHandle) -> Result<Vec<Artist>, String> {
    let file = download_dir(&app).join("artists.json");
    if !file.is_file() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(&file)
        .map_err(|e| format!("Could not read the artist list: {e}"))?;
    let base = download_dir(&app);
    let mut artists = serde_json::from_str::<Vec<Artist>>(&text).unwrap_or_default();
    for artist in &mut artists {
        if let Some(path) = artist.avatar_path.take() {
            artist.avatar_path = Some(if Path::new(&path).is_absolute() {
                path
            } else {
                base.join(&path).to_string_lossy().to_string()
            });
        }
    }
    Ok(artists)
}

#[tauri::command]
pub fn save_artists(app: AppHandle, artists: Vec<Artist>) -> Result<(), String> {
    let base = download_dir(&app);
    std::fs::create_dir_all(&base).ok();
    let mut artists = artists;
    for artist in &mut artists {
        if let Some(path) = artist.avatar_path.take() {
            artist.avatar_path = Some(to_stored(&base, &path));
        }
    }
    let json = serde_json::to_string_pretty(&artists).map_err(|e| e.to_string())?;
    let target = base.join("artists.json");
    let temp = base.join("artists.json.tmp");
    std::fs::write(&temp, json).map_err(|e| format!("Could not save artists: {e}"))?;
    std::fs::rename(&temp, &target).map_err(|e| format!("Could not save artists: {e}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelArt {
    pub name: Option<String>,
    pub avatar: Option<String>,
    /// Absolute path of the downloaded copy, when it worked.
    pub path: Option<String>,
}

/// Builds the cache file for an avatar: readable name plus a short hash.
fn avatar_file(base: &Path, name: &str, remote: &str) -> PathBuf {
    let mut slug: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        slug = "artist".to_string();
    }
    slug.truncate(48);

    let mut hash: u64 = 1469598103934665603;
    for byte in remote.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    base.join(format!("{slug}-{:08x}.jpg", hash as u32))
}

/// Pulls the picture down once with curl, so it is served from disk later.
fn fetch_avatar(base: &Path, name: &str, remote: &str) -> Option<String> {
    let dir = base.join("artists");
    std::fs::create_dir_all(&dir).ok()?;
    let target = avatar_file(&dir, name, remote);

    if target.is_file() {
        return Some(target.to_string_lossy().to_string());
    }

    let status = tooling::hidden_command(Path::new("curl.exe"))
        .args([
            "-L",
            "--fail",
            "--silent",
            "--show-error",
            "--max-time",
            "25",
            "-o",
        ])
        .arg(&target)
        .arg(remote)
        .status()
        .ok()?;

    if status.success() && target.is_file() {
        Some(target.to_string_lossy().to_string())
    } else {
        None
    }
}

/// Looks up a channel's square avatar (YouTube returns banners and an avatar
/// in the same thumbnail list, so only equal-width/height entries qualify).
#[tauri::command]
pub async fn channel_art(app: AppHandle, channel_url: String) -> Result<ChannelArt, String> {
    let snap = snapshot(&app);
    let tool = require_tools(&snap)?;
    let flags = snap.flags;
    let bin = PathBuf::from(tool.path);
    let base = download_dir(&app);

    tauri::async_runtime::spawn_blocking(move || channel_art_impl(&bin, &base, &channel_url, flags))
        .await
        .map_err(|e| e.to_string())?
}

fn load_channel_json(bin: &Path, url: &str, flags: Flags) -> Result<Value, String> {
    let mut cmd = tooling::hidden_command(bin);
    cmd.args([
        "-J",
        "--flat-playlist",
        "--playlist-items",
        "0",
        "--no-warnings",
    ]);
    if flags.js_runtimes {
        cmd.args(["--js-runtimes", "node"]);
    }
    if flags.remote_components {
        cmd.args(["--remote-components", "ejs:github"]);
    }
    cmd.arg(url);

    let output = cmd
        .output()
        .map_err(|e| format!("Could not run yt-dlp: {e}"))?;
    if !output.status.success() {
        return Err("Could not load that channel.".to_string());
    }
    serde_json::from_str(&String::from_utf8_lossy(&output.stdout))
        .map_err(|_| "Could not read the channel data.".to_string())
}

/// Largest square thumbnail: the avatar, as opposed to the wide banner.
fn square_thumb(value: &Value) -> Option<String> {
    value
        .get("thumbnails")
        .and_then(|v| v.as_array())
        .and_then(|list| {
            list.iter()
                .filter_map(|thumb| {
                    let width = thumb.get("width").and_then(|v| v.as_u64())?;
                    let height = thumb.get("height").and_then(|v| v.as_u64())?;
                    if width != height {
                        return None;
                    }
                    let url = thumb.get("url").and_then(|v| v.as_str())?;
                    Some((width, url.to_string()))
                })
                .max_by_key(|(width, _)| *width)
                .map(|(_, url)| url)
        })
}

fn channel_art_impl(bin: &Path, base: &Path, source: &str, flags: Flags) -> Result<ChannelArt, String> {
    // A channel page has the avatar directly; a video page needs one more hop.
    let mut value = load_channel_json(bin, source, flags)?;
    let mut avatar = square_thumb(&value);

    if avatar.is_none() {
        if let Some(target) = value
            .get("channel_url")
            .and_then(|v| v.as_str())
            .map(|v| v.to_string())
        {
            if let Ok(channel) = load_channel_json(bin, &target, flags) {
                avatar = square_thumb(&channel);
                value = channel;
            }
        }
    }

    let name = value
        .get("title")
        .and_then(|v| v.as_str())
        .map(|v| v.to_string());

    let path = avatar
        .as_deref()
        .and_then(|remote| fetch_avatar(&base, name.as_deref().unwrap_or("artist"), remote));

    Ok(ChannelArt {
        name,
        avatar,
        path,
    })
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    pub id: String,
    pub title: String,
    pub uploader: Option<String>,
    pub channel_url: Option<String>,
    pub duration: Option<f64>,
    pub thumbnail: Option<String>,
    pub webpage_url: Option<String>,
    pub view_count: Option<u64>,
    pub upload_date: Option<String>,
    pub heights: Vec<u32>,
    pub has_audio_only: bool,
    pub is_live: bool,
    /// Set when the link itself is a playlist (album, set, …): how many entries it has.
    /// The UI then offers the "Save playlist" panel instead of saving one item.
    pub playlist_count: Option<u64>,
}

/// Everything a command needs from the app state, copied out so that no
/// borrow of managed state has to survive across an `await`.
struct Snapshot {
    tools: Option<ToolInfo>,
    flags: Flags,
    ffmpeg: Option<PathBuf>,
    download_dir: PathBuf,
    jobs: JobMap,
}

fn snapshot(app: &AppHandle) -> Snapshot {
    let state = app.state::<AppState>();
    Snapshot {
        tools: refresh_tools(app, &state),
        flags: tool_flags(&state),
        ffmpeg: ffmpeg_path(&state),
        download_dir: state
            .download_dir
            .lock()
            .map(|dir| dir.clone())
            .unwrap_or_default(),
        jobs: state.jobs.clone(),
    }
}

// ---------------------------------------------------------------------------
// toolchain helpers
// ---------------------------------------------------------------------------

fn tool_flags(state: &AppState) -> Flags {
    let cache = match state.tools.lock() {
        Ok(guard) => guard,
        Err(_) => return Flags::default(),
    };
    Flags {
        js_runtimes: cache.js_runtimes,
        remote_components: cache.remote_components,
    }
}

/// The ffmpeg Frequency itself uses, handed to add-ons as `FREQUENCY_FFMPEG`.
pub(crate) fn ffmpeg_for_addons(app: &AppHandle) -> Option<PathBuf> {
    app.try_state::<AppState>().and_then(|state| ffmpeg_path(&state))
}

fn ffmpeg_path(state: &AppState) -> Option<PathBuf> {
    if let Ok(cache) = state.tools.lock() {
        if let Some(path) = cache.ffmpeg.clone() {
            return Some(path);
        }
    }
    let found = tooling::find_ffmpeg();
    if let Ok(mut cache) = state.tools.lock() {
        cache.ffmpeg = found.clone();
    }
    found
}

/// Look for yt-dlp on disk and refresh the cached version/flags.
fn refresh_tools(app: &AppHandle, state: &AppState) -> Option<ToolInfo> {
    let mut cache = state.tools.lock().ok()?;

    if cache.yt_dlp.as_ref().map(|p| !p.is_file()).unwrap_or(false) {
        cache.yt_dlp = None;
        cache.version = None;
        cache.flags_checked = false;
    }

    if cache.yt_dlp.is_none() {
        cache.yt_dlp = tooling::find_installed(app);
        cache.version = None;
        cache.flags_checked = false;
    }

    let bin = cache.yt_dlp.clone()?;

    if cache.version.is_none() {
        cache.version = tooling::read_version(&bin);
    }
    if !cache.flags_checked {
        let flags = tooling::probe_flags(&bin);
        cache.js_runtimes = flags.js_runtimes;
        cache.remote_components = flags.remote_components;
        cache.flags_checked = true;
    }

    Some(ToolInfo {
        path: bin.to_string_lossy().to_string(),
        version: cache
            .version
            .clone()
            .unwrap_or_else(|| "unknown".to_string()),
    })
}

fn cache_installed(app: &AppHandle, path: &Path) {
    let state = app.state::<AppState>();
    let mut cache = match state.tools.lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    cache.yt_dlp = Some(path.to_path_buf());
    cache.version = tooling::read_version(path);
    cache.flags_checked = false;
}

fn require_tools(snap: &Snapshot) -> Result<ToolInfo, String> {
    snap.tools.clone().ok_or_else(|| {
        "The download engine (yt-dlp) is not installed yet. Restart Frequency to install it."
            .to_string()
    })
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

pub(crate) fn clean_error(raw: &str) -> String {
    let mut text = raw.trim().to_string();
    text = text.trim_start_matches("ERROR:").trim().to_string();
    // Drop a leading module tag such as "[youtube] " that means nothing to a user.
    if text.starts_with('[') {
        if let Some(close) = text.find(']') {
            text = text[close + 1..].trim().to_string();
        }
    }
    if text.is_empty() {
        "yt-dlp reported an unknown error.".to_string()
    } else {
        text
    }
}

fn validate_url(input: &str) -> Result<String, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("Paste a video link first.".to_string());
    }
    let candidate = if raw.starts_with("http://") || raw.starts_with("https://") {
        raw.to_string()
    } else if raw.contains('.') && !raw.contains(char::is_whitespace) {
        format!("https://{raw}")
    } else {
        return Err("That does not look like a link — paste a full video URL.".to_string());
    };
    if candidate.len() > 2048 {
        return Err("That link is too long.".to_string());
    }
    Ok(candidate)
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_environment(app: AppHandle) -> Result<EnvInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let snap = snapshot(&app);
        EnvInfo {
            yt_dlp: snap.tools,
            ffmpeg: snap.ffmpeg.map(|p| p.to_string_lossy().to_string()),
            download_dir: snap.download_dir.to_string_lossy().to_string(),
            platform: std::env::consts::OS.to_string(),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ensure_ytdlp(app: AppHandle) -> Result<ToolInfo, String> {
    if let Some(info) = snapshot(&app).tools {
        return Ok(info);
    }

    let handle = app.clone();
    let installed = tauri::async_runtime::spawn_blocking(move || {
        match tooling::find_installed(&handle) {
            Some(path) => Ok::<PathBuf, String>(path),
            None => tooling::download_ytdlp(&handle),
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    cache_installed(&app, &installed);

    snapshot(&app)
        .tools
        .ok_or_else(|| "yt-dlp was downloaded but could not be started.".to_string())
}

#[tauri::command]
pub async fn fetch_info(app: AppHandle, url: String) -> Result<VideoInfo, String> {
    let url = validate_url(&url)?;
    let snap = snapshot(&app);
    let tool = require_tools(&snap)?;
    let flags = snap.flags;
    let bin = PathBuf::from(tool.path);

    tauri::async_runtime::spawn_blocking(move || probe_info(&bin, &url, flags))
        .await
        .map_err(|e| e.to_string())?
}

/// Lists a playlist (or album, set, …) without resolving its entries, for the
/// "Save playlist" panel. See `playlist.rs`.
#[tauri::command]
pub async fn playlist_info(
    app: AppHandle,
    url: String,
) -> Result<crate::playlist::PlaylistInfo, String> {
    let url = validate_url(&url)?;
    let snap = snapshot(&app);
    let tool = require_tools(&snap)?;
    let flags = snap.flags;
    let bin = PathBuf::from(tool.path);

    tauri::async_runtime::spawn_blocking(move || crate::playlist::load(&bin, &url, flags))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn start_download(
    app: AppHandle,
    url: String,
    mode: Mode,
    quality: Option<String>,
    headers: Option<StreamHeaders>,
) -> Result<JobStarted, String> {
    let url = validate_url(&url)?;
    let snap = snapshot(&app);
    let tool = require_tools(&snap)?;
    let bin = PathBuf::from(tool.path);

    if matches!(mode, Mode::Mp3) && snap.ffmpeg.is_none() {
        return Err(
            "MP3 conversion needs ffmpeg. Install ffmpeg, make sure it is on your PATH, then restart Frequency."
                .to_string(),
        );
    }

    let out_dir = snap.download_dir.clone();
    std::fs::create_dir_all(&out_dir)
        .map_err(|e| format!("Cannot create {}: {e}", out_dir.display()))?;

    let job_id = jobs::new_job_id();
    let done_file = out_dir.join(format!(".frequency-{job_id}.txt"));

    let args = jobs::build_args(
        &url,
        mode,
        quality.as_deref().unwrap_or("best"),
        &out_dir,
        &done_file,
        snap.flags,
        snap.ffmpeg.is_some(),
        &headers.unwrap_or_default(),
    );

    jobs::spawn_job(&app, &snap.jobs, &bin, args, &out_dir, &done_file)
}

#[tauri::command]
pub fn cancel_download(app: AppHandle, job_id: String) -> Result<(), String> {
    jobs::cancel(&snapshot(&app).jobs, &job_id)
}

#[tauri::command]
pub fn job_status(app: AppHandle, job_id: String) -> Result<JobProgress, String> {
    let jobs = snapshot(&app).jobs;
    let map = jobs.lock().map_err(|_| "Job list unavailable".to_string())?;
    let handle = map
        .get(&job_id)
        .ok_or_else(|| "That download is no longer tracked.".to_string())?;
    let progress = handle
        .last
        .lock()
        .map_err(|_| "Job state unavailable".to_string())?
        .clone();
    Ok(progress)
}


/// Show a file (or folder) in the system file manager.
/// Deletes the media file for an entry the user removed from the library.
#[tauri::command]
pub fn delete_file(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Ok(());
    }
    if !target.is_file() {
        return Err("That is not a file.".to_string());
    }
    std::fs::remove_file(&target).map_err(|e| format!("Could not delete the file: {e}"))
}

#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    // Reveal whatever still exists: the file itself, or the folder holding it.
    let (is_dir, existing) = if target.is_dir() {
        (true, target.clone())
    } else if target.is_file() {
        (false, target.clone())
    } else if let Some(parent) = target.parent().filter(|dir| dir.is_dir()) {
        (true, parent.to_path_buf())
    } else {
        return Err("That item is no longer on disk.".to_string());
    };

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("explorer.exe");
        // explorer needs one raw argument: /select,"full path"
        if is_dir {
            cmd.raw_arg(format!("\"{}\"", existing.display()));
        } else {
            cmd.raw_arg(format!("/select,\"{}\"", existing.display()));
        }
        cmd.spawn()
            .map_err(|e| format!("Could not open the file manager: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| format!("Could not open Finder: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = target
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| target.clone());
        Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|e| format!("Could not open the file manager: {e}"))?;
    }
    Ok(())
}


// ---------------------------------------------------------------------------
// metadata
// ---------------------------------------------------------------------------

fn probe_info(bin: &Path, url: &str, flags: Flags) -> Result<VideoInfo, String> {
    let mut cmd = tooling::hidden_command(bin);
    cmd.args([
        "--dump-single-json",
        "--no-playlist",
        // A link that is a playlist only lists its entries instead of resolving each
        // one: the answer is "this is a playlist", not the details of every item.
        "--flat-playlist",
        "--no-warnings",
        "--skip-download",
    ]);
    if flags.js_runtimes {
        cmd.args(["--js-runtimes", "node"]);
    }
    if flags.remote_components {
        cmd.args(["--remote-components", "ejs:github"]);
    }
    if let Some(cookies) = tooling::env_override("FREQUENCY_COOKIES", "GRABBIT_COOKIES") {
        cmd.arg("--cookies").arg(cookies);
    }
    cmd.arg(url);

    let output = cmd
        .output()
        .map_err(|e| format!("Could not run yt-dlp: {e}"))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let line = err
            .lines()
            .rev()
            .find(|l| l.contains("ERROR"))
            .or_else(|| err.lines().rev().find(|l| !l.trim().is_empty()))
            .unwrap_or("Unknown error");
        return Err(clean_error(line));
    }

    let text = String::from_utf8_lossy(&output.stdout);
    let value: Value =
        serde_json::from_str(&text).map_err(|e| format!("Could not read the video details: {e}"))?;

    parse_info(value)
}

fn parse_info(value: Value) -> Result<VideoInfo, String> {
    let playlist_count = if value.get("_type").and_then(|t| t.as_str()) == Some("playlist") {
        let listed = value
            .get("entries")
            .and_then(|e| e.as_array())
            .map(|list| list.len() as u64)
            .unwrap_or(0);
        Some(
            value
                .get("playlist_count")
                .and_then(|c| c.as_u64())
                .unwrap_or(listed)
                .max(listed),
        )
    } else {
        None
    };
    let video = if playlist_count.is_some() {
        value
            .get("entries")
            .and_then(|e| e.as_array())
            .and_then(|list| list.first())
            .cloned()
            .ok_or_else(|| "That playlist does not contain any videos.".to_string())?
    } else {
        value
    };

    let title = video
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Untitled video")
        .to_string();
    let id = video
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();

    let channel_url = video
        .get("channel_url")
        .or_else(|| video.get("uploader_url"))
        .and_then(|v| v.as_str())
        .filter(|v| v.starts_with("http"))
        .map(|v| v.to_string());

    let uploader = video
        .get("uploader")
        .or_else(|| video.get("channel"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let thumbnail = video
        .get("thumbnail")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            video
                .get("thumbnails")
                .and_then(|t| t.as_array())
                .and_then(|list| list.last())
                .and_then(|t| t.get("url"))
                .and_then(|u| u.as_str())
                .map(|s| s.to_string())
        });

    let mut heights: Vec<u32> = Vec::new();
    let mut has_audio_only = false;
    if let Some(formats) = video.get("formats").and_then(|f| f.as_array()) {
        for format in formats {
            let vcodec = format
                .get("vcodec")
                .and_then(|c| c.as_str())
                .unwrap_or("none");
            let acodec = format
                .get("acodec")
                .and_then(|c| c.as_str())
                .unwrap_or("none");
            if vcodec == "none" && acodec != "none" {
                has_audio_only = true;
            }
            if vcodec == "none" {
                continue;
            }
            if let Some(height) = format.get("height").and_then(|h| h.as_u64()) {
                let height = height as u32;
                if (144..=4320).contains(&height) {
                    heights.push(height);
                }
            }
        }
    }
    heights.sort_unstable();
    heights.dedup();
    heights.reverse();

    Ok(VideoInfo {
        id,
        title,
        uploader,
        channel_url,
        duration: video.get("duration").and_then(|d| d.as_f64()),
        thumbnail,
        webpage_url: video
            .get("webpage_url")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        view_count: video.get("view_count").and_then(|v| v.as_u64()),
        upload_date: video
            .get("upload_date")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        heights,
        has_audio_only,
        is_live: video
            .get("is_live")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        playlist_count,
    })
}
#[cfg(test)]
mod clean_title_tests {
    use super::clean_title;

    #[test]
    fn strips_only_a_trailing_video_id() {
        assert_eq!(clean_title("Clair Obscur: Expedition 33 | Alicia [Official Music Video] [p00EF6_b5pI]"), "Clair Obscur: Expedition 33 | Alicia [Official Music Video]");
        assert_eq!(clean_title("ALEKSANDRA PRIJOVIC - DAM DAM DAM (OFFICIAL VIDEO) [IWti5VDb2-U]"), "ALEKSANDRA PRIJOVIC - DAM DAM DAM (OFFICIAL VIDEO)");
        assert_eq!(clean_title("Song [Official Music Video]"), "Song [Official Music Video]");
        assert_eq!(clean_title("Live [2024]"), "Live [2024]");
        assert_eq!(clean_title("[p00EF6_b5pI]"), "[p00EF6_b5pI]");
        assert_eq!(clean_title("Already clean"), "Already clean");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addon_refs_stay_as_they_are() {
        let base = Path::new("C:/Music");
        assert!(is_addon_ref("addon:streaming:0123456789abcdef"));
        assert!(!is_addon_ref("C:/Music/addon.mp3"));
        assert_eq!(to_stored(base, "addon:streaming:0123456789abcdef"), "addon:streaming:0123456789abcdef");
        assert_eq!(to_absolute(base, "addon:streaming:0123456789abcdef"), "addon:streaming:0123456789abcdef");
        assert_eq!(to_stored(base, "C:/Music/a.mp3"), "a.mp3");
    }
}

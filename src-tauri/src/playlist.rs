//! "Save a whole playlist": list a playlist (album, set, …) without downloading
//! anything, so the UI can show its entries and queue the chosen ones one by one
//! through the normal download pipeline.

use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::tooling::{self, Flags};

/// Longer playlists are cut here; the panel says so.
pub const MAX_ENTRIES: usize = 500;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    /// 1-based position in the source playlist.
    pub index: u32,
    pub id: Option<String>,
    pub url: Option<String>,
    pub title: String,
    pub duration: Option<f64>,
    pub thumbnail: Option<String>,
    pub channel: Option<String>,
    pub channel_url: Option<String>,
    /// False for private, deleted or otherwise unreachable entries.
    pub available: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistInfo {
    pub title: String,
    pub uploader: Option<String>,
    /// Entries in the source playlist (may be more than `entries` when truncated).
    pub count: usize,
    pub entries: Vec<PlaylistEntry>,
    pub truncated: bool,
    /// A sentence for the panel when something about the list is worth knowing.
    pub note: Option<String>,
    pub webpage_url: Option<String>,
}

/// Runs yt-dlp once in flat mode (`-J --flat-playlist --yes-playlist`).
pub fn load(bin: &Path, url: &str, flags: Flags) -> Result<PlaylistInfo, String> {
    let mut cmd = tooling::hidden_command(bin);
    cmd.args([
        "-J",
        "--flat-playlist",
        "--yes-playlist",
        "--no-warnings",
        // One more than the cap, so we can tell that the list was cut.
        "--playlist-end",
        &(MAX_ENTRIES + 1).to_string(),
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
            .unwrap_or("Could not open that playlist.");
        return Err(crate::commands::clean_error(line));
    }

    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "Could not read the playlist details.".to_string())?;
    parse(&value)
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// A mid-sized thumbnail: big enough for a list row, not the full-resolution one.
fn thumbnail(entry: &Value) -> Option<String> {
    if let Some(direct) = text(entry, "thumbnail") {
        return Some(direct);
    }
    let list = entry.get("thumbnails")?.as_array()?;
    let pick = list
        .iter()
        .find(|t| t.get("width").and_then(|w| w.as_u64()).map(|w| w >= 240).unwrap_or(false))
        .or_else(|| list.last())?;
    text(pick, "url")
}

fn unavailable_title(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "[private video]" | "[deleted video]" | "[unavailable video]"
    )
}

fn entry_from(position: usize, entry: &Value) -> PlaylistEntry {
    let title = text(entry, "title").unwrap_or_else(|| "Untitled".to_string());
    let url = text(entry, "url")
        .or_else(|| text(entry, "webpage_url"))
        .filter(|u| u.starts_with("http"));
    let availability = text(entry, "availability").unwrap_or_default();
    let nested = entry.get("_type").and_then(|t| t.as_str()) == Some("playlist");
    let available = url.is_some()
        && !nested
        && !unavailable_title(&title)
        && !matches!(
            availability.as_str(),
            "private" | "premium_only" | "subscriber_only"
        );
    PlaylistEntry {
        index: (position + 1) as u32,
        id: text(entry, "id"),
        url,
        title,
        duration: entry.get("duration").and_then(|d| d.as_f64()),
        thumbnail: thumbnail(entry),
        channel: text(entry, "channel").or_else(|| text(entry, "uploader")),
        channel_url: text(entry, "channel_url")
            .or_else(|| text(entry, "uploader_url"))
            .filter(|u| u.starts_with("http")),
        available,
    }
}

/// Turns yt-dlp's flat playlist JSON into what the panel shows.
pub fn parse(value: &Value) -> Result<PlaylistInfo, String> {
    if value.get("_type").and_then(|t| t.as_str()) != Some("playlist") {
        return Err("That link is a single item, not a playlist.".to_string());
    }
    let raw = value
        .get("entries")
        .and_then(|e| e.as_array())
        .cloned()
        .unwrap_or_default();
    if raw.is_empty() {
        return Err("That playlist is empty.".to_string());
    }

    let reported = value
        .get("playlist_count")
        .and_then(|c| c.as_u64())
        .map(|c| c as usize)
        .unwrap_or(0);
    let count = reported.max(raw.len());
    let truncated = count > MAX_ENTRIES;

    let entries: Vec<PlaylistEntry> = raw
        .iter()
        .take(MAX_ENTRIES)
        .enumerate()
        .map(|(position, entry)| entry_from(position, entry))
        .collect();

    let note = truncated.then(|| {
        format!("This playlist has {count} items. Only the first {MAX_ENTRIES} are listed.")
    });

    Ok(PlaylistInfo {
        title: text(value, "title").unwrap_or_else(|| "Playlist".to_string()),
        uploader: text(value, "uploader")
            .or_else(|| text(value, "channel"))
            .or_else(|| text(value, "uploader_id")),
        count,
        entries,
        truncated,
        note,
        webpage_url: text(value, "webpage_url"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn marks_private_deleted_and_linkless_entries_unavailable() {
        let doc = json!({
            "_type": "playlist",
            "title": "Open Movies",
            "uploader": "Studio",
            "playlist_count": 4,
            "entries": [
                { "id": "a", "url": "https://example.com/a", "title": "First", "duration": 61.0,
                  "thumbnails": [{ "url": "https://img/s.jpg", "width": 120 }, { "url": "https://img/m.jpg", "width": 320 }] },
                { "id": "b", "url": "https://example.com/b", "title": "[Private video]" },
                { "id": "c", "url": "https://example.com/c", "title": "[Deleted video]" },
                { "id": "d", "title": "No link" }
            ]
        });
        let info = parse(&doc).unwrap();
        assert_eq!(info.title, "Open Movies");
        assert_eq!(info.uploader.as_deref(), Some("Studio"));
        assert_eq!(info.count, 4);
        assert!(!info.truncated);
        let available: Vec<bool> = info.entries.iter().map(|e| e.available).collect();
        assert_eq!(available, vec![true, false, false, false]);
        assert_eq!(info.entries[0].index, 1);
        assert_eq!(info.entries[3].index, 4);
        assert_eq!(info.entries[0].thumbnail.as_deref(), Some("https://img/m.jpg"));
    }

    #[test]
    fn caps_long_playlists_with_a_note() {
        let entries: Vec<Value> = (0..MAX_ENTRIES + 1)
            .map(|i| json!({ "id": format!("v{i}"), "url": format!("https://example.com/{i}"), "title": format!("T{i}") }))
            .collect();
        let doc = json!({ "_type": "playlist", "title": "Big", "playlist_count": 1200, "entries": entries });
        let info = parse(&doc).unwrap();
        assert_eq!(info.entries.len(), MAX_ENTRIES);
        assert_eq!(info.count, 1200);
        assert!(info.truncated);
        assert!(info.note.unwrap().contains("first 500"));
    }

    #[test]
    fn rejects_single_items_and_empty_lists() {
        assert!(parse(&json!({ "_type": "video", "title": "x" })).is_err());
        assert!(parse(&json!({ "id": "x", "title": "x" })).is_err());
        assert!(parse(&json!({ "_type": "playlist", "entries": [] })).is_err());
    }
}

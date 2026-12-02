//! "Send a link from the phone": the phone page posts a link, the PC saves or streams it.
//!
//! The server only validates and records the request, then hands it to the main
//! window as a `phone://send` event. The window runs it through exactly the code the
//! title bar uses for a pasted link (queue limits, playlists, add-on calls) and reports
//! progress back with `phone_send_update`, which is what `GET /api/sends` shows.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const EVENT: &str = "phone://send";
/// Longest link the phone may send.
pub const MAX_URL: usize = 2000;
/// Sends per IP and minute before further ones get 429.
pub const MAX_PER_MINUTE: u32 = 30;
/// Requests `GET /api/sends` remembers.
const KEEP: usize = 30;

const STATUSES: &[&str] = &["queued", "waiting", "saving", "processing", "done", "failed", "added"];

/// One quality choice as the title bar offers it.
#[derive(Clone, Serialize, Deserialize)]
pub struct QualityOption {
    pub value: String,
    pub label: String,
}

/// What the desktop title bar currently has selected, reported by the main window.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendDefaults {
    /// "save" or "stream" (the Stream | Save toggle).
    pub action: String,
    /// "mp4" or "mp3".
    pub mode: String,
    pub quality: String,
    /// Formats the PC can save right now (MP3 needs ffmpeg).
    pub formats: Vec<String>,
    pub mp4: Vec<QualityOption>,
    pub mp3: Vec<QualityOption>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistProgress {
    pub name: String,
    pub done: u32,
    pub total: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRecord {
    pub id: String,
    pub url: String,
    pub title: Option<String>,
    pub action: String,
    pub mode: Option<String>,
    pub status: String,
    pub percent: Option<f64>,
    pub error: Option<String>,
    pub playlist: Option<PlaylistProgress>,
    pub created_at: u64,
}

/// The update the main window sends while it works on a request.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendUpdate {
    pub id: String,
    pub status: String,
    #[serde(default)]
    pub percent: Option<f64>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub playlist: Option<PlaylistUpdate>,
}

#[derive(Deserialize)]
pub struct PlaylistUpdate {
    pub name: String,
    pub done: u32,
    pub total: u32,
}

/// The `phone://send` event payload.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendEvent {
    pub id: String,
    pub url: String,
    pub action: String,
    pub mode: String,
    pub quality: String,
}

/// A validated `POST /api/send`.
#[derive(Debug, PartialEq)]
pub struct SendRequest {
    pub url: String,
    pub action: String,
    pub mode: String,
    pub quality: String,
}

#[derive(Default)]
pub struct Sends {
    /// None until the main window reported its choices (it is not listening before).
    defaults: Mutex<Option<SendDefaults>>,
    list: Mutex<VecDeque<SendRecord>>,
    rate: Mutex<HashMap<IpAddr, (Instant, u32)>>,
    counter: Mutex<u64>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn fallback_defaults() -> SendDefaults {
    let option = |value: &str, label: &str| QualityOption { value: value.into(), label: label.into() };
    SendDefaults {
        action: "save".into(),
        mode: "mp4".into(),
        quality: "1080".into(),
        formats: vec!["mp4".into(), "mp3".into()],
        mp4: vec![option("1080", "1080p"), option("720", "720p"), option("480", "480p"), option("360", "360p")],
        mp3: vec![option("320", "320 kbps"), option("192", "192 kbps"), option("128", "128 kbps")],
    }
}

/// http(s) only, no whitespace or control characters, a host, at most MAX_URL characters.
pub fn valid_url(raw: &str) -> Result<String, &'static str> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("Paste a link first.");
    }
    if text.len() > MAX_URL {
        return Err("That link is too long.");
    }
    if text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That doesn't look like a link.");
    }
    let parsed = tauri::Url::parse(text).map_err(|_| "That doesn't look like a link.")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only http and https links can be sent.");
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("That doesn't look like a link.");
    }
    Ok(text.to_string())
}

impl Sends {
    pub fn set_defaults(&self, defaults: SendDefaults) {
        if let Ok(mut slot) = self.defaults.lock() {
            *slot = Some(defaults);
        }
    }

    fn defaults(&self) -> Option<SendDefaults> {
        self.defaults.lock().ok().and_then(|slot| slot.clone())
    }

    /// `GET /api/capabilities`.
    pub fn capabilities(&self, stream: bool) -> Value {
        let ready = self.defaults().is_some();
        let defaults = self.defaults().unwrap_or_else(fallback_defaults);
        let action = if stream && defaults.action == "stream" { "stream" } else { "save" };
        json!({
            "ready": ready,
            "save": true,
            "stream": stream,
            "formats": defaults.formats,
            "defaults": { "action": action, "mode": defaults.mode, "quality": defaults.quality },
            "qualities": { "mp4": defaults.mp4, "mp3": defaults.mp3 },
        })
    }

    /// Counts one send for `ip`; false once it is over the limit for this minute.
    pub fn allow(&self, ip: IpAddr) -> bool {
        let Ok(mut rate) = self.rate.lock() else { return true };
        if rate.len() > 256 {
            rate.retain(|_, (since, _)| since.elapsed() < Duration::from_secs(60));
        }
        let entry = rate.entry(ip).or_insert((Instant::now(), 0));
        if entry.0.elapsed() >= Duration::from_secs(60) {
            *entry = (Instant::now(), 0);
        }
        entry.1 += 1;
        entry.1 <= MAX_PER_MINUTE
    }

    /// Checks a request body against what the PC can do right now.
    pub fn validate(&self, body: &[u8], stream: bool) -> Result<SendRequest, &'static str> {
        let value: Value = serde_json::from_slice(body).map_err(|_| "The request could not be read.")?;
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        let url = valid_url(text("url").unwrap_or(""))?;
        let action = match text("action").unwrap_or("save") {
            "save" => "save",
            "stream" if stream => "stream",
            "stream" => return Err("Streaming isn't available on the PC right now."),
            _ => return Err("Choose Save or Stream."),
        };
        let defaults = self.defaults().ok_or("Frequency on the PC is still starting. Try again in a moment.")?;
        let mode = match text("mode") {
            None => defaults.mode.clone(),
            Some(mode @ ("mp4" | "mp3")) => mode.to_string(),
            Some(_) => return Err("Choose MP4 or MP3."),
        };
        if action == "save" && !defaults.formats.iter().any(|format| *format == mode) {
            return Err("The PC can't save that format right now.");
        }
        let options = if mode == "mp3" { &defaults.mp3 } else { &defaults.mp4 };
        let quality = match text("quality") {
            Some(quality) if options.iter().any(|option| option.value == quality) => quality.to_string(),
            Some(_) => return Err("Unknown quality."),
            None if mode == defaults.mode => defaults.quality.clone(),
            None => options.first().map(|option| option.value.clone()).unwrap_or_default(),
        };
        Ok(SendRequest { url, action: action.to_string(), mode, quality })
    }

    /// Records an accepted request and returns the event for the main window.
    pub fn record(&self, request: SendRequest) -> SendEvent {
        let id = {
            let mut counter = self.counter.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            *counter += 1;
            format!("s{:x}-{}", now_ms() % 0xffff_ffff, *counter)
        };
        let record = SendRecord {
            id: id.clone(),
            url: request.url.clone(),
            title: None,
            action: request.action.clone(),
            mode: (request.action == "save").then(|| request.mode.clone()),
            status: "queued".into(),
            percent: None,
            error: None,
            playlist: None,
            created_at: now_ms(),
        };
        if let Ok(mut list) = self.list.lock() {
            list.push_front(record);
            list.truncate(KEEP);
        }
        SendEvent { id, url: request.url, action: request.action, mode: request.mode, quality: request.quality }
    }

    /// Marks a request failed (e.g. the event could not be delivered).
    pub fn fail(&self, id: &str, error: &str) {
        let _ = self.update(SendUpdate {
            id: id.to_string(),
            status: "failed".into(),
            percent: None,
            title: None,
            error: Some(error.to_string()),
            playlist: None,
        });
    }

    pub fn update(&self, update: SendUpdate) -> Result<(), String> {
        if !STATUSES.contains(&update.status.as_str()) {
            return Err(format!("Unknown status: {}", update.status));
        }
        let mut list = self.list.lock().map_err(|_| "Unavailable".to_string())?;
        let Some(record) = list.iter_mut().find(|record| record.id == update.id) else {
            return Ok(());
        };
        let finished = matches!(update.status.as_str(), "done" | "added");
        record.status = update.status;
        record.percent = if finished {
            Some(100.0)
        } else {
            update.percent.filter(|p| p.is_finite()).map(|p| p.clamp(0.0, 100.0))
        };
        if let Some(title) = update.title.filter(|t| !t.trim().is_empty()) {
            record.title = Some(title.chars().take(300).collect());
        }
        record.error = update.error.map(|e| e.chars().take(300).collect());
        if let Some(playlist) = update.playlist {
            record.playlist = Some(PlaylistProgress {
                name: playlist.name.chars().take(200).collect(),
                done: playlist.done,
                total: playlist.total,
            });
        }
        Ok(())
    }

    /// `GET /api/sends`: newest first.
    pub fn list(&self) -> Value {
        let list: Vec<SendRecord> = self.list.lock().map(|list| list.iter().cloned().collect()).unwrap_or_default();
        json!({ "sends": list })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready() -> Sends {
        let sends = Sends::default();
        sends.set_defaults(fallback_defaults());
        sends
    }

    #[test]
    fn accepts_only_web_links() {
        assert!(valid_url("https://example.com/watch?v=1").is_ok());
        assert!(valid_url(" http://example.com ").is_ok());
        assert!(valid_url("ftp://example.com/a").is_err());
        assert!(valid_url("javascript:alert(1)").is_err());
        assert!(valid_url("file:///C:/Windows/win.ini").is_err());
        assert!(valid_url("https://exa mple.com").is_err());
        assert!(valid_url("not a link").is_err());
        assert!(valid_url("").is_err());
        let long = format!("https://example.com/{}", "a".repeat(MAX_URL));
        assert!(valid_url(&long).is_err());
    }

    #[test]
    fn validates_action_mode_and_quality() {
        let sends = ready();
        let ok = sends.validate(br#"{"url":"https://example.com/v","action":"save","mode":"mp3","quality":"128"}"#, false);
        assert_eq!(
            ok,
            Ok(SendRequest { url: "https://example.com/v".into(), action: "save".into(), mode: "mp3".into(), quality: "128".into() })
        );
        // Defaults fill the gaps.
        let filled = sends.validate(br#"{"url":"https://example.com/v"}"#, false).unwrap();
        assert_eq!((filled.action.as_str(), filled.mode.as_str(), filled.quality.as_str()), ("save", "mp4", "1080"));
        let other = sends.validate(br#"{"url":"https://example.com/v","mode":"mp3"}"#, false).unwrap();
        assert_eq!(other.quality, "320");
        assert!(sends.validate(br#"{"url":"https://example.com/v","action":"stream"}"#, false).is_err());
        assert!(sends.validate(br#"{"url":"https://example.com/v","action":"stream"}"#, true).is_ok());
        assert!(sends.validate(br#"{"url":"https://example.com/v","action":"delete"}"#, true).is_err());
        assert!(sends.validate(br#"{"url":"https://example.com/v","mode":"flac"}"#, false).is_err());
        assert!(sends.validate(br#"{"url":"https://example.com/v","quality":"9000"}"#, false).is_err());
        assert!(sends.validate(b"not json", false).is_err());
        // Before the main window reported in, nothing is accepted.
        assert!(Sends::default().validate(br#"{"url":"https://example.com/v"}"#, false).is_err());
    }

    #[test]
    fn stream_default_needs_the_add_on() {
        let sends = Sends::default();
        sends.set_defaults(SendDefaults { action: "stream".into(), ..fallback_defaults() });
        assert_eq!(sends.capabilities(false)["defaults"]["action"], "save");
        assert_eq!(sends.capabilities(true)["defaults"]["action"], "stream");
    }

    #[test]
    fn rate_limits_per_ip() {
        let sends = ready();
        let ip: IpAddr = "192.168.1.20".parse().unwrap();
        for _ in 0..MAX_PER_MINUTE {
            assert!(sends.allow(ip));
        }
        assert!(!sends.allow(ip));
        assert!(sends.allow("192.168.1.21".parse().unwrap()));
    }

    #[test]
    fn records_and_updates_newest_first() {
        let sends = ready();
        let first = sends.record(sends.validate(br#"{"url":"https://example.com/1"}"#, false).unwrap());
        let second = sends.record(sends.validate(br#"{"url":"https://example.com/2"}"#, false).unwrap());
        assert_ne!(first.id, second.id);
        sends
            .update(SendUpdate {
                id: first.id.clone(),
                status: "saving".into(),
                percent: Some(140.0),
                title: Some("One".into()),
                error: None,
                playlist: Some(PlaylistUpdate { name: "List".into(), done: 1, total: 2 }),
            })
            .unwrap();
        assert!(sends
            .update(SendUpdate { id: first.id.clone(), status: "bogus".into(), percent: None, title: None, error: None, playlist: None })
            .is_err());
        let list = sends.list();
        let rows = list["sends"].as_array().unwrap();
        assert_eq!(rows[0]["id"], second.id);
        assert_eq!(rows[1]["status"], "saving");
        assert_eq!(rows[1]["percent"], 100.0);
        assert_eq!(rows[1]["title"], "One");
        assert_eq!(rows[1]["playlist"]["total"], 2);
        for n in 0..40 {
            sends.record(SendRequest { url: format!("https://example.com/{n}"), action: "save".into(), mode: "mp4".into(), quality: "1080".into() });
        }
        assert_eq!(sends.list()["sends"].as_array().unwrap().len(), KEEP);
    }
}

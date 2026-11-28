//! Discord Rich Presence: "Listening to Frequency" with the track, artwork and a
//! time bar on the user's Discord profile.
//!
//! Talks to the local Discord desktop app over its IPC pipe (no Discord login, no
//! server in between). One background thread owns the connection, so a missing or
//! restarting Discord never blocks the UI or a window event: updates are queued, the
//! newest one wins, and while Discord is unreachable the thread retries every 15 s.
//!
//! The Discord application id comes from the build's `.env` (`VITE_DISCORD_CLIENT_ID`)
//! via the page; forks use their own application.

use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::Duration;

use discord_rich_presence::activity::{Activity, ActivityType, Assets, Button, Timestamps};
use discord_rich_presence::{DiscordIpc, DiscordIpcClient};
use serde::Deserialize;

const RETRY: Duration = Duration::from_secs(15);

/// What the page reports while something plays.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    client_id: String,
    title: String,
    artist: Option<String>,
    /// https artwork; Discord shows external images as the large image.
    image: Option<String>,
    /// Unix milliseconds when the track (virtually) started, and when it ends.
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    button_label: Option<String>,
    button_url: Option<String>,
}

enum Message {
    Set(Presence),
    Clear,
}

pub struct DiscordState(Mutex<Option<Sender<Message>>>);

impl Default for DiscordState {
    fn default() -> Self {
        let (tx, rx) = channel::<Message>();
        std::thread::Builder::new()
            .name("discord-presence".into())
            .spawn(move || worker(rx))
            .ok();
        DiscordState(Mutex::new(Some(tx)))
    }
}

impl DiscordState {
    fn send(&self, message: Message) {
        if let Ok(guard) = self.0.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.send(message);
            }
        }
    }
}

/// Discord rejects texts shorter than 2 or longer than 128 characters.
fn fit(text: &str) -> String {
    let mut out: String = text.trim().chars().take(128).collect();
    while out.chars().count() < 2 {
        out.push(' ');
    }
    out
}

fn worker(rx: std::sync::mpsc::Receiver<Message>) {
    let mut client: Option<(String, DiscordIpcClient)> = None;
    // The newest presence that still has to reach Discord (None = clear it).
    let mut pending: Option<Option<Presence>> = None;

    loop {
        match rx.recv_timeout(RETRY) {
            Ok(message) => {
                // Only the newest of a burst of updates matters.
                let mut latest = message;
                while let Ok(newer) = rx.try_recv() {
                    latest = newer;
                }
                pending = Some(match latest {
                    Message::Set(p) => Some(p),
                    Message::Clear => None,
                });
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }

        let Some(want) = pending.clone() else { continue };
        if apply(&mut client, want.as_ref()) {
            pending = None;
        }
    }

    if let Some((_, mut c)) = client {
        let _ = c.clear_activity();
        let _ = c.close();
    }
}

/// Sends one presence (or a clear). False when Discord isn't reachable: retried later.
fn apply(client: &mut Option<(String, DiscordIpcClient)>, want: Option<&Presence>) -> bool {
    let Some(p) = want else {
        return match client.as_mut() {
            Some((_, c)) => c.clear_activity().is_ok() || drop_client(client),
            None => true, // nothing shown, nothing to clear
        };
    };

    // (Re)connect for this application id.
    if client.as_ref().map(|(id, _)| id != &p.client_id).unwrap_or(true) {
        if let Some((_, mut old)) = client.take() {
            let _ = old.close();
        }
        let mut c = DiscordIpcClient::new(&p.client_id);
        if c.connect().is_err() {
            return false;
        }
        *client = Some((p.client_id.clone(), c));
    }

    let title = fit(&crate::commands::clean_title(&p.title));
    let artist = p.artist.as_deref().map(|a| fit(&format!("by {a}")));
    let mut activity = Activity::new().activity_type(ActivityType::Listening).details(&title);
    if let Some(a) = &artist {
        activity = activity.state(a);
    }

    let large = p.image.as_deref().filter(|u| u.starts_with("https://")).unwrap_or("logo");
    activity = activity.assets(Assets::new().large_image(large).large_text(&title));

    if let Some(start) = p.start_ms {
        let mut t = Timestamps::new().start(start);
        if let Some(end) = p.end_ms.filter(|end| *end > start) {
            t = t.end(end);
        }
        activity = activity.timestamps(t);
    }

    if let (Some(label), Some(url)) = (&p.button_label, &p.button_url) {
        if url.starts_with("https://") {
            activity = activity.buttons(vec![Button::new(fit(label), url)]);
        }
    }

    match client.as_mut() {
        Some((_, c)) => c.set_activity(activity).is_ok() || drop_client(client),
        None => false,
    }
}

/// The pipe broke (Discord quit or restarted): reconnect on the next try.
fn drop_client(client: &mut Option<(String, DiscordIpcClient)>) -> bool {
    if let Some((_, mut c)) = client.take() {
        let _ = c.close();
    }
    false
}

/// Shows a track on the user's Discord profile. Async: never runs on the main thread.
#[tauri::command]
pub async fn discord_presence(state: tauri::State<'_, DiscordState>, presence: Presence) -> Result<(), ()> {
    state.send(Message::Set(presence));
    Ok(())
}

/// Removes it (paused, stopped, setting off, app quitting).
#[tauri::command]
pub async fn discord_clear(state: tauri::State<'_, DiscordState>) -> Result<(), ()> {
    state.send(Message::Clear);
    Ok(())
}

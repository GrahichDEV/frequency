//! "Phone app (anywhere)": the Frequency phone app reaches this PC from anywhere, also
//! over mobile data, with no port forwarding, Tailscale or account.
//!
//! Frequency runs an [iroh](https://github.com/n0-computer/iroh) endpoint: an encrypted
//! QUIC connection straight to the phone when the networks allow it (UDP hole punching),
//! and through the relay at relay.lagano.dev otherwise. Devices find each other through
//! dns.lagano.dev (pkarr). Either way the traffic is end-to-end encrypted between phone and
//! PC; the relay only passes on packets it can't read.
//!
//! A phone has to prove the pairing secret from the QR code before it may send anything
//! (`forward.rs`); its requests then go to the phone server's own routes in-process
//! (`server::router`), restricted to what the app needs. This does not need "Stream to
//! devices on your Wi-Fi": nothing listens on a TCP port for it.
//!
//! Until 0.7.0 this was the "Remote access" add-on (id `remote`). `migrate` takes over its
//! key and pairing secret, so phones paired with it keep working.
//!
//! The protocol pieces (`pairing.rs`, `wire.rs`, the constants below) are copies of
//! `frequency-remote-core`, which the phone app is built from. They must stay compatible.

mod forward;
mod pairing;
mod state;
mod wire;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::addons::firewall::{self, FirewallStatus};

/// The ALPN both sides speak. Bump the number for an incompatible wire change.
pub const ALPN: &[u8] = b"frequency-remote/1";

/// The relay that carries traffic when phone and PC can't connect directly.
pub const RELAY_URL: &str = "https://relay.lagano.dev";

/// Where devices publish and look up each other's addresses (iroh-dns-server, pkarr over HTTPS).
pub const DISCOVERY_URL: &str = "https://dns.lagano.dev/pkarr";

/// How long switching on may take to bind the endpoint before it gives up.
const BIND_TIMEOUT: Duration = Duration::from_secs(20);

/// An iroh endpoint builder that uses our relay and discovery servers (the phone app
/// uses the same ones, so they always find each other).
pub fn endpoint_builder() -> iroh::endpoint::Builder {
    use iroh::address_lookup::{PkarrPublisher, PkarrResolver};
    let relay: iroh::RelayUrl = RELAY_URL.parse().expect("RELAY_URL is a valid URL");
    let discovery: url::Url = DISCOVERY_URL.parse().expect("DISCOVERY_URL is a valid URL");
    iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
        .address_lookup(PkarrPublisher::builder(discovery.clone()))
        .address_lookup(PkarrResolver::builder(discovery))
        .relay_mode(iroh::RelayMode::Custom(iroh::RelayMap::from(relay)))
}

#[derive(Default)]
pub struct RemoteState {
    /// Serialises switching on and off; `Some` while the endpoint runs.
    running: tokio::sync::Mutex<Option<Arc<state::Remote>>>,
    /// Why the last start failed, for Settings.
    error: Mutex<Option<String>>,
}

impl RemoteState {
    fn set_error(&self, error: Option<String>) {
        if let Ok(mut slot) = self.error.lock() {
            *slot = error;
        }
    }

    fn error(&self) -> Option<String> {
        self.error.lock().ok().and_then(|slot| slot.clone())
    }
}

/// `<app data>/remote/`: `endpoint-key.bin` and `pairing.json`.
fn data_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("remote")
}

async fn start(app: &AppHandle) -> Result<(), String> {
    let remote_state = app.state::<RemoteState>();
    let mut running = remote_state.running.lock().await;
    if running.is_some() {
        return Ok(());
    }
    let dir = data_dir(app);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    let secret_key = state::load_or_create_key(&dir)?;
    let endpoint = tokio::time::timeout(
        BIND_TIMEOUT,
        endpoint_builder().secret_key(secret_key).alpns(vec![ALPN.to_vec()]).bind(),
    )
    .await
    .map_err(|_| "Networking didn't start in time. Try again.".to_string())?
    .map_err(|e| format!("Networking didn't start: {e}"))?;

    let phone = app.state::<super::PhoneState>();
    super::ensure_key(app, &phone)?;
    let shared = super::server::Shared::new(app.clone(), phone.key.clone(), phone.sends.clone());
    let router = super::server::router(shared.clone());
    let remote = match state::Remote::new(dir, endpoint.clone(), router, shared, phone.key.clone()) {
        Ok(remote) => remote,
        Err(error) => {
            endpoint.close().await;
            return Err(error);
        }
    };
    eprintln!("remote: endpoint id {}", remote.endpoint.id());
    tauri::async_runtime::spawn(forward::accept_loop(remote.clone()));
    *running = Some(remote);
    Ok(())
}

async fn stop(app: &AppHandle) {
    let remote_state = app.state::<RemoteState>();
    let Some(remote) = remote_state.running.lock().await.take() else { return };
    remote.shared.close();
    if let Ok(mut phones) = remote.phones.lock() {
        for phone in phones.drain(..) {
            phone.conn.close(0u32.into(), b"switched off");
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), remote.endpoint.close()).await;
}

async fn status(app: &AppHandle) -> Value {
    let remote_state = app.state::<RemoteState>();
    let running = remote_state.running.lock().await.clone();
    let settings = crate::commands::read_settings(app);
    let mut answer = json!({
        "enabled": running.is_some(),
        "error": if running.is_some() { None } else { remote_state.error() },
        "notice": settings.remote_notice,
        "pairing": null,
    });
    if let Some(remote) = running {
        answer["pairing"] = remote.pairing_info();
    }
    answer
}

fn save_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let mut settings = crate::commands::read_settings(app);
    if settings.remote_enabled != enabled {
        settings.remote_enabled = enabled;
        crate::commands::write_settings(app, &settings)?;
    }
    Ok(())
}

/// Frequency's own program, which the firewall rule is for.
fn program() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| format!("Frequency couldn't find its own program: {e}"))
}

/// The first time the feature is switched on, ask Windows once for the inbound UDP rule
/// (one UAC prompt), in the background. Settings offers it again if the user said no.
fn ask_firewall_once(app: &AppHandle) {
    let mut settings = crate::commands::read_settings(app);
    if settings.remote_firewall_asked {
        return;
    }
    settings.remote_firewall_asked = true;
    if crate::commands::write_settings(app, &settings).is_err() {
        return;
    }
    let Ok(program) = program() else { return };
    std::thread::spawn(move || {
        if firewall::status(&program) == FirewallStatus::Blocked {
            if let Err(error) = firewall::allow(firewall::APP_RULE, &program) {
                eprintln!("remote: firewall: {error}");
            }
        }
    });
}

/// Starts the endpoint at launch when the user left the feature on (in the background).
pub fn restore(app: &AppHandle) {
    if !crate::commands::read_settings(app).remote_enabled {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = start(&app).await;
        let remote_state = app.state::<RemoteState>();
        match result {
            Ok(()) => remote_state.set_error(None),
            Err(error) => {
                eprintln!("remote: {error}");
                remote_state.set_error(Some(error));
            }
        }
    });
}

/// One-time move from the "Remote access" add-on (0.6) to the built-in feature. Runs at
/// startup before any add-on starts, and is safe to run on every start:
///
/// 1. If Frequency has no remote key of its own yet and the add-on's data folder has one,
///    its `endpoint-key.bin` and `pairing.json` are copied (never moved) to
///    `<app data>/remote/`. Same endpoint id and secret: paired phones keep working.
/// 2. If the add-on is installed and switched on, it is switched off (its files stay),
///    the built-in feature is switched on instead, and Settings shows a one-time notice.
pub fn migrate(app: &AppHandle) {
    let legacy = crate::addons::legacy_remote(app);
    let ours = data_dir(app);
    if state::read_key(&ours).is_none() {
        if let Some(key) = state::read_key(&legacy.data_dir) {
            match import(&legacy.data_dir, &ours) {
                Ok(()) => eprintln!("remote: took over the add-on's endpoint {}", key.public()),
                Err(error) => eprintln!("remote: could not take over the add-on's pairing: {error}"),
            }
        }
    }
    if legacy.installed && legacy.enabled {
        if let Err(error) = crate::addons::disable_legacy_remote(app) {
            eprintln!("remote: could not switch the add-on off: {error}");
            return;
        }
        let mut settings = crate::commands::read_settings(app);
        settings.remote_enabled = true;
        settings.remote_notice = true;
        if let Err(error) = crate::commands::write_settings(app, &settings) {
            eprintln!("remote: {error}");
        }
    }
}

/// Copies the key, and the pairing secret when there is a valid one.
fn import(from: &std::path::Path, to: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    if state::read_secret(from).is_some() {
        let bytes = std::fs::read(from.join(state::PAIRING_FILE)).map_err(|e| e.to_string())?;
        state::write_atomic(&to.join(state::PAIRING_FILE), &bytes)?;
    }
    // The key last: it is what marks the import as done.
    let bytes = std::fs::read(from.join(state::KEY_FILE)).map_err(|e| e.to_string())?;
    state::write_atomic(&to.join(state::KEY_FILE), &bytes)
}

// -- commands -------------------------------------------------------------------

/// `{enabled, error, notice, pairing: {uri, nodeId, name, relay, online, phones} | null}`.
#[tauri::command]
pub async fn remote_status(app: AppHandle) -> Result<Value, String> {
    Ok(status(&app).await)
}

#[tauri::command]
pub async fn remote_set_enabled(app: AppHandle, enabled: bool) -> Result<Value, String> {
    let remote_state = app.state::<RemoteState>();
    if enabled {
        if let Err(error) = start(&app).await {
            remote_state.set_error(Some(error.clone()));
            return Err(error);
        }
        remote_state.set_error(None);
        save_enabled(&app, true)?;
        ask_firewall_once(&app);
    } else {
        stop(&app).await;
        remote_state.set_error(None);
        save_enabled(&app, false)?;
    }
    Ok(status(&app).await)
}

/// A new pairing secret: every paired phone has to scan again. The endpoint id stays.
#[tauri::command]
pub async fn remote_new_pairing(app: AppHandle) -> Result<Value, String> {
    let running = app.state::<RemoteState>().running.lock().await.clone();
    let remote = running.ok_or("Switch on Phone app (anywhere) first.")?;
    remote.renew_secret()?;
    Ok(status(&app).await)
}

#[tauri::command]
pub async fn remote_dismiss_notice(app: AppHandle) -> Result<(), String> {
    let mut settings = crate::commands::read_settings(&app);
    if settings.remote_notice {
        settings.remote_notice = false;
        crate::commands::write_settings(&app, &settings)?;
    }
    Ok(())
}

/// Whether Windows lets direct connections reach Frequency.
#[tauri::command]
pub async fn remote_firewall_status() -> Result<FirewallStatus, String> {
    tauri::async_runtime::spawn_blocking(|| Ok(firewall::status(&program()?)))
        .await
        .map_err(|e| e.to_string())?
}

/// Asks Windows (UAC prompt) for Frequency's inbound UDP rule, then reports again.
#[tauri::command]
pub async fn remote_firewall_allow() -> Result<FirewallStatus, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let program = program()?;
        firewall::allow(firewall::APP_RULE, &program)?;
        Ok(firewall::status(&program))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_the_add_on_pairing_unchanged() {
        let root = std::env::temp_dir().join(format!("frequency-remote-import-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (from, to) = (root.join("addons-data").join("remote"), root.join("remote"));
        std::fs::create_dir_all(&from).unwrap();
        let key = state::load_or_create_key(&from).unwrap();
        std::fs::write(from.join(state::PAIRING_FILE), r#"{"version":1,"secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"}"#).unwrap();
        import(&from, &to).unwrap();
        assert_eq!(state::read_key(&to).unwrap().public(), key.public());
        assert_eq!(state::read_secret(&to), state::read_secret(&from));
        assert!(state::read_secret(&to).is_some());
        // The add-on's own files stay.
        assert!(from.join(state::KEY_FILE).is_file() && from.join(state::PAIRING_FILE).is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn links_match_the_phone_app_format() {
        let node = iroh::SecretKey::from_bytes(&[9u8; 32]).public();
        let link = pairing::Pairing { node, secret: [1u8; 32], name: "Frequency on PC".into(), relay: Some(RELAY_URL.parse().unwrap()) }
            .to_uri();
        assert_eq!(
            link,
            format!(
                "frequency-remote://pair?v=1&node={node}&secret=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&name=Frequency%20on%20PC&relay=https%3A%2F%2Frelay.lagano.dev%2F"
            )
        );
        assert_eq!(ALPN, b"frequency-remote/1");
    }
}

//! "Listen on your phone": a small HTTP server on the local network that serves a
//! mobile web player for the library (see `server.rs` and `src-tauri/phone/`).
//!
//! Off by default. When on, Frequency listens on all interfaces (port 47800, or one
//! the OS picks when that is taken) and only answers requests that carry the private
//! key from the QR code. The key lives in `phone.json` in the app data folder so the
//! code keeps working across restarts until the user asks for a new link.
//!
//! "Phone app (anywhere)" (`remote/`) answers the same routes for the Frequency phone
//! app over an encrypted peer-to-peer connection; it works with or without the LAN server.

pub mod remote;
mod sends;
mod server;
mod tailscale;

use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tokio::sync::oneshot;

/// Preferred port; easy to recognise in a firewall list.
const DEFAULT_PORT: u16 = 47800;

#[derive(Default)]
pub struct PhoneState {
    /// Shared with the running server, so a new key takes effect at once.
    key: Arc<RwLock<String>>,
    running: Mutex<Option<Running>>,
    /// Links sent from the phone, and the title bar choices they default to.
    sends: Arc<sends::Sends>,
}

struct Running {
    port: u16,
    stop: oneshot::Sender<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneAddress {
    pub ip: String,
    pub name: String,
    /// "lan" (same Wi-Fi) or "tailscale" (reachable from anywhere in the tailnet).
    pub kind: &'static str,
    /// What goes into the link: the IP, or the MagicDNS name for Tailscale when known.
    pub host: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneStatus {
    pub enabled: bool,
    pub port: Option<u16>,
    pub addresses: Vec<PhoneAddress>,
    /// The private key that goes into `?k=` of the link.
    pub url_key: String,
}

#[derive(Serialize, Deserialize, Default)]
struct KeyFile {
    key: String,
}

fn key_file(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("phone.json")
}

/// 32 random bytes, base64url without padding (43 characters).
fn fresh_key() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("No random numbers available: {e}"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

fn save_key(app: &AppHandle, key: &str) -> Result<(), String> {
    let file = key_file(app);
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(&KeyFile { key: key.to_string() }).map_err(|e| e.to_string())?;
    std::fs::write(&file, json).map_err(|e| format!("Could not save the phone link: {e}"))
}

/// The current key, created (and saved) on first use.
fn ensure_key(app: &AppHandle, state: &PhoneState) -> Result<String, String> {
    if let Ok(key) = state.key.read() {
        if !key.is_empty() {
            return Ok(key.clone());
        }
    }
    let stored = std::fs::read_to_string(key_file(app))
        .ok()
        .and_then(|text| serde_json::from_str::<KeyFile>(&text).ok())
        .map(|file| file.key)
        .filter(|key| key.len() >= 32);
    let key = match stored {
        Some(key) => key,
        None => {
            let key = fresh_key()?;
            save_key(app, &key)?;
            key
        }
    };
    if let Ok(mut slot) = state.key.write() {
        *slot = key.clone();
    }
    Ok(key)
}

/// Adapters that only exist for VMs, containers or VPNs: a phone can't reach them.
fn is_virtual(name: &str) -> bool {
    let lower = name.to_lowercase();
    [
        "vethernet", "virtualbox", "vmware", "hyper-v", "wsl", "docker", "loopback", "vpn",
        "tailscale", "zerotier", "wireguard", "nordlynx", "openvpn", "tap-", "npcap", "bluetooth",
    ]
    .iter()
    .any(|word| lower.contains(word))
}

fn is_private(ip: &Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b))
}

/// Private IPv4 addresses a phone on the same Wi-Fi can reach, the likely one first.
fn lan_addresses() -> Vec<PhoneAddress> {
    let mut found: Vec<(u8, PhoneAddress)> = Vec::new();
    if let Ok(list) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in list {
            let IpAddr::V4(v4) = ip else { continue };
            if v4.is_loopback() || v4.is_link_local() || !is_private(&v4) || is_virtual(&name) {
                continue;
            }
            if found.iter().any(|(_, known)| known.ip == v4.to_string()) {
                continue;
            }
            let lower = name.to_lowercase();
            let rank = if lower.contains("wi-fi") || lower.contains("wlan") || lower.contains("wireless") {
                0
            } else if lower.contains("ethernet") || lower.starts_with("eth") || lower.starts_with("en") {
                1
            } else {
                2
            };
            // 192.168.56.x is VirtualBox's host-only network: keep it, but last.
            let host_only = v4.octets()[..3] == [192, 168, 56];
            let rank = if host_only { 9 } else { rank * 2 + u8::from(v4.octets()[0] != 192) };
            found.push((
                rank,
                PhoneAddress { ip: v4.to_string(), host: v4.to_string(), name, kind: "lan" },
            ));
        }
    }
    found.sort_by_key(|(rank, _)| *rank);
    found.into_iter().map(|(_, address)| address).collect()
}

/// Wi-Fi/LAN addresses first, then the Tailscale address (works from anywhere).
fn all_addresses() -> Vec<PhoneAddress> {
    let mut list = lan_addresses();
    if let Some(net) = tailscale::detect() {
        if !list.iter().any(|a| a.ip == net.ip) {
            list.push(PhoneAddress {
                host: net.dns_name.clone().unwrap_or_else(|| net.ip.clone()),
                ip: net.ip,
                name: net.dns_name.unwrap_or(net.adapter),
                kind: "tailscale",
            });
        }
    }
    list
}

fn status(app: &AppHandle, state: &PhoneState) -> Result<PhoneStatus, String> {
    let url_key = ensure_key(app, state)?;
    let port = state
        .running
        .lock()
        .ok()
        .and_then(|running| running.as_ref().map(|r| r.port));
    Ok(PhoneStatus {
        enabled: port.is_some(),
        port,
        addresses: if port.is_some() { all_addresses() } else { Vec::new() },
        url_key,
    })
}

/// Binds the listener now (so a failure reaches the UI) and serves on the Tauri runtime.
fn start(app: &AppHandle, state: &PhoneState) -> Result<(), String> {
    let mut running = state.running.lock().map_err(|_| "Phone server state is unavailable".to_string())?;
    if running.is_some() {
        return Ok(());
    }
    ensure_key(app, state)?;
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, DEFAULT_PORT)))
        .or_else(|_| TcpListener::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))))
        .map_err(|e| format!("Could not open a port for the phone player: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();

    let (stop, stopped) = oneshot::channel();
    let shared = server::Shared::new(app.clone(), state.key.clone(), state.sends.clone());
    tauri::async_runtime::spawn(server::serve(listener, shared, stopped));
    *running = Some(Running { port, stop });
    Ok(())
}

fn stop(state: &PhoneState) {
    if let Ok(mut running) = state.running.lock() {
        if let Some(server) = running.take() {
            let _ = server.stop.send(());
        }
    }
}

/// The phone server as seen from this PC (`http://127.0.0.1:<port>`) and its key,
/// while it runs. Only for add-ons with the `remote-access` capability.
pub fn local_access(app: &AppHandle) -> Option<(String, String)> {
    let state = app.try_state::<PhoneState>()?;
    let port = state.running.lock().ok()?.as_ref()?.port;
    let key = ensure_key(app, &state).ok()?;
    Some((format!("http://127.0.0.1:{port}"), key))
}

/// Starts the server (and "Phone app (anywhere)") at launch when the user left them on.
pub fn restore(app: &AppHandle) {
    remote::restore(app);
    if crate::commands::read_settings(app).phone_enabled {
        let state = app.state::<PhoneState>();
        if let Err(error) = start(app, &state) {
            eprintln!("phone: {error}");
        }
        crate::addons::phone_changed(app);
    }
}

#[tauri::command]
pub fn phone_status(app: AppHandle, state: State<'_, PhoneState>) -> Result<PhoneStatus, String> {
    status(&app, &state)
}

#[tauri::command]
pub fn phone_set_enabled(
    app: AppHandle,
    state: State<'_, PhoneState>,
    enabled: bool,
) -> Result<PhoneStatus, String> {
    if enabled {
        start(&app, &state)?;
    } else {
        stop(&state);
    }
    crate::addons::phone_changed(&app);
    let mut settings = crate::commands::read_settings(&app);
    if settings.phone_enabled != enabled {
        settings.phone_enabled = enabled;
        crate::commands::write_settings(&app, &settings)?;
    }
    status(&app, &state)
}

/// Replaces the key: the old QR code and every phone signed in with it stop working.
#[tauri::command]
pub fn phone_new_key(app: AppHandle, state: State<'_, PhoneState>) -> Result<PhoneStatus, String> {
    let key = fresh_key()?;
    save_key(&app, &key)?;
    if let Ok(mut slot) = state.key.write() {
        *slot = key;
    }
    crate::addons::phone_changed(&app);
    status(&app, &state)
}

/// The main window reports the title bar's Save/Stream, format and quality choices,
/// which the phone's "Add" tab starts from (and which `POST /api/send` validates against).
#[tauri::command]
pub fn phone_set_send_defaults(state: State<'_, PhoneState>, defaults: sends::SendDefaults) {
    state.sends.set_defaults(defaults);
}

/// Progress of a link sent from the phone, as the main window works on it.
#[tauri::command]
pub fn phone_send_update(state: State<'_, PhoneState>, update: sends::SendUpdate) -> Result<(), String> {
    state.sends.update(update)
}

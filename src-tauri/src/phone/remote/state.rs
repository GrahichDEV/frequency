//! What the remote server keeps: its iroh key and pairing secret (in `<app data>/remote/`),
//! the phone server's routes it answers with, and the phones connected now.
//!
//! The two files have the same names and format as the old Remote access add-on's
//! (`addons-data/remote/`), so `migrate` can simply copy them over.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use axum::Router;
use iroh::endpoint::Connection;
use iroh::{Endpoint, EndpointId, SecretKey};
use serde_json::{json, Value};

use super::pairing::{self, Pairing, SECRET_LEN};
use crate::phone::server::Shared;

pub const KEY_FILE: &str = "endpoint-key.bin";
pub const PAIRING_FILE: &str = "pairing.json";
/// Failed pairing proofs per minute before further phones are turned away for the rest of it.
const MAX_FAILURES: u32 = 20;

pub struct Phone {
    pub id: EndpointId,
    pub conn: Connection,
    pub since: Instant,
    pub client: String,
}

pub struct Remote {
    data_dir: PathBuf,
    pub endpoint: Endpoint,
    pub name: String,
    secret: RwLock<[u8; SECRET_LEN]>,
    /// The phone server's routes (same key check, same handlers), called in-process.
    pub router: Router,
    /// That router's state: closing it ends media streams still running.
    pub shared: Arc<Shared>,
    /// The phone key, added as the `frequency_key` cookie to every forwarded request.
    pub key: Arc<RwLock<String>>,
    pub phones: Mutex<Vec<Phone>>,
    failures: Mutex<(Instant, u32)>,
}

/// Writes through a temporary file, so a crash never leaves half a file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temp = path.with_extension("tmp");
    std::fs::write(&temp, bytes).map_err(|e| format!("could not write {}: {e}", temp.display()))?;
    std::fs::rename(&temp, path).map_err(|e| format!("could not save {}: {e}", path.display()))
}

/// A stored iroh key, if the file holds one.
pub fn read_key(dir: &Path) -> Option<SecretKey> {
    let bytes = std::fs::read(dir.join(KEY_FILE)).ok()?;
    let bytes = <[u8; 32]>::try_from(bytes.as_slice()).ok()?;
    Some(SecretKey::from_bytes(&bytes))
}

/// A stored pairing secret, if the file holds one.
pub fn read_secret(dir: &Path) -> Option<[u8; SECRET_LEN]> {
    std::fs::read_to_string(dir.join(PAIRING_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("secret").and_then(Value::as_str).and_then(pairing::decode_bytes))
        .and_then(|bytes| <[u8; SECRET_LEN]>::try_from(bytes.as_slice()).ok())
}

/// The endpoint's secret key: its id (the "node" in the QR) stays the same across starts.
pub fn load_or_create_key(dir: &Path) -> Result<SecretKey, String> {
    if let Some(key) = read_key(dir) {
        return Ok(key);
    }
    let key = SecretKey::generate();
    write_atomic(&dir.join(KEY_FILE), &key.to_bytes())?;
    Ok(key)
}

fn load_or_create_secret(dir: &Path) -> Result<[u8; SECRET_LEN], String> {
    match read_secret(dir) {
        Some(secret) => Ok(secret),
        None => save_new_secret(dir),
    }
}

fn save_new_secret(dir: &Path) -> Result<[u8; SECRET_LEN], String> {
    let secret = Pairing::new_secret()?;
    let json = json!({ "version": 1, "secret": pairing::encode_bytes(&secret) });
    write_atomic(&dir.join(PAIRING_FILE), json.to_string().as_bytes())?;
    Ok(secret)
}

fn computer_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .map(|name| format!("Frequency on {name}"))
        .unwrap_or_else(|_| "Frequency".into())
}

/// A stand-in client address for a phone (`fdxx:…`, unique local IPv6 made from its
/// endpoint id). The phone server rate-limits per address, so each phone gets its own.
pub fn phone_address(phone: &EndpointId) -> SocketAddr {
    let mut bytes = [0u8; 16];
    bytes[0] = 0xfd;
    bytes[1..].copy_from_slice(&phone.as_bytes()[..15]);
    SocketAddr::from((std::net::Ipv6Addr::from(bytes), 0))
}

impl Remote {
    pub fn new(
        data_dir: PathBuf,
        endpoint: Endpoint,
        router: Router,
        shared: Arc<Shared>,
        key: Arc<RwLock<String>>,
    ) -> Result<Arc<Self>, String> {
        let secret = load_or_create_secret(&data_dir)?;
        Ok(Arc::new(Remote {
            data_dir,
            endpoint,
            name: computer_name(),
            secret: RwLock::new(secret),
            router,
            shared,
            key,
            phones: Mutex::new(Vec::new()),
            failures: Mutex::new((Instant::now(), 0)),
        }))
    }

    pub fn secret(&self) -> [u8; SECRET_LEN] {
        *self.secret.read().expect("secret lock")
    }

    pub fn phone_key(&self) -> Option<String> {
        self.key.read().ok().map(|key| key.clone()).filter(|key| !key.is_empty())
    }

    /// A new secret: the old QR code stops working and connected phones are dropped.
    pub fn renew_secret(&self) -> Result<(), String> {
        let secret = save_new_secret(&self.data_dir)?;
        if let Ok(mut slot) = self.secret.write() {
            *slot = secret;
        }
        if let Ok(mut phones) = self.phones.lock() {
            for phone in phones.drain(..) {
                phone.conn.close(2u32.into(), b"pairing renewed");
            }
        }
        Ok(())
    }

    pub fn too_many_failures(&self) -> bool {
        let Ok(failures) = self.failures.lock() else { return false };
        failures.0.elapsed() < Duration::from_secs(60) && failures.1 >= MAX_FAILURES
    }

    pub fn failed(&self) {
        if let Ok(mut failures) = self.failures.lock() {
            if failures.0.elapsed() >= Duration::from_secs(60) {
                *failures = (Instant::now(), 0);
            }
            failures.1 += 1;
        }
    }

    /// The pairing link, whether the PC is online, and the phones connected now.
    pub fn pairing_info(&self) -> Value {
        let addr = self.endpoint.addr();
        let relay = addr.relay_urls().next().cloned();
        let pairing = Pairing { node: self.endpoint.id(), secret: self.secret(), name: self.name.clone(), relay: relay.clone() };
        let phones: Vec<Value> = self
            .phones
            .lock()
            .map(|phones| {
                phones
                    .iter()
                    .filter(|phone| phone.conn.close_reason().is_none())
                    .map(|phone| {
                        let (kind, rtt) = path_kind(&phone.conn);
                        json!({
                            "id": phone.id.fmt_short().to_string(),
                            "client": phone.client,
                            "path": kind,
                            "rttMs": rtt,
                            "seconds": phone.since.elapsed().as_secs(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        json!({
            "uri": pairing.to_uri(),
            "nodeId": self.endpoint.id().to_string(),
            "name": self.name,
            "relay": relay.map(|url| url.to_string()),
            "online": addr.relay_urls().next().is_some(),
            "directAddresses": addr.ip_addrs().map(|ip| ip.to_string()).collect::<Vec<_>>(),
            "phones": phones,
        })
    }
}

/// "direct" or "relay" for the connection's selected path, and its round trip in ms.
pub fn path_kind(conn: &Connection) -> (&'static str, Option<u64>) {
    let paths = conn.paths();
    for path in paths.iter() {
        if path.is_selected() {
            let kind = if path.is_ip() { "direct" } else { "relay" };
            return (kind, Some(path.rtt().as_millis() as u64));
        }
    }
    ("none", None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_key_and_secret_in_the_add_on_format() {
        let dir = std::env::temp_dir().join(format!("frequency-remote-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let key = load_or_create_key(&dir).unwrap();
        assert_eq!(std::fs::read(dir.join(KEY_FILE)).unwrap().len(), 32);
        assert_eq!(load_or_create_key(&dir).unwrap().public(), key.public());
        let secret = load_or_create_secret(&dir).unwrap();
        let text = std::fs::read_to_string(dir.join(PAIRING_FILE)).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["version"], 1);
        assert_eq!(read_secret(&dir), Some(secret));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn phones_get_their_own_address() {
        let one = SecretKey::generate().public();
        let two = SecretKey::generate().public();
        assert_ne!(phone_address(&one).ip(), phone_address(&two).ip());
        assert_eq!(phone_address(&one), phone_address(&one));
        assert!(matches!(phone_address(&one).ip(), std::net::IpAddr::V6(ip) if ip.octets()[0] == 0xfd));
    }
}

//! Tailscale: reaching the phone server from anywhere, without port forwarding.
//!
//! When the PC is in a tailnet, the phone (also in the tailnet) can open the server at
//! the PC's Tailscale address from any network. Detection is two-step:
//! - the adapter address (an interface named "Tailscale", or an IPv4 in 100.64.0.0/10,
//!   Tailscale's CGNAT range) is read instantly;
//! - the MagicDNS name (e.g. `pc.tailnet.ts.net`, stable when the IP changes) and whether
//!   Tailscale is actually connected come from `tailscale status --json`. That runs on a
//!   background thread and is cached, so the UI never waits for it.

use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const CACHE_FOR: Duration = Duration::from_secs(30);
const CLI_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Tailnet {
    pub ip: String,
    /// MagicDNS name without the trailing dot, when the CLI could tell.
    pub dns_name: Option<String>,
    pub adapter: String,
}

#[derive(Clone)]
struct CliInfo {
    running: bool,
    dns_name: Option<String>,
    ip: Option<String>,
}

static CLI_CACHE: Mutex<Option<(Instant, Option<CliInfo>)>> = Mutex::new(None);
static REFRESHING: Mutex<bool> = Mutex::new(false);

/// 100.64.0.0/10 — the shared address space Tailscale assigns from.
pub fn is_tailscale_ip(ip: &Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

/// The PC's Tailscale address, if it is in a tailnet. Never blocks on the CLI.
pub fn detect() -> Option<Tailnet> {
    let adapter = adapter_address();
    let cli = cached_cli();

    // The CLI knows best: if it says Tailscale is stopped, hide the entry even when an
    // old adapter address is still listed.
    if let Some(info) = &cli {
        if !info.running {
            return None;
        }
    }

    let (ip, name) = match (adapter, cli.as_ref().and_then(|c| c.ip.clone())) {
        (Some((name, ip)), _) => (ip, name),
        (None, Some(ip)) => (ip, "Tailscale".to_string()),
        (None, None) => return None,
    };
    Some(Tailnet {
        ip,
        dns_name: cli.and_then(|c| c.dns_name),
        adapter: name,
    })
}

fn adapter_address() -> Option<(String, String)> {
    let list = local_ip_address::list_afinet_netifas().ok()?;
    let mut fallback = None;
    for (name, ip) in list {
        let IpAddr::V4(v4) = ip else { continue };
        if !is_tailscale_ip(&v4) {
            continue;
        }
        if name.to_lowercase().contains("tailscale") {
            return Some((name, v4.to_string()));
        }
        fallback.get_or_insert((name, v4.to_string()));
    }
    fallback
}

/// The last CLI answer; starts a background refresh when it's missing or old.
fn cached_cli() -> Option<CliInfo> {
    let (fresh, value) = match CLI_CACHE.lock() {
        Ok(guard) => match guard.as_ref() {
            Some((at, info)) => (at.elapsed() < CACHE_FOR, info.clone()),
            None => (false, None),
        },
        Err(_) => (false, None),
    };
    if !fresh {
        refresh_in_background();
    }
    value
}

fn refresh_in_background() {
    {
        let Ok(mut busy) = REFRESHING.lock() else { return };
        if *busy {
            return;
        }
        *busy = true;
    }
    std::thread::spawn(|| {
        let info = query_cli();
        if let Ok(mut cache) = CLI_CACHE.lock() {
            *cache = Some((Instant::now(), info));
        }
        if let Ok(mut busy) = REFRESHING.lock() {
            *busy = false;
        }
    });
}

fn cli_path() -> Option<PathBuf> {
    let name = if cfg!(windows) { "tailscale.exe" } else { "tailscale" };
    crate::tooling::find_on_path(name).or_else(|| {
        let default = PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe");
        (cfg!(windows) && default.is_file()).then_some(default)
    })
}

/// `tailscale status --json`, with a timeout. None when the CLI isn't installed or fails.
fn query_cli() -> Option<CliInfo> {
    let path = cli_path()?;
    let mut child = crate::tooling::hidden_command(&path)
        .args(["status", "--json"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;

    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() > CLI_TIMEOUT => {
                let _ = child.kill();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => return None,
        }
    }
    let output = child.wait_with_output().ok()?;
    parse_status(&String::from_utf8_lossy(&output.stdout))
}

/// Reads BackendState, Self.DNSName and the first IPv4 of Self.TailscaleIPs.
fn parse_status(json: &str) -> Option<CliInfo> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let running = value.get("BackendState").and_then(|v| v.as_str()) == Some("Running");
    let me = value.get("Self");
    let dns_name = me
        .and_then(|s| s.get("DNSName"))
        .and_then(|v| v.as_str())
        .map(|name| name.trim_end_matches('.').to_string())
        .filter(|name| !name.is_empty());
    let ip = me
        .and_then(|s| s.get("TailscaleIPs"))
        .and_then(|v| v.as_array())
        .and_then(|ips| {
            ips.iter()
                .filter_map(|ip| ip.as_str())
                .find(|ip| ip.parse::<Ipv4Addr>().is_ok())
                .map(str::to_string)
        });
    Some(CliInfo { running, dns_name, ip })
}

#[cfg(test)]
mod tests {
    use super::{is_tailscale_ip, parse_status};

    #[test]
    fn recognises_the_tailscale_range() {
        assert!(is_tailscale_ip(&"100.81.196.4".parse().unwrap()));
        assert!(is_tailscale_ip(&"100.64.0.1".parse().unwrap()));
        assert!(is_tailscale_ip(&"100.127.255.254".parse().unwrap()));
        assert!(!is_tailscale_ip(&"100.128.0.1".parse().unwrap()));
        assert!(!is_tailscale_ip(&"192.168.0.128".parse().unwrap()));
    }

    #[test]
    fn reads_the_status_json() {
        let json = r#"{"BackendState":"Running","Self":{"DNSName":"desk.tail1234.ts.net.","TailscaleIPs":["100.81.196.4","fd7a:115c:a1e0::1"]}}"#;
        let info = parse_status(json).unwrap();
        assert!(info.running);
        assert_eq!(info.dns_name.as_deref(), Some("desk.tail1234.ts.net"));
        assert_eq!(info.ip.as_deref(), Some("100.81.196.4"));

        let stopped = parse_status(r#"{"BackendState":"Stopped","Self":{}}"#).unwrap();
        assert!(!stopped.running && stopped.dns_name.is_none());
    }
}

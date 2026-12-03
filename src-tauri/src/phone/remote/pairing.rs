//! Copied from `frequency-remote-core` (`core/src/pairing.rs`, the crate the phone app is
//! built from). Keep it byte-for-byte compatible with that copy: the pairing link, the
//! proof and the frames are what an already installed phone app speaks.
//!
//! The pairing link and the proof of knowing it.
//!
//! ```text
//! frequency-remote://pair?v=1&node=<PC endpoint id>&secret=<base64url, 32 bytes>&name=<PC name>[&relay=<home relay url>]
//! ```
//!
//! The link reaches the phone only through the QR code (or a paste). On every
//! connection the phone sends `HMAC-SHA256(secret, "frequency-remote/1 auth" || PC id ||
//! phone id)`. The secret itself never crosses the network, and a proof is bound to
//! the two endpoint ids that QUIC/TLS has already authenticated, so it can't be
//! replayed from another device or towards another PC.

use base64::Engine;
use hmac::{Hmac, Mac};
use iroh::{EndpointId, RelayUrl};
use sha2::Sha256;

pub const SCHEME: &str = "frequency-remote";
pub const SECRET_LEN: usize = 32;
const PROOF_LABEL: &[u8] = b"frequency-remote/1 auth";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pairing {
    /// The PC's iroh endpoint id (its public key).
    pub node: EndpointId,
    pub secret: [u8; SECRET_LEN],
    /// A display name for the PC.
    pub name: String,
    /// The PC's home relay when the link was made: a head start for the first dial.
    pub relay: Option<RelayUrl>,
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
}

/// Percent-encodes everything outside the unreserved set (RFC 3986).
fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg_attr(not(test), allow(dead_code))] // the phone parses links, the PC makes them
fn decode(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let hex = bytes.get(i + 1..i + 3).ok_or("Bad escape in the link")?;
                let hex = std::str::from_utf8(hex).map_err(|_| "Bad escape in the link")?;
                out.push(u8::from_str_radix(hex, 16).map_err(|_| "Bad escape in the link")?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| "The link is not valid text".into())
}

fn mac(secret: &[u8; SECRET_LEN], pc: &EndpointId, phone: &EndpointId) -> Hmac<Sha256> {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("HMAC takes keys of any length");
    mac.update(PROOF_LABEL);
    mac.update(pc.as_bytes());
    mac.update(phone.as_bytes());
    mac
}

impl Pairing {
    pub fn new_secret() -> Result<[u8; SECRET_LEN], String> {
        let mut secret = [0u8; SECRET_LEN];
        getrandom::fill(&mut secret).map_err(|e| format!("No random numbers available: {e}"))?;
        Ok(secret)
    }

    pub fn to_uri(&self) -> String {
        let mut uri = format!(
            "{SCHEME}://pair?v=1&node={}&secret={}&name={}",
            self.node,
            b64().encode(self.secret),
            encode(&self.name)
        );
        if let Some(relay) = &self.relay {
            uri.push_str("&relay=");
            uri.push_str(&encode(relay.as_str()));
        }
        uri
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn parse(text: &str) -> Result<Self, String> {
        let rest = text
            .trim()
            .strip_prefix("frequency-remote://pair?")
            .ok_or("That isn't a Frequency pairing link. Scan the QR code under Settings › Listen on your phone.")?;
        let (mut node, mut secret, mut name, mut relay, mut version) = (None, None, None, None, None);
        for pair in rest.split('&') {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let value = decode(value)?;
            match key {
                "v" => version = Some(value),
                "node" => node = Some(value),
                "secret" => secret = Some(value),
                "name" => name = Some(value),
                "relay" => relay = Some(value),
                _ => {}
            }
        }
        if version.as_deref() != Some("1") {
            return Err("This pairing link is from a newer Frequency. Update the phone app.".into());
        }
        let node: EndpointId = node
            .ok_or("The link has no PC id.")?
            .parse()
            .map_err(|_| "The PC id in the link is broken.")?;
        let secret: [u8; SECRET_LEN] = b64()
            .decode(secret.ok_or("The link has no secret.")?)
            .map_err(|_| "The secret in the link is broken.")?
            .try_into()
            .map_err(|_| "The secret in the link has the wrong length.")?;
        let relay = match relay.filter(|url| !url.is_empty()) {
            Some(url) => Some(url.parse::<RelayUrl>().map_err(|_| "The relay in the link is broken.")?),
            None => None,
        };
        Ok(Pairing { node, secret, name: name.unwrap_or_else(|| "Frequency".into()), relay })
    }
}

/// The proof a phone sends on connect (see the module docs).
#[cfg_attr(not(test), allow(dead_code))]
pub fn proof(secret: &[u8; SECRET_LEN], pc: &EndpointId, phone: &EndpointId) -> [u8; 32] {
    mac(secret, pc, phone).finalize().into_bytes().into()
}

/// Checks a proof in constant time.
pub fn verify(secret: &[u8; SECRET_LEN], pc: &EndpointId, phone: &EndpointId, candidate: &[u8]) -> bool {
    mac(secret, pc, phone).verify_slice(candidate).is_ok()
}

pub fn encode_bytes(bytes: &[u8]) -> String {
    b64().encode(bytes)
}

pub fn decode_bytes(text: &str) -> Option<Vec<u8>> {
    b64().decode(text).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_round_trip() {
        let node = iroh::SecretKey::generate().public();
        let pairing = Pairing {
            node,
            secret: [7u8; SECRET_LEN],
            name: "Frequency on Samin's PC & co".into(),
            relay: Some("https://relay.lagano.dev/".parse().unwrap()),
        };
        let uri = pairing.to_uri();
        assert!(uri.starts_with("frequency-remote://pair?v=1&node="));
        assert_eq!(Pairing::parse(&uri).unwrap(), pairing);
        assert!(Pairing::parse("https://example.org").is_err());
        assert!(Pairing::parse(&uri.replace("v=1", "v=2")).is_err());
    }

    #[test]
    fn proofs_are_bound_to_both_ids() {
        let pc = iroh::SecretKey::generate().public();
        let phone = iroh::SecretKey::generate().public();
        let other = iroh::SecretKey::generate().public();
        let secret = [3u8; SECRET_LEN];
        let p = proof(&secret, &pc, &phone);
        assert!(verify(&secret, &pc, &phone, &p));
        assert!(!verify(&secret, &pc, &other, &p));
        assert!(!verify(&[4u8; SECRET_LEN], &pc, &phone, &p));
    }
}

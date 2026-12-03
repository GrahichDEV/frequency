//! Copied from `frequency-remote-core` (`core/src/wire.rs`, the crate the phone app is
//! built from). Keep it byte-for-byte compatible with that copy: the pairing link, the
//! proof and the frames are what an already installed phone app speaks.
//!
//! The wire format over an iroh connection (ALPN [`super::ALPN`]).
//!
//! Every exchange is one bidirectional QUIC stream. Each side starts its half with
//! one *frame* (a big-endian `u32` length, then that many bytes of JSON), followed by
//! raw bytes until the half is finished:
//!
//! ```text
//! first stream of a connection (phone → PC):  frame AuthRequest          | finish
//!                              (PC → phone):  frame AuthResponse         | finish
//! every later stream          (phone → PC):  frame RequestHead  + body  | finish
//!                              (PC → phone):  frame ResponseHead + body  | finish
//! ```
//!
//! Bodies stream: a media response is forwarded chunk by chunk, so a ranged
//! `GET /media/<id>` starts playing before the file is through. Closing the stream
//! early (the player seeks) stops the PC from sending the rest.

use iroh::endpoint::{RecvStream, SendStream};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Frames are small JSON headers; anything bigger is a protocol error.
pub const MAX_FRAME: usize = 64 * 1024;

/// Request headers the phone may send on to Frequency.
pub const REQUEST_HEADERS: &[&str] = &["range", "content-type", "accept", "if-range", "if-none-match", "if-modified-since"];
/// Response headers Frequency's answer keeps on the way back.
pub const RESPONSE_HEADERS: &[&str] = &[
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
    "cache-control",
];

#[derive(Serialize, Deserialize, Debug)]
pub struct AuthRequest {
    /// base64url of [`super::pairing::proof`].
    pub proof: String,
    /// Free text for logs ("frequency-remote-android 0.1.0").
    #[serde(default)]
    pub client: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct AuthResponse {
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
    /// The PC's name, for the phone's header.
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RequestHead {
    pub method: String,
    /// Path and query on Frequency's phone server, e.g. `/media/abc123`.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ResponseHead {
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
}

impl ResponseHead {
    #[allow(dead_code)] // used by the phone side
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// A response with a JSON error body (the shape Frequency uses too).
    pub fn error(status: u16) -> Self {
        ResponseHead { status, headers: vec![("content-type".into(), "application/json".into())] }
    }
}

pub async fn write_frame<T: Serialize>(send: &mut SendStream, value: &T) -> Result<(), String> {
    let json = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if json.len() > MAX_FRAME {
        return Err("frame too large".into());
    }
    send.write_all(&(json.len() as u32).to_be_bytes()).await.map_err(|e| e.to_string())?;
    send.write_all(&json).await.map_err(|e| e.to_string())
}

pub async fn read_frame<T: DeserializeOwned>(recv: &mut RecvStream) -> Result<T, String> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await.map_err(|e| format!("reading a frame: {e}"))?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err("frame too large".into());
    }
    let mut json = vec![0u8; len];
    recv.read_exact(&mut json).await.map_err(|e| format!("reading a frame: {e}"))?;
    serde_json::from_slice(&json).map_err(|e| format!("bad frame: {e}"))
}

/// Keeps only the headers in `allowed` (names compared without case).
pub fn filter_headers<'a>(
    headers: impl IntoIterator<Item = (&'a str, &'a str)>,
    allowed: &[&str],
) -> Vec<(String, String)> {
    headers
        .into_iter()
        .filter(|(name, _)| allowed.iter().any(|ok| ok.eq_ignore_ascii_case(name)))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.to_string()))
        .collect()
}

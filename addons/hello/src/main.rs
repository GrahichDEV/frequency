//! "Hello", the example add-on for Frequency (protocol v1, see docs/addons.md).
//!
//! It binds 127.0.0.1 on a port the OS picks, prints the ready line, and answers:
//!   GET  /v1/health     {"ok":true,"version":"1.0.0"}
//!   POST /v1/settings   new settings (the full JSON object)
//!   POST /v1/shutdown   exits
//!   GET  /v1/hello      {"message":"Hello from an add-on!"}   (capability "example")
//!   GET  /v1/hello.txt  a ~6 MB text file with Range support (tests the media proxy)
//! Every request must carry `Authorization: Bearer $FREQUENCY_ADDON_TOKEN`.

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tiny_http::{Header, Method, Request, Response, Server};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const API: u32 = 1;
const WORKERS: usize = 4;

struct State {
    token: String,
    settings: Mutex<Value>,
    text: Vec<u8>,
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

fn json_response(status: u16, value: Value) -> Response<std::io::Cursor<Vec<u8>>> {
    Response::from_data(value.to_string().into_bytes())
        .with_status_code(status)
        .with_header(header("Content-Type", "application/json"))
}

/// Constant-time comparison of the bearer token.
fn same(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len() && left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

fn authorized(state: &State, request: &Request) -> bool {
    let expected = format!("Bearer {}", state.token);
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Authorization"))
        .is_some_and(|h| same(h.value.as_str().as_bytes(), expected.as_bytes()))
}

fn message(settings: &Value) -> String {
    let greeting = settings
        .get("greeting")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or("Hello");
    let ending = settings.get("ending").and_then(Value::as_str).unwrap_or("!");
    let text = format!("{greeting} from an add-on{ending}");
    if settings.get("shout").and_then(Value::as_bool).unwrap_or(false) {
        text.to_uppercase()
    } else {
        text
    }
}

/// `bytes=a-b`, `bytes=a-` or `bytes=-n` → inclusive (start, end). Only one range.
fn parse_range(value: &str, len: u64) -> Option<(u64, u64)> {
    let spec = value.trim().strip_prefix("bytes=")?;
    if spec.contains(',') || len == 0 {
        return None;
    }
    let (start, end) = spec.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", suffix) => {
            let n: u64 = suffix.parse().ok()?;
            (len.saturating_sub(n), len - 1)
        }
        (start, "") => (start.parse().ok()?, len - 1),
        (start, end) => (start.parse().ok()?, end.parse::<u64>().ok()?.min(len - 1)),
    };
    (start <= end && start < len).then_some((start, end))
}

fn serve_text(state: &State, request: Request) {
    let len = state.text.len() as u64;
    let range = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.as_str().to_string());
    let response = match range {
        Some(range) => match parse_range(&range, len) {
            Some((start, end)) => Response::from_data(state.text[start as usize..=end as usize].to_vec())
                .with_status_code(206)
                .with_header(header("Content-Range", &format!("bytes {start}-{end}/{len}"))),
            None => Response::from_data(Vec::new())
                .with_status_code(416)
                .with_header(header("Content-Range", &format!("bytes */{len}"))),
        },
        None => Response::from_data(state.text.clone()),
    };
    // Always a Content-Length (tiny_http would switch large bodies to chunked).
    let response = response
        .with_chunked_threshold(usize::MAX)
        .with_header(header("Content-Type", "text/plain; charset=utf-8"))
        .with_header(header("Accept-Ranges", "bytes"));
    let _ = request.respond(response);
}

fn handle(state: &State, mut request: Request) {
    if !authorized(state, &request) {
        let _ = request.respond(json_response(401, json!({ "error": "Missing or wrong token." })));
        return;
    }
    let path = request.url().split('?').next().unwrap_or("").to_string();
    match (request.method().clone(), path.as_str()) {
        (Method::Get, "/v1/health") => {
            let _ = request.respond(json_response(200, json!({ "ok": true, "version": VERSION })));
        }
        (Method::Post, "/v1/settings") => {
            let mut body = String::new();
            let parsed = request
                .as_reader()
                .take(1024 * 1024)
                .read_to_string(&mut body)
                .ok()
                .and_then(|_| serde_json::from_str::<Value>(&body).ok())
                .filter(Value::is_object);
            match parsed {
                Some(settings) => {
                    *state.settings.lock().unwrap() = settings;
                    let _ = request.respond(json_response(200, json!({ "ok": true })));
                }
                None => {
                    let _ = request.respond(json_response(400, json!({ "error": "Expected a JSON object." })));
                }
            }
        }
        (Method::Post, "/v1/shutdown") => {
            let _ = request.respond(json_response(200, json!({ "ok": true })));
            eprintln!("hello: shutting down");
            std::process::exit(0);
        }
        (Method::Get, "/v1/hello") => {
            let text = message(&state.settings.lock().unwrap());
            let _ = request.respond(json_response(200, json!({ "message": text })));
        }
        (Method::Get, "/v1/hello.txt") => serve_text(state, request),
        _ => {
            let _ = request.respond(json_response(404, json!({ "error": "Not found." })));
        }
    }
}

fn sample_text() -> Vec<u8> {
    let mut text = String::with_capacity(6 * 1024 * 1024 + 64);
    let mut line = 1u32;
    while text.len() < 6 * 1024 * 1024 {
        text.push_str(&format!("Line {line:06}: hello from the example add-on for Frequency.\n"));
        line += 1;
    }
    text.into_bytes()
}

fn main() {
    let token = std::env::var("FREQUENCY_ADDON_TOKEN").unwrap_or_default();
    if token.len() < 32 {
        eprintln!("hello: FREQUENCY_ADDON_TOKEN is missing; this program is started by Frequency.");
        std::process::exit(2);
    }
    let settings = std::env::var("FREQUENCY_ADDON_SETTINGS")
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));

    let server = match Server::http("127.0.0.1:0") {
        Ok(server) => Arc::new(server),
        Err(error) => {
            eprintln!("hello: could not listen: {error}");
            std::process::exit(1);
        }
    };
    let port = server.server_addr().to_ip().map(|addr| addr.port()).unwrap_or(0);
    let state = Arc::new(State {
        token,
        settings: Mutex::new(settings),
        text: sample_text(),
    });

    eprintln!(
        "hello: listening on 127.0.0.1:{port} (Frequency {}, data in {})",
        std::env::var("FREQUENCY_VERSION").unwrap_or_default(),
        std::env::var("FREQUENCY_ADDON_DATA").unwrap_or_default()
    );
    // The one line Frequency waits for.
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{}", json!({ "ready": true, "port": port, "api": API }));
    let _ = stdout.flush();
    drop(stdout);

    let workers: Vec<_> = (0..WORKERS)
        .map(|_| {
            let server = server.clone();
            let state = state.clone();
            std::thread::spawn(move || {
                while let Ok(request) = server.recv() {
                    handle(&state, request);
                }
            })
        })
        .collect();
    for worker in workers {
        let _ = worker.join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_range("bytes=90-", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=0-500", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=0-1,5-6", 100), None);
    }

    #[test]
    fn messages() {
        assert_eq!(message(&json!({})), "Hello from an add-on!");
        assert_eq!(
            message(&json!({ "greeting": "Hi", "shout": true, "ending": "." })),
            "HI FROM AN ADD-ON."
        );
    }
}

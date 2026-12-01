//! HTTP from Frequency to a running add-on (always `127.0.0.1`, always with the
//! add-on's bearer token).
//!
//! Two shapes: [`call_json`] for the UI's JSON calls, and [`get_media`] for media and
//! other binary data, shared by the `addon://` webview protocol and the phone
//! server. Media answers are cut to [`MEDIA_CHUNK`] bytes and turned into a `206
//! Partial Content` when longer, like Tauri's asset protocol does: an `<audio>` or
//! `<video>` element simply asks for the next range.

use std::io::Read;
use std::time::Duration;

use serde_json::Value;

/// Most bytes one media response carries.
pub const MEDIA_CHUNK: usize = 4 * 1024 * 1024;
/// Most bytes buffered for an answer that can't be cut into ranges (no
/// `Accept-Ranges: bytes`, or no Content-Length).
const UNSIZED_LIMIT: usize = 32 * 1024 * 1024;
/// Most bytes of a JSON answer.
const JSON_LIMIT: u64 = 8 * 1024 * 1024;

/// Where a running add-on listens and the secret it expects.
#[derive(Clone)]
pub struct Target {
    pub port: u16,
    pub token: String,
}

impl Target {
    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, path)
    }

    fn bearer(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

/// `/v1/...` with an optional query, nothing that could leave that prefix.
pub fn valid_api_path(path: &str) -> bool {
    let route = path.split('?').next().unwrap_or("");
    path.starts_with("/v1/")
        && path.len() <= 2048
        && !route.contains("..")
        && !route.contains("//")
        && !path.contains('\\')
        && !path.contains('#')
        && path.bytes().all(|byte| byte.is_ascii_graphic())
}

/// `bytes=…` and nothing else (passed through to the add-on as is).
pub fn valid_range(range: &str) -> bool {
    range.starts_with("bytes=")
        && range.len() <= 200
        && range[6..].bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'-' | b',' | b' '))
}

fn agent(read_timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(3))
        .timeout_read(read_timeout)
        .timeout_write(Duration::from_secs(30))
        .redirects(0)
        .build()
}

/// A response of any status; transport failures are `Err`.
fn send(request: ureq::Request, body: Option<&Value>) -> Result<ureq::Response, String> {
    let result = match body {
        Some(json) => request
            .set("Content-Type", "application/json")
            .send_string(&json.to_string()),
        None => request.call(),
    };
    match result {
        Ok(response) => Ok(response),
        Err(ureq::Error::Status(_, response)) => Ok(response),
        Err(ureq::Error::Transport(error)) => Err(format!("The add-on isn't responding ({error}).")),
    }
}

/// A JSON call. 2xx answers come back as JSON (`null` for an empty body); other
/// statuses become an error with the add-on's `{"error": "…"}` text when it sent one.
pub fn call_json(target: &Target, method: &str, path: &str, body: Option<&Value>, timeout: Duration) -> Result<Value, String> {
    let request = agent(timeout)
        .request(method, &target.url(path))
        .set("Authorization", &target.bearer())
        .set("Accept", "application/json");
    let response = send(request, body)?;
    let status = response.status();
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(JSON_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("The add-on's answer broke off ({e})."))?;
    if bytes.len() as u64 > JSON_LIMIT {
        return Err("The add-on's answer is too large.".into());
    }
    let parsed: Option<Value> = if bytes.iter().all(u8::is_ascii_whitespace) {
        Some(Value::Null)
    } else {
        serde_json::from_slice(&bytes).ok()
    };
    if (200..300).contains(&status) {
        return parsed.ok_or_else(|| "The add-on answered with something that isn't JSON.".to_string());
    }
    let message = parsed
        .as_ref()
        .and_then(|value| value.get("error"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| String::from_utf8_lossy(&bytes).chars().take(300).collect());
    Err(if message.trim().is_empty() {
        format!("The add-on answered with HTTP {status}.")
    } else {
        message
    })
}

/// A finished media response, ready for the webview protocol or the phone server.
pub struct Media {
    pub status: u16,
    /// Content-Type, Content-Range, Accept-Ranges, ETag, Last-Modified (no length:
    /// the body's length is the Content-Length).
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

impl Media {
    pub fn error(status: u16, message: &str) -> Media {
        Media {
            status,
            headers: vec![("Content-Type", "text/plain; charset=utf-8".to_string())],
            body: message.as_bytes().to_vec(),
        }
    }
}

fn parse_content_range(value: &str) -> Option<(u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (span, total) = rest.split_once('/')?;
    let (start, _) = span.split_once('-')?;
    let start = start.trim().parse().ok()?;
    let total = total.trim().parse().ok();
    Some((start, total))
}

/// GET with an optional `Range`, body capped at [`MEDIA_CHUNK`].
pub fn get_media(target: &Target, path: &str, range: Option<&str>) -> Media {
    if !valid_api_path(path) {
        return Media::error(400, "Add-on paths start with /v1/.");
    }
    let mut request = agent(Duration::from_secs(120))
        .get(&target.url(path))
        .set("Authorization", &target.bearer());
    if let Some(range) = range.filter(|range| valid_range(range)) {
        request = request.set("Range", range);
    }
    let response = match send(request, None) {
        Ok(response) => response,
        Err(message) => return Media::error(502, &message),
    };

    let status = response.status();
    let header = |name: &str| response.header(name).map(str::to_string);
    let content_type = header("Content-Type");
    let content_range = header("Content-Range");
    let accept_ranges = header("Accept-Ranges");
    let etag = header("ETag");
    let last_modified = header("Last-Modified");
    let declared: Option<u64> = header("Content-Length").and_then(|value| value.trim().parse().ok());

    // Cut to one chunk only when the add-on can serve the rest by range; otherwise
    // the whole (bounded) answer goes through as it is.
    let ranged = status == 206 || accept_ranges.as_deref().is_some_and(|value| value.trim().eq_ignore_ascii_case("bytes"));
    let limit = if ranged && (declared.is_some() || status == 206) { MEDIA_CHUNK } else { UNSIZED_LIMIT };
    let mut body = Vec::with_capacity(declared.map(|n| n.min(limit as u64) as usize).unwrap_or(64 * 1024));
    if let Err(error) = response.into_reader().take(limit as u64 + 1).read_to_end(&mut body) {
        return Media::error(502, &format!("The add-on's answer broke off ({error})."));
    }
    if body.len() > limit && limit == UNSIZED_LIMIT {
        return Media::error(
            502,
            "The add-on's answer is too large. Media must be served with Content-Length and Range support.",
        );
    }
    // A complete answer of unknown length that turned out large: its length is known now.
    let total = declared.or_else(|| (status == 200).then_some(body.len() as u64));

    let mut out_status = status;
    let mut out_range = content_range.clone();
    if ranged && body.len() > MEDIA_CHUNK {
        body.truncate(MEDIA_CHUNK);
        let end = MEDIA_CHUNK as u64 - 1;
        match (status, content_range.as_deref().and_then(parse_content_range)) {
            (206, Some((start, total))) => {
                let total = total.map(|t| t.to_string()).unwrap_or_else(|| "*".into());
                out_range = Some(format!("bytes {}-{}/{}", start, start + end, total));
            }
            (200, _) => {
                out_status = 206;
                let total = total.map(|t| t.to_string()).unwrap_or_else(|| "*".into());
                out_range = Some(format!("bytes 0-{end}/{total}"));
            }
            _ => {}
        }
    }

    let mut headers = Vec::new();
    if let Some(value) = content_type {
        headers.push(("Content-Type", value));
    }
    if let Some(value) = out_range.filter(|_| out_status == 206 || out_status == 416) {
        headers.push(("Content-Range", value));
    }
    if out_status == 206 || accept_ranges.is_some() {
        headers.push(("Accept-Ranges", accept_ranges.unwrap_or_else(|| "bytes".into())));
    }
    if let Some(value) = etag {
        headers.push(("ETag", value));
    }
    if let Some(value) = last_modified {
        headers.push(("Last-Modified", value));
    }
    Media {
        status: out_status,
        headers,
        body,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_paths() {
        assert!(valid_api_path("/v1/hello"));
        assert!(valid_api_path("/v1/hello.txt?x=1&y=a..b"));
        assert!(!valid_api_path("/v2/hello"));
        assert!(!valid_api_path("/v1/../secret"));
        assert!(!valid_api_path("/v1//x"));
        assert!(!valid_api_path("/v1/a\\b"));
        assert!(!valid_api_path("/v1/a b"));
        assert!(!valid_api_path("v1/hello"));
    }

    #[test]
    fn checks_ranges() {
        assert!(valid_range("bytes=0-"));
        assert!(valid_range("bytes=100-199"));
        assert!(!valid_range("bytes=0-\r\nX: y"));
        assert!(!valid_range("items=0-1"));
    }

    #[test]
    fn reads_content_range() {
        assert_eq!(parse_content_range("bytes 10-19/100"), Some((10, Some(100))));
        assert_eq!(parse_content_range("bytes 0-9/*"), Some((0, None)));
        assert_eq!(parse_content_range("items 0-9/10"), None);
    }
}

//! Phones in, the phone server's routes out.
//!
//! A connection must open with a pairing proof (see `pairing`); after that every stream
//! is one HTTP request. Only the routes the phone app needs are answered (`allowed`):
//! no HTML pages, no `?k=` links. An allowed request goes through the phone server's
//! own router in-process (`server::router`), with the phone key as its cookie, so the
//! same key check and the same handlers answer it as on the LAN, without a TCP hop.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::ConnectInfo;
use axum::http::{header, Request};
use futures_util::StreamExt;
use iroh::endpoint::{Connection, Incoming, RecvStream, SendStream};
use serde_json::json;
use tower::ServiceExt;

use super::pairing;
use super::state::{phone_address, Phone, Remote};
use super::wire::{self, AuthRequest, AuthResponse, RequestHead, ResponseHead};

const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BODY: usize = 64 * 1024;

pub async fn accept_loop(remote: Arc<Remote>) {
    while let Some(incoming) = remote.endpoint.accept().await {
        let remote = remote.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = connection(remote, incoming).await {
                eprintln!("remote: connection ended: {error}");
            }
        });
    }
}

async fn connection(remote: Arc<Remote>, incoming: Incoming) -> Result<(), String> {
    let conn = incoming.await.map_err(|e| e.to_string())?;
    let phone = conn.remote_id();
    if remote.too_many_failures() {
        conn.close(3u32.into(), b"busy");
        return Err(format!("{} turned away: too many failed pairings", phone.fmt_short()));
    }

    let (mut send, mut recv) = tokio::time::timeout(AUTH_TIMEOUT, conn.accept_bi())
        .await
        .map_err(|_| "no pairing proof in time".to_string())?
        .map_err(|e| e.to_string())?;
    let hello: AuthRequest = tokio::time::timeout(AUTH_TIMEOUT, wire::read_frame(&mut recv))
        .await
        .map_err(|_| "no pairing proof in time".to_string())??;
    let paired = pairing::decode_bytes(&hello.proof)
        .is_some_and(|proof| pairing::verify(&remote.secret(), &remote.endpoint.id(), &phone, &proof));
    if !paired {
        remote.failed();
        let answer = AuthResponse {
            ok: false,
            error: Some("This phone isn't paired with the PC anymore. Scan the QR code in Frequency › Settings › Listen on your phone again.".into()),
            name: None,
        };
        let _ = wire::write_frame(&mut send, &answer).await;
        let _ = send.finish();
        tokio::time::sleep(Duration::from_millis(500)).await;
        conn.close(1u32.into(), b"not paired");
        return Err(format!("{} sent a wrong pairing proof", phone.fmt_short()));
    }
    wire::write_frame(&mut send, &AuthResponse { ok: true, error: None, name: Some(remote.name.clone()) }).await?;
    let _ = send.finish();

    let client: String = hello.client.chars().filter(|c| !c.is_control()).take(80).collect();
    eprintln!("remote: phone {} connected ({client})", phone.fmt_short());
    if let Ok(mut phones) = remote.phones.lock() {
        phones.retain(|known| known.conn.close_reason().is_none());
        phones.push(Phone { id: phone, conn: conn.clone(), since: Instant::now(), client });
    }
    tauri::async_runtime::spawn(log_paths(conn.clone()));

    while let Ok((send, recv)) = conn.accept_bi().await {
        let remote = remote.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = request(remote, phone, send, recv).await {
                eprintln!("remote: request failed: {error}");
            }
        });
    }
    if let Ok(mut phones) = remote.phones.lock() {
        phones.retain(|known| known.conn.close_reason().is_none());
    }
    eprintln!("remote: phone {} disconnected", phone.fmt_short());
    Ok(())
}

/// Logs the selected path whenever it changes (direct or relay, for diagnostics).
async fn log_paths(conn: Connection) {
    let id = conn.remote_id().fmt_short().to_string();
    let mut last = String::new();
    let mut stream = conn.paths_stream();
    while let Some(list) = stream.next().await {
        let selected = list.iter().find(|path| path.is_selected()).map(|path| {
            let kind = if path.is_ip() { "direct" } else { "relay" };
            format!("{kind} {:?}", path.remote_addr())
        });
        let now = selected.unwrap_or_else(|| "none".into());
        if now != last {
            eprintln!("remote: phone {id} path: {now}");
            last = now;
        }
    }
}

/// Whether `method path` is something the phone app may ask for.
pub fn allowed(method: &str, path: &str) -> bool {
    if !path.starts_with('/') || path.contains("..") || path.contains('\\') || path.contains("//") {
        return false;
    }
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    // The phone key is ours to add; a `k=` from outside is never passed on.
    if query.split('&').any(|pair| pair == "k" || pair.starts_with("k=")) {
        return false;
    }
    let id_route = |prefix: &str| route.strip_prefix(prefix).is_some_and(|rest| !rest.is_empty());
    match method {
        "GET" | "HEAD" => {
            matches!(route, "/api/library" | "/api/capabilities" | "/api/sends")
                || id_route("/media/")
                || id_route("/art/")
                || id_route("/addon/")
        }
        "POST" => route == "/api/send",
        _ => false,
    }
}

async fn reply_error(send: &mut SendStream, status: u16, message: &str) -> Result<(), String> {
    wire::write_frame(send, &ResponseHead::error(status)).await?;
    send.write_all(json!({ "error": message }).to_string().as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let _ = send.finish();
    Ok(())
}

async fn request(
    remote: Arc<Remote>,
    phone: iroh::EndpointId,
    mut send: SendStream,
    mut recv: RecvStream,
) -> Result<(), String> {
    let head: RequestHead = wire::read_frame(&mut recv).await?;
    let method = head.method.to_ascii_uppercase();
    if !allowed(&method, &head.path) {
        return reply_error(&mut send, 404, "Not available remotely.").await;
    }
    let body = if method == "POST" {
        Bytes::from(recv.read_to_end(MAX_BODY).await.map_err(|e| e.to_string())?)
    } else {
        Bytes::new()
    };
    let Some(key) = remote.phone_key() else {
        return reply_error(&mut send, 503, "Frequency on the PC isn't ready yet. Try again in a moment.").await;
    };

    let mut builder = Request::builder().method(method.as_str()).uri(head.path.as_str());
    for (name, value) in &head.headers {
        if wire::REQUEST_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            builder = builder.header(name.as_str(), value.as_str());
        }
    }
    let mut outgoing = match builder.header(header::COOKIE, format!("frequency_key={key}")).body(Body::from(body)) {
        Ok(outgoing) => outgoing,
        Err(_) => return reply_error(&mut send, 400, "Bad request.").await,
    };
    outgoing.extensions_mut().insert(ConnectInfo(phone_address(&phone)));

    let Ok(answer) = remote.router.clone().oneshot(outgoing).await;
    let headers = wire::filter_headers(
        answer
            .headers()
            .iter()
            .filter_map(|(name, value)| value.to_str().ok().map(|value| (name.as_str(), value))),
        wire::RESPONSE_HEADERS,
    );
    wire::write_frame(&mut send, &ResponseHead { status: answer.status().as_u16(), headers }).await?;
    let mut body = answer.into_body().into_data_stream();
    while let Some(chunk) = body.next().await {
        match chunk {
            // The phone closing its side (a seek, a skipped track) ends this.
            Ok(chunk) => {
                if send.write_all(&chunk).await.is_err() {
                    return Ok(());
                }
            }
            Err(error) => {
                let _ = send.reset(0u32.into());
                return Err(format!("reading the answer: {error}"));
            }
        }
    }
    let _ = send.finish();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn answers_only_the_app_routes() {
        assert!(allowed("GET", "/api/library"));
        assert!(allowed("GET", "/media/abc123"));
        assert!(allowed("HEAD", "/art/abc123"));
        assert!(allowed("GET", "/addon/streaming/v1/link/media/x1"));
        assert!(allowed("POST", "/api/send"));
        assert!(!allowed("GET", "/"));
        assert!(!allowed("GET", "/app.js"));
        assert!(!allowed("GET", "/manifest.webmanifest"));
        assert!(!allowed("GET", "/media/"));
        assert!(!allowed("GET", "/media/../x"));
        assert!(!allowed("GET", "/api/library?k=abc"));
        assert!(!allowed("POST", "/api/library"));
        assert!(!allowed("DELETE", "/media/abc"));
        assert!(!allowed("GET", "api/library"));
    }
}

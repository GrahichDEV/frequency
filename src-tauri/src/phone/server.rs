//! The phone server itself: axum on the Tauri (tokio) runtime.
//!
//! Every route except the manifest, icons and stylesheet needs the private key, either
//! as `?k=` (first visit from the QR code; answered with an HttpOnly cookie and a
//! redirect to a clean URL) or as that cookie. Files are only ever looked up by an
//! opaque id from the current library: a path from the client is never used.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path as UrlPath, Request, State};
use axum::http::header::{self, HeaderMap, HeaderValue};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::StreamExt;
use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, watch};
use tower::ServiceExt;
use tower_http::services::ServeFile;

const COOKIE: &str = "frequency_key";
/// About a year: the link stays signed in until "New link" in Settings.
const COOKIE_MAX_AGE: u32 = 400 * 24 * 60 * 60;
/// Wrong `?k=` keys per IP and minute before further attempts get 429.
const MAX_FAILURES: u32 = 20;
/// How long a built catalog is reused before library.json is read again.
const CATALOG_TTL: Duration = Duration::from_secs(5);

const INDEX_HTML: &str = include_str!("../../phone/index.html");
const APP_JS: &str = include_str!("../../phone/app.js");
const APP_CSS: &str = include_str!("../../phone/app.css");
const ICON_192: &[u8] = include_bytes!("../../phone/icon-192.png");
const ICON_512: &[u8] = include_bytes!("../../phone/icon-512.png");
const APPLE_ICON: &[u8] = include_bytes!("../../phone/apple-touch-icon.png");

const CSP: &str = "default-src 'self'; img-src 'self' https: data:; media-src 'self'; \
    style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; \
    object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// What the routes may serve, rebuilt from library.json every few seconds.
struct Catalog {
    built: Instant,
    json: Bytes,
    media: HashMap<String, PathBuf>,
    art: HashMap<String, PathBuf>,
}

pub struct Shared {
    app: AppHandle,
    key: Arc<RwLock<String>>,
    sends: Arc<super::sends::Sends>,
    catalog: Mutex<Option<Arc<Catalog>>>,
    failures: Mutex<HashMap<IpAddr, (Instant, u32)>>,
    /// Flips to true when the user switches the server off: running streams end too.
    closed: watch::Sender<bool>,
}

impl Shared {
    pub fn new(app: AppHandle, key: Arc<RwLock<String>>, sends: Arc<super::sends::Sends>) -> Arc<Self> {
        Arc::new(Self {
            app,
            key,
            sends,
            catalog: Mutex::new(None),
            failures: Mutex::new(HashMap::new()),
            closed: watch::channel(false).0,
        })
    }

    /// Switched off: media responses still streaming end now.
    pub fn close(&self) {
        self.closed.send_replace(true);
    }

    /// Resolves once the server is switched off.
    fn until_closed(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut closed = self.closed.subscribe();
        async move {
            let _ = closed.wait_for(|closed| *closed).await;
        }
    }

    fn key_matches(&self, candidate: &str) -> bool {
        let Ok(key) = self.key.read() else { return false };
        !key.is_empty() && same(candidate.as_bytes(), key.as_bytes())
    }

    fn limited(&self, ip: IpAddr) -> bool {
        let Ok(failures) = self.failures.lock() else { return false };
        failures
            .get(&ip)
            .is_some_and(|(since, count)| since.elapsed() < Duration::from_secs(60) && *count >= MAX_FAILURES)
    }

    fn failed(&self, ip: IpAddr) {
        let Ok(mut failures) = self.failures.lock() else { return };
        if failures.len() > 256 {
            failures.retain(|_, (since, _)| since.elapsed() < Duration::from_secs(60));
        }
        let entry = failures.entry(ip).or_insert((Instant::now(), 0));
        if entry.0.elapsed() >= Duration::from_secs(60) {
            *entry = (Instant::now(), 0);
        }
        entry.1 += 1;
    }

    /// The current catalog; `fresh` forces a rebuild unless it is under a second old.
    async fn catalog(self: &Arc<Self>, fresh: bool) -> Option<Arc<Catalog>> {
        if let Ok(slot) = self.catalog.lock() {
            if let Some(current) = slot.as_ref() {
                let age = current.built.elapsed();
                if age < CATALOG_TTL && !(fresh && age >= Duration::from_secs(1)) {
                    return Some(current.clone());
                }
            }
        }
        let app = self.app.clone();
        let built = tauri::async_runtime::spawn_blocking(move || build_catalog(&app)).await.ok()?;
        let built = Arc::new(built);
        if let Ok(mut slot) = self.catalog.lock() {
            *slot = Some(built.clone());
        }
        Some(built)
    }

    async fn lookup(self: &Arc<Self>, id: &str, art: bool) -> Option<PathBuf> {
        if !is_id(id) {
            return None;
        }
        let pick = |catalog: &Catalog| {
            let map = if art { &catalog.art } else { &catalog.media };
            map.get(id).cloned()
        };
        if let Some(found) = self.catalog(false).await.and_then(|catalog| pick(&catalog)) {
            return Some(found);
        }
        // Something added a moment ago: try once more with a fresh library.
        self.catalog(true).await.and_then(|catalog| pick(&catalog))
    }
}

/// Every route of the phone server behind its key check. The LAN listener serves it
/// over TCP; "Phone app (anywhere)" (`remote/`) calls it in-process for paired phones.
pub fn router(shared: Arc<Shared>) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/app.js", get(|| async { asset(APP_JS, "text/javascript; charset=utf-8", "no-cache") }))
        .route("/app.css", get(|| async { asset(APP_CSS, "text/css; charset=utf-8", "no-cache") }))
        .route("/manifest.webmanifest", get(manifest))
        .route("/icon-192.png", get(|| async { asset(ICON_192, "image/png", "public, max-age=86400") }))
        .route("/icon-512.png", get(|| async { asset(ICON_512, "image/png", "public, max-age=86400") }))
        .route("/apple-touch-icon.png", get(|| async { asset(APPLE_ICON, "image/png", "public, max-age=86400") }))
        .route("/api/library", get(library))
        .route("/api/capabilities", get(capabilities))
        .route("/api/send", post(send))
        .route("/api/sends", get(sends))
        .route("/media/{id}", get(media))
        .route("/art/{id}", get(art))
        // Media from a running add-on, same proxy as the desktop's addon:// protocol.
        .route("/addon/{id}/{*rest}", get(addon))
        .fallback(|| async { not_found() })
        .layer(middleware::from_fn_with_state(shared.clone(), guard))
        .layer(middleware::from_fn(security_headers))
        .with_state(shared)
}

pub async fn serve(listener: std::net::TcpListener, shared: Arc<Shared>, stopped: oneshot::Receiver<()>) {
    let listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("phone: {error}");
            return;
        }
    };
    let router = router(shared.clone());

    // Graceful shutdown alone would let a playing stream run to its end; "off" means
    // off, so open media responses are cut as well (see `send_file`).
    let result = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move {
            let _ = stopped.await;
            shared.close();
        })
        .await;
    if let Err(error) = result {
        eprintln!("phone: {error}");
    }
}

// ---------------------------------------------------------------------------
// Auth

/// Routes that reveal nothing and are fetched by the OS/browser without cookies.
fn is_public(path: &str) -> bool {
    matches!(
        path,
        "/manifest.webmanifest" | "/icon-192.png" | "/icon-512.png" | "/apple-touch-icon.png" | "/app.css"
    )
}

async fn guard(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_string();
    if is_public(&path) {
        return next.run(request).await;
    }

    if let Some(candidate) = query_key(request.uri().query()) {
        let ip = peer.ip();
        if shared.limited(ip) {
            return (StatusCode::TOO_MANY_REQUESTS, "Too many attempts. Try again in a minute.").into_response();
        }
        if !shared.key_matches(&candidate) {
            shared.failed(ip);
            return unauthorized(&path);
        }
        let cookie = format!("{COOKIE}={candidate}; Path=/; Max-Age={COOKIE_MAX_AGE}; HttpOnly; SameSite=Strict");
        let mut response = if path == "/" {
            // Keep the key out of the address bar, history and screenshots.
            Response::builder()
                .status(StatusCode::SEE_OTHER)
                .header(header::LOCATION, "/")
                .body(Body::empty())
                .unwrap_or_default()
        } else {
            next.run(request).await
        };
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            response.headers_mut().append(header::SET_COOKIE, value);
        }
        return response;
    }

    match cookie_key(request.headers()) {
        Some(candidate) if shared.key_matches(&candidate) => next.run(request).await,
        _ => unauthorized(&path),
    }
}

fn unauthorized(path: &str) -> Response {
    if path == "/" {
        let page = r##"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#000000"><title>Frequency</title><link rel="stylesheet" href="/app.css"></head><body><main class="gate"><img class="gate-logo" src="/icon-192.png" alt=""><h1>This link expired</h1><p>Scan the new QR code in Frequency → Settings → Listen on your phone.</p></main></body></html>"##;
        let mut response = (StatusCode::UNAUTHORIZED, page).into_response();
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
        return response;
    }
    (StatusCode::UNAUTHORIZED, "This link expired. Scan the new QR code in Frequency → Settings.").into_response()
}

fn query_key(query: Option<&str>) -> Option<String> {
    query?
        .split('&')
        .find_map(|pair| pair.strip_prefix("k="))
        .map(|value| value.to_string())
}

fn cookie_key(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|pair| pair.trim().strip_prefix(&format!("{COOKIE}=")).map(str::to_string))
}

/// Constant-time comparison (the length is not secret: keys are always 43 characters).
fn same(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len() && left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    if !headers.contains_key(header::CACHE_CONTROL) {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

// ---------------------------------------------------------------------------
// Routes

fn asset(body: impl Into<Body>, content_type: &'static str, cache: &'static str) -> Response {
    let mut response = Response::new(body.into());
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    response
}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not found").into_response()
}

async fn index() -> Response {
    asset(INDEX_HTML, "text/html; charset=utf-8", "no-cache")
}

/// Public, but a signed-in browser gets a start URL carrying the key: a home-screen
/// app (iOS keeps its own cookie jar for those) then signs itself in on first launch.
async fn manifest(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    let start = match cookie_key(&headers) {
        Some(key) if shared.key_matches(&key) => format!("/?k={key}"),
        _ => "/".to_string(),
    };
    let body = json!({
        "name": "Frequency",
        "short_name": "Frequency",
        "start_url": start,
        "scope": "/",
        "display": "standalone",
        "background_color": "#000000",
        "theme_color": "#000000",
        "icons": [
            { "src": "/icon-192.png", "sizes": "192x192", "type": "image/png" },
            { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png" }
        ]
    });
    asset(body.to_string(), "application/manifest+json", "no-store")
}

async fn library(State(shared): State<Arc<Shared>>) -> Response {
    match shared.catalog(true).await {
        Some(catalog) => asset(catalog.json.clone(), "application/json", "no-store"),
        None => (StatusCode::INTERNAL_SERVER_ERROR, "The library could not be read").into_response(),
    }
}

/// Whether a running add-on can stream links (then "Stream" is offered on the phone).
async fn can_stream(shared: &Arc<Shared>) -> bool {
    let app = shared.app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        !crate::addons::running_with_capability(&app, "link-player").is_empty()
    })
    .await
    .unwrap_or(false)
}

fn json_response(status: StatusCode, body: serde_json::Value) -> Response {
    let mut response = asset(body.to_string(), "application/json", "no-store");
    *response.status_mut() = status;
    response
}

fn json_error(status: StatusCode, message: &str) -> Response {
    json_response(status, json!({ "error": message }))
}

async fn capabilities(State(shared): State<Arc<Shared>>) -> Response {
    let stream = can_stream(&shared).await;
    json_response(StatusCode::OK, shared.sends.capabilities(stream))
}

/// `POST /api/send {url, action, mode?, quality?}`: hands the link to the main window,
/// which runs it like a link pasted into the title bar.
async fn send(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !shared.sends.allow(peer.ip()) {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "That's a lot of links at once. Try again in a minute.");
    }
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"));
    if !is_json {
        return json_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Send JSON.");
    }
    if body.len() > 8 * 1024 {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, "That link is too long.");
    }
    let stream = can_stream(&shared).await;
    let request = match shared.sends.validate(&body, stream) {
        Ok(request) => request,
        Err(message) => return json_error(StatusCode::BAD_REQUEST, message),
    };
    let event = shared.sends.record(request);
    let id = event.id.clone();
    if shared.app.emit_to("main", super::sends::EVENT, event).is_err() {
        shared.sends.fail(&id, "Frequency on the PC didn't take the link.");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Frequency on the PC didn't take the link.");
    }
    json_response(StatusCode::ACCEPTED, json!({ "id": id, "status": "queued" }))
}

async fn sends(State(shared): State<Arc<Shared>>) -> Response {
    json_response(StatusCode::OK, shared.sends.list())
}

async fn media(State(shared): State<Arc<Shared>>, UrlPath(id): UrlPath<String>, request: Request) -> Response {
    match shared.lookup(&id, false).await {
        Some(path) => {
            let response = send_file(&path, request, "private, max-age=3600").await;
            let stop = shared.until_closed();
            response.map(|body| Body::from_stream(body.into_data_stream().take_until(stop)))
        }
        None => not_found(),
    }
}

async fn art(State(shared): State<Arc<Shared>>, UrlPath(id): UrlPath<String>, request: Request) -> Response {
    match shared.lookup(&id, true).await {
        Some(path) => send_file(&path, request, "private, max-age=86400").await,
        None => not_found(),
    }
}

/// `/addon/<id>/v1/...`: proxied GET (with Range) to a running add-on. The phone's
/// own key never reaches the add-on: a `k=` query pair is dropped.
async fn addon(
    State(shared): State<Arc<Shared>>,
    UrlPath((id, rest)): UrlPath<(String, String)>,
    request: Request,
) -> Response {
    let mut path = format!("/{rest}");
    let query: Vec<&str> = request
        .uri()
        .query()
        .unwrap_or("")
        .split('&')
        .filter(|pair| !pair.is_empty() && !pair.starts_with("k="))
        .collect();
    if !query.is_empty() {
        path.push('?');
        path.push_str(&query.join("&"));
    }
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let app = shared.app.clone();
    let media = tauri::async_runtime::spawn_blocking(move || {
        crate::addons::fetch_media(&app, &id, &path, range.as_deref())
    })
    .await;
    let Ok(media) = media else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "The add-on request failed").into_response();
    };
    let mut response = Response::new(Body::from(media.body));
    *response.status_mut() = StatusCode::from_u16(media.status).unwrap_or(StatusCode::BAD_GATEWAY);
    for (name, value) in media.headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            response.headers_mut().insert(name, value);
        }
    }
    response
}

/// Range requests (206), content type and conditional requests come from ServeFile.
async fn send_file(path: &Path, request: Request, cache: &'static str) -> Response {
    let Ok(mut response) = ServeFile::new(path).oneshot(request).await;
    if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    }
    response.map(Body::new)
}

// ---------------------------------------------------------------------------
// Catalog

/// Ids are the first 128 bits of SHA-256 over the stored (relative, lower-cased) path:
/// stable across restarts, and they say nothing about where a file lives.
fn opaque_id(stored_path: &str) -> String {
    let digest = Sha256::digest(stored_path.to_lowercase().as_bytes());
    digest[..16].iter().map(|byte| format!("{byte:02x}")).collect()
}

/// An add-on's item id as it may appear in a phone URL path.
fn is_link_item_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64 && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn is_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = |byte: u8| (byte as char).to_digit(16);
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A local cover (asset-protocol URL or absolute path) inside the covers cache.
fn local_cover(thumbnail: &str, covers: Option<&Path>) -> Option<PathBuf> {
    let covers = covers?;
    let raw = ["http://asset.localhost/", "https://asset.localhost/", "asset://localhost/"]
        .iter()
        .find_map(|prefix| thumbnail.strip_prefix(prefix))
        .map(percent_decode)
        .unwrap_or_else(|| thumbnail.to_string());
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return None;
    }
    let resolved = path.canonicalize().ok()?;
    (resolved.starts_with(covers) && resolved.is_file()).then_some(resolved)
}

fn format_label(path: &Path, mode: &str) -> String {
    const KNOWN: &[&str] = &[
        "mp3", "mp4", "m4a", "flac", "wav", "ogg", "opus", "aac", "wma", "mkv", "webm", "mov", "avi", "m4v",
    ];
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .filter(|ext| KNOWN.contains(&ext.as_str()));
    ext.unwrap_or_else(|| mode.to_string()).to_uppercase()
}

fn build_catalog(app: &AppHandle) -> Catalog {
    let (doc, _) = crate::commands::read_library(app);
    let base = crate::commands::download_dir(app);
    let covers = crate::commands::covers_dir(app).and_then(|dir| dir.canonicalize().ok());

    let mut media = HashMap::new();
    let mut art = HashMap::new();
    let mut ids_by_path = HashMap::new();
    // (added, item): streamed items sit among the files, newest first.
    let mut items: Vec<(u64, serde_json::Value)> = Vec::with_capacity(doc.items.len());

    for item in &doc.items {
        let path = PathBuf::from(&item.path);
        let id = opaque_id(&crate::commands::to_stored(&base, &item.path));
        if media.contains_key(&id) {
            continue;
        }
        let mode = crate::sources::classify(&path).unwrap_or(item.mode.as_str());
        let artwork = match item.thumbnail.as_deref() {
            Some(url) if url.starts_with("https://") => Some(url.to_string()),
            Some(local) => local_cover(local, covers.as_deref()).map(|cover| {
                art.insert(id.clone(), cover);
                format!("/art/{id}")
            }),
            None => None,
        };
        items.push((item.added_at, json!({
            "id": id,
            "title": crate::commands::clean_title(&item.title),
            "channel": item.channel,
            "mode": mode,
            "format": format_label(&path, mode),
            "duration": item.duration,
            "size": item.size,
            "art": artwork,
        })));
        ids_by_path.insert(item.path.to_lowercase(), id.clone());
        media.insert(id, path);
    }

    // Items a running `link-player` add-on streams: the phone plays them through the
    // add-on proxy (`/addon/<id>/v1/link/media/<item>`), like the desktop does.
    for addon in crate::addons::running_with_capability(app, "link-player") {
        let Ok(answer) = crate::addons::get_json(app, &addon, "/v1/link/items", Duration::from_secs(5)) else {
            continue;
        };
        let Some(list) = answer.get("items").and_then(serde_json::Value::as_array) else {
            continue;
        };
        for entry in list {
            let Some(item_id) = entry.get("id").and_then(serde_json::Value::as_str).filter(|id| is_link_item_id(id))
            else {
                continue;
            };
            if entry.get("available").and_then(serde_json::Value::as_bool) == Some(false) {
                continue;
            }
            let reference = format!("addon:{addon}:{item_id}");
            let id = opaque_id(&reference);
            if ids_by_path.contains_key(&reference.to_lowercase()) {
                continue;
            }
            let text = |key: &str| entry.get(key).and_then(serde_json::Value::as_str).map(str::to_string);
            let artwork = text("thumbnail").filter(|url| url.starts_with("https://"));
            let added = entry.get("addedAt").and_then(serde_json::Value::as_u64).unwrap_or(0);
            items.push((added, json!({
                "id": id,
                "title": crate::commands::clean_title(&text("title").unwrap_or_default()),
                "channel": text("channel"),
                "mode": "mp3",
                "format": "Stream",
                "stream": true,
                "duration": entry.get("duration").and_then(serde_json::Value::as_f64),
                "size": null,
                "art": artwork,
                "src": format!("/addon/{addon}/v1/link/media/{item_id}"),
            })));
            ids_by_path.insert(reference.to_lowercase(), id);
        }
    }

    let playlists: Vec<_> = doc
        .playlists
        .iter()
        .map(|playlist| {
            let ids: Vec<&String> = playlist
                .paths
                .iter()
                .filter_map(|path| ids_by_path.get(&path.to_lowercase()))
                .collect();
            json!({ "id": playlist.id, "name": playlist.name, "items": ids })
        })
        .collect();

    items.sort_by(|a, b| b.0.cmp(&a.0));
    let items: Vec<serde_json::Value> = items.into_iter().map(|(_, item)| item).collect();
    let json = json!({ "items": items, "playlists": playlists }).to_string();
    Catalog {
        built: Instant::now(),
        json: Bytes::from(json),
        media,
        art,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_keys_exactly() {
        assert!(same(b"abc", b"abc"));
        assert!(!same(b"abc", b"abd"));
        assert!(!same(b"abc", b"abcd"));
    }

    #[test]
    fn ids_are_opaque_and_stable() {
        let id = opaque_id("Music/Song.mp3");
        assert!(is_id(&id));
        assert_eq!(id, opaque_id("music/song.MP3"));
        assert!(!is_id("../../windows/win.ini"));
    }

    #[test]
    fn reads_key_from_query_and_cookie() {
        assert_eq!(query_key(Some("x=1&k=abc")).as_deref(), Some("abc"));
        assert_eq!(query_key(Some("kk=abc")), None);
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, HeaderValue::from_static("a=1; frequency_key=xyz"));
        assert_eq!(cookie_key(&headers).as_deref(), Some("xyz"));
    }

    #[test]
    fn decodes_asset_urls() {
        assert_eq!(percent_decode("C%3A%5CCovers%5Ca.jpg"), "C:\\Covers\\a.jpg");
        assert_eq!(percent_decode("100%"), "100%");
    }
}

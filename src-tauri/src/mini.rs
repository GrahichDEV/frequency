//! The desktop mini player: a small always-on-top window that appears while the
//! main window sits in the tray (hidden) or is minimized, and something is loaded.
//!
//! The media element stays in the main webview — the main window is only ever
//! hidden, never destroyed, so playback keeps running. The main UI reports what
//! is loaded through `mini_update`; this module decides when the overlay shows.

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize};

pub const LABEL: &str = "mini";
const WIDTH: f64 = 320.0;
const HEIGHT_CONTROLS: f64 = 64.0;
const HEIGHT_VIDEO: f64 = 236.0;
const MARGIN: f64 = 16.0;

#[derive(Default)]
struct Inner {
    /// Setting: show the mini player at all.
    enabled: bool,
    /// Something is loaded (playing or paused).
    active: bool,
    /// The loaded item is a video and the "show video" setting is on.
    video: bool,
    /// The user closed the overlay (Alt+F4); stays away until the main window returns.
    dismissed: bool,
    shown: bool,
    shown_video: bool,
    /// Last left edge and bottom edge, in physical pixels — the bottom stays put
    /// when the window grows for video.
    anchor: Option<(i32, i32)>,
}

#[derive(Default)]
pub struct MiniState(Mutex<Inner>);

fn store_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("mini.json"))
}

/// Runs window work after the current event callback returns, on the async runtime.
///
/// Showing, resizing or moving a window synchronously inside a window/tray event
/// callback (or a main-thread command) re-enters the Windows event loop, which tao
/// answers with a panic ("event handler is re-entrant") — with `panic = "abort"`
/// that closes the app. Off the main thread, Tauri queues the window calls instead.
pub fn later(app: &AppHandle, work: impl FnOnce(&AppHandle) + Send + 'static) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move { work(&app) });
}

/// Restores the last position saved by `save`.
pub fn load(app: &AppHandle) {
    let anchor = store_path(app)
        .and_then(|file| std::fs::read_to_string(file).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| {
            let x = value.get("x")?.as_i64()?;
            let bottom = value.get("bottom")?.as_i64()?;
            Some((x as i32, bottom as i32))
        });
    if let Ok(mut inner) = app.state::<MiniState>().0.lock() {
        inner.anchor = anchor;
    }
}

/// Writes the last position next to the other app data.
pub fn save(app: &AppHandle) {
    let anchor = app.state::<MiniState>().0.lock().ok().and_then(|inner| inner.anchor);
    if let (Some((x, bottom)), Some(file)) = (anchor, store_path(app)) {
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(file, serde_json::json!({ "x": x, "bottom": bottom }).to_string());
    }
}

/// The overlay was dragged: remember where it sits.
pub fn moved(window: &tauri::Window, position: PhysicalPosition<i32>) {
    let height = window.outer_size().map(|size| size.height as i32).unwrap_or(0);
    let state = window.state::<MiniState>();
    let Ok(mut inner) = state.0.lock() else { return };
    if inner.shown {
        inner.anchor = Some((position.x, position.y + height));
    }
}

/// Alt+F4 on the overlay hides it until the main window has been shown again.
pub fn dismiss(app: &AppHandle) {
    if let Ok(mut inner) = app.state::<MiniState>().0.lock() {
        inner.dismissed = true;
    }
    sync(app, None);
}

/// Brings the main window back (tray click, tray menu, the overlay's open button).
pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    sync(app, Some(false));
}

/// Places the overlay: its remembered spot, or bottom-right above the taskbar.
fn place(app: &AppHandle, window: &tauri::WebviewWindow, anchor: Option<(i32, i32)>, video: bool) {
    let height = if video { HEIGHT_VIDEO } else { HEIGHT_CONTROLS };
    let monitor = anchor
        .and_then(|(x, bottom)| app.monitor_from_point(x as f64 + 8.0, bottom as f64 - 8.0).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };

    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (w, h) = ((WIDTH * scale).round() as i32, (height * scale).round() as i32);
    let margin = (MARGIN * scale).round() as i32;
    let (left, top) = (area.position.x, area.position.y);
    let (right, bottom) = (left + area.size.width as i32, top + area.size.height as i32);

    let (x, y) = match anchor {
        Some((x, anchor_bottom)) => (x, anchor_bottom - h),
        None => (right - w - margin, bottom - h - margin),
    };
    let x = x.clamp(left, (right - w).max(left));
    let y = y.clamp(top, (bottom - h).max(top));

    let _ = window.set_size(PhysicalSize::new(w as u32, h as u32));
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

/// Shows or hides the overlay to match the current state. `main_away` overrides
/// the window query when the caller already knows (e.g. right after a hide).
pub fn sync(app: &AppHandle, main_away: Option<bool>) {
    let Some(mini) = app.get_webview_window(LABEL) else { return };
    let away = main_away.unwrap_or_else(|| match app.get_webview_window("main") {
        Some(main) => {
            !main.is_visible().unwrap_or(true) || main.is_minimized().unwrap_or(false)
        }
        None => true,
    });

    // Decide under the lock, act without it: window calls can raise window
    // events (Moved) that take the same lock.
    let (show, hide, relayout, anchor, video) = {
        let state = app.state::<MiniState>();
        let Ok(mut inner) = state.0.lock() else { return };
        if !away {
            inner.dismissed = false;
        }
        let want = inner.enabled && inner.active && away && !inner.dismissed;
        let show = want && !inner.shown;
        let hide = !want && inner.shown;
        let relayout = want && (show || inner.shown_video != inner.video);
        if want {
            inner.shown_video = inner.video;
        }
        (show, hide, relayout, inner.anchor, inner.video)
    };

    if relayout {
        place(app, &mini, anchor, video);
    }
    if show {
        let _ = mini.show();
        let _ = mini.set_always_on_top(true);
    }
    if show || hide {
        if let Ok(mut inner) = app.state::<MiniState>().0.lock() {
            inner.shown = show;
        }
        let _ = app.emit_to(LABEL, "mini://visible", show);
    }
    if hide {
        let _ = mini.hide();
        save(app);
    }
}

/// The main UI reports the setting and what is loaded. Async, so it runs off the
/// main thread (see `later`).
#[tauri::command]
pub async fn mini_update(app: AppHandle, enabled: bool, active: bool, video: bool) {
    if let Ok(mut inner) = app.state::<MiniState>().0.lock() {
        inner.enabled = enabled;
        inner.active = active;
        inner.video = video;
    }
    sync(&app, None);
}

/// The overlay's "open Frequency" button.
#[tauri::command]
pub async fn mini_open_main(app: AppHandle) {
    show_main(&app);
}

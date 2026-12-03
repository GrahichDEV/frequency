mod addons;
mod commands;
mod crash_log;
mod discord;
mod jobs;
mod media_meta;
mod mini;
mod phone;
mod playlist;
mod tooling;
mod sources;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tauri::Manager;

use jobs::JobMap;
use tooling::ToolCache;

pub struct AppState {
    pub tools: Mutex<ToolCache>,
    pub jobs: JobMap,
    /// Mutable: the user can point the app at another library folder.
    pub download_dir: Mutex<PathBuf>,
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show = MenuItem::with_id(app, "show", "Open Frequency", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().unwrap())
        .tooltip("Frequency")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => mini::later(app, mini::show_main),
            "quit" => {
                mini::save(app);
                app.exit(0)
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                mini::later(tray.app_handle(), mini::show_main);
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    crash_log::install();
    tauri::Builder::default()
        // One Frequency at a time: a second start brings the running window to the
        // front instead (two copies would fight over the same WebView2 data folder and
        // the second one failed to create its webview). Must be the first plugin.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            mini::later(app, mini::show_main);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Signed self-updates (endpoint + public key in tauri.conf.json) and relaunch.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Signed self-updates (endpoint + public key in tauri.conf.json) and relaunch.
        // Managed before any window exists: window events read it straight away.
        .manage(mini::MiniState::default())
        // Discord Rich Presence worker (connects lazily, only when something plays).
        .manage(discord::DiscordState::default())
        // "Listen on your phone" LAN server (off unless the user turned it on).
        .manage(phone::PhoneState::default())
        // "Phone app (anywhere)": the built-in remote access (off unless turned on).
        .manage(phone::remote::RemoteState::default())
        // Add-ons ask for media through http://addon.localhost/<id>/v1/... (addons/mod.rs).
        .register_asynchronous_uri_scheme_protocol("addon", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(addons::protocol(&app, &request));
            });
        })
        .on_window_event(|window, event| {
            use tauri::WindowEvent;
            let app = window.app_handle();
            if window.label() == mini::LABEL {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        mini::later(app, mini::dismiss);
                    }
                    WindowEvent::Moved(position) => mini::moved(window, *position),
                    _ => {}
                }
                return;
            }
            match event {
                // Closing the window keeps Frequency in the tray instead of quitting.
                // It is only hidden, never destroyed, so playback keeps running.
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let main = window.clone();
                    mini::later(app, move |app| {
                        let _ = main.hide();
                        mini::sync(app, Some(true));
                    });
                }
                // Minimize, restore and focus changes decide whether the mini player shows.
                WindowEvent::Resized(_) | WindowEvent::Focused(_) => {
                    mini::later(app, |app| mini::sync(app, None))
                }
                _ => {}
            }
        })
        .setup(|app| {
            let download_dir = app
                .path()
                .download_dir()
                .map(|dir| {
                    let current = dir.join("Frequency");
                    let legacy = dir.join("Grabbit");
                    if current.is_dir() {
                        current
                    } else if legacy.is_dir() {
                        // One-time move of a library created under the app's old name.
                        if std::fs::rename(&legacy, &current).is_ok() {
                            current
                        } else {
                            legacy
                        }
                    } else {
                        current
                    }
                })
                .unwrap_or_else(|_| {
                    app.path()
                        .app_data_dir()
                        .unwrap_or_else(|_| PathBuf::from("."))
                        .join("downloads")
                });

            // A folder chosen in Settings wins over the default.
            let configured = app
                .path()
                .app_data_dir()
                .ok()
                .map(|dir| dir.join("settings.json"))
                .and_then(|file| std::fs::read_to_string(file).ok())
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .and_then(|value| {
                    value
                        .get("mediaDir")
                        .and_then(|dir| dir.as_str())
                        .map(|dir| PathBuf::from(dir))
                });

            let download_dir = configured.unwrap_or(download_dir);

            let _ = std::fs::create_dir_all(&download_dir);
            let _ = app
                .asset_protocol_scope()
                .allow_directory(&download_dir, true);

            // Converted files live in the app cache and need to be playable too.
            if let Ok(cache) = app.path().app_cache_dir() {
                let _ = app
                    .asset_protocol_scope()
                    .allow_directory(cache.join("converted"), true);
                // Covers read from the tags of indexed files (media_meta.rs).
                let _ = app
                    .asset_protocol_scope()
                    .allow_directory(cache.join("covers"), true);
            }

            // Sources can live anywhere (SMB shares, other drives): the webview may
            // only load files from folders it has been explicitly allowed to serve.
            let settings_path = app
                .path()
                .app_data_dir()
                .map(|dir| dir.join("settings.json"));
            if let Ok(path) = settings_path {
                if let Ok(text) = std::fs::read_to_string(path) {
                    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                        if let Some(sources) = value.get("sources").and_then(|list| list.as_array()) {
                            for source in sources {
                                if let Some(folder) = source.as_str() {
                                    let _ = app
                                        .asset_protocol_scope()
                                        .allow_directory(std::path::Path::new(folder), true);
                                }
                            }
                        }
                    }
                }
            }

            build_tray(app)?;
            mini::load(app.handle());

            app.manage(AppState {
                tools: Mutex::new(ToolCache::default()),
                jobs: Arc::new(Mutex::new(HashMap::new())),
                download_dir: Mutex::new(download_dir),
            });

            // 0.7.0: the "Remote access" add-on became "Phone app (anywhere)". Takes over
            // its pairing and switches it off before any add-on starts.
            phone::remote::migrate(app.handle());
            // Needs AppState (the library folder), so only after it is managed.
            phone::restore(app.handle());
            // Starts enabled add-ons in the background (they get the library folder).
            addons::init(app.handle());

            // The windows are created only now (`"create": false` in tauri.conf.json).
            // Tauri builds configured windows *before* this setup hook runs, so their
            // pages could call commands that read `AppState` before it was managed —
            // `state()` then panics inside the webview callback and the app aborts
            // (the 0.3.0 crash on a cold first start).
            for config in app.config().app.windows.clone() {
                tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?.build()?;
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_environment,
            commands::get_settings,
            commands::convert_to_mp3,
            commands::forget_indexed,
            commands::scan_sources,
            commands::load_source_index,
            commands::source_info,
            commands::add_source,
            commands::remove_source,
            commands::import_library,
            commands::set_media_dir,
            commands::ensure_ytdlp,
            commands::fetch_info,
            commands::playlist_info,
            commands::channel_art,
            commands::load_artists,
            commands::save_artists,
            commands::start_download,
            commands::cancel_download,
            commands::job_status,
            commands::delete_file,
            commands::reveal_path,
            commands::load_library,
            commands::save_library,
            mini::mini_update,
            mini::mini_open_main,
            discord::discord_presence,
            discord::discord_clear,
            phone::phone_status,
            phone::phone_set_enabled,
            phone::phone_new_key,
            phone::phone_set_send_defaults,
            phone::phone_send_update,
            phone::remote::remote_status,
            phone::remote::remote_set_enabled,
            phone::remote::remote_new_pairing,
            phone::remote::remote_dismiss_notice,
            phone::remote::remote_firewall_status,
            phone::remote::remote_firewall_allow,
            addons::addons_list,
            addons::addons_inspect,
            addons::addons_install,
            addons::addons_set_enabled,
            addons::addons_remove,
            addons::addons_set_settings,
            addons::addons_call,
            addons::addons_firewall_status,
            addons::addons_firewall_allow,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Frequency")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                addons::shutdown(app);
            }
        });
}

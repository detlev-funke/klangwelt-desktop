//! Klangwelt app (desktop): the Tauri shell around the shared core
//! (`klang-app`).
//!
//! * Every UI call the core knows goes to its command table
//!   (`klang_app::commands`) – the same one the web core uses in the browser.
//!   Only commands that exist on the desktop alone live here (close window,
//!   "Show in folder", the file picker for projects, download and manage
//!   libraries).
//! * The desktop's [`klang_app::Host`]: Tauri events and the operating
//!   system's folders.
//! * Plus the MCP server for the agent (`mcp.rs`) and the command line.

pub mod cli;
mod dialog;
mod libraries;
mod library;
mod mcp;

// Core modules the shell needs itself.
use klang_app::{settings, state};

use klang_app::commands;
use serde::Serialize;
use state::AppState;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::ipc::{Invoke, InvokeBody, InvokeError, InvokeResponseBody};
use tauri::{Emitter, Manager};

/// The platform for the core: Tauri events and the operating system's folders.
struct DesktopHost(tauri::AppHandle);

impl klang_app::Host for DesktopHost {
    fn emit_json(&self, event: &str, json: String) {
        let _ = self.0.emit_str(event, json);
    }

    /// Documents/Klangwelt/Projekte.
    fn projects_dir(&self) -> PathBuf {
        let p = self.0.path();
        p.document_dir()
            .or_else(|_| p.app_data_dir())
            .unwrap_or_else(|_| std::env::temp_dir())
            .join("Klangwelt")
            .join("Projekte")
    }

    fn library_root(&self) -> PathBuf {
        library::default_root(&self.0)
    }
}

/// Settings file: local app data folder; with `KLANGWELT_BIBLIOTHEK` in that
/// folder (tests).
fn settings_file(app: &tauri::AppHandle) -> PathBuf {
    if let Some(r) = std::env::var_os("KLANGWELT_BIBLIOTHEK").filter(|r| !r.is_empty()) {
        return PathBuf::from(r).join(settings::FILE);
    }
    let p = app.path();
    p.app_local_data_dir().or_else(|_| p.app_data_dir()).unwrap_or_else(|_| std::env::temp_dir()).join(settings::FILE)
}

// ---------------------------------------------------------------- Desktop-only commands

/// Why closing was held back.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CloseInfo {
    dirty: bool,
    /// Library work in progress (downloading, indexing), in words.
    busy: Option<String>,
}

/// Shows an exported file in the file manager (Explorer, Finder; on Linux the
/// folder).
#[tauri::command]
async fn export_reveal(path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(&path);
    if !p.exists() {
        return Err(klang_i18n::tr!("{path} no longer exists", path = path));
    }
    #[cfg(windows)]
    {
        let arg = if p.is_dir() { p.display().to_string() } else { format!("/select,{}", p.display()) };
        std::process::Command::new("explorer").arg(arg).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if !p.is_dir() {
            cmd.arg("-R"); // highlight in Finder
        }
        cmd.arg(&p).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = if p.is_dir() { p.clone() } else { p.parent().map(std::path::Path::to_path_buf).unwrap_or_else(|| p.clone()) };
        std::process::Command::new("xdg-open").arg(dir).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Interface size (gear menu): the webview's zoom. That is the browser's own page zoom,
/// so pointer events, element boxes and canvas sizes in the page stay in one coordinate
/// system and every hit test keeps working. Remembered in the settings file and applied
/// at the next start before the window shows (`run_with`).
const UI_SCALE: &str = "ui_scale";

fn clamp_ui_scale(s: f64) -> f64 {
    if s.is_finite() {
        (s.clamp(0.4, 2.0) * 100.0).round() / 100.0
    } else {
        1.0
    }
}

fn saved_ui_scale(app: &tauri::AppHandle) -> f64 {
    settings::read(&settings_file(app)).get(UI_SCALE).and_then(serde_json::Value::as_f64).map(clamp_ui_scale).unwrap_or(1.0)
}

#[tauri::command]
fn ui_scale_get(app: tauri::AppHandle) -> f64 {
    saved_ui_scale(&app)
}

/// Sets the interface size (1 = 100 %) and answers the one that applies.
#[tauri::command]
fn ui_scale_set(app: tauri::AppHandle, scale: f64) -> Result<f64, String> {
    let s = clamp_ui_scale(scale);
    if let Some(w) = app.get_webview_window("main") {
        w.set_zoom(s).map_err(|e| e.to_string())?;
    }
    settings::set(&settings_file(&app), UI_SCALE, serde_json::Value::from(s))?;
    Ok(s)
}

/// Opens a web page in the system's browser (the gear menu's project page). Only https
/// addresses, handed over as one argument – nothing a shell would interpret.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let plain = url.starts_with("https://") && url.len() < 2048 && !url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"');
    if !plain {
        return Err(klang_i18n::tr!("Not a web address: {url}", url = url));
    }
    #[cfg(windows)]
    std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url]).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&url).spawn().map_err(|e| e.to_string())?;
    #[cfg(all(unix, not(target_os = "macos")))]
    std::process::Command::new("xdg-open").arg(&url).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// The system's file picker for a .klangwelt file ("Choose file…" in the Open
/// dialog); starts in the project folder. The path to open it with, `None` when
/// cancelled. The browser's shell answers the same command with its file picker.
#[tauri::command]
async fn project_pick(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let start_dir = klang_app::Host::projects_dir(&DesktopHost(app.clone()));
    // the dialog is modal to the window (Windows: handle as a number, to cross threads)
    #[cfg(windows)]
    let owner = app.get_webview_window("main").and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize);
    #[cfg(not(windows))]
    let owner = None;
    let (title, filter) = (klang_i18n::tr!("Open project"), klang_i18n::tr!("Klangwelt project"));
    tauri::async_runtime::spawn_blocking(move || dialog::pick_project(owner, &start_dir, &title, &filter))
        .await
        .map_err(|e| klang_i18n::tr!("Cancelled: {error}", error = e))?
}

/// Closes the app, even with unsaved changes (after confirmation in the UI).
#[tauri::command]
async fn app_close(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.force_close.store(true, Ordering::SeqCst);
    // closed on purpose (saved, or "Don't save"): no recovery copy for the next start
    klang_app::autosave::clear_recovery(&state);
    app.exit(0);
    Ok(())
}

// ---------------------------------------------------------------- Forwarding to the core

/// A call the core knows: runs in the background (like the `async` commands
/// before) and returns the finished JSON response. The export renders for a
/// long time – it runs on its own thread, the UI stays usable.
fn invoke_core(invoke: Invoke) {
    let Invoke { message, resolver, .. } = invoke;
    let long = LONG_RUNNING.contains(&message.command());
    let run = move || {
        let webview = message.webview();
        let state = webview.state::<AppState>();
        let null = serde_json::Value::Null;
        let args = match message.payload() {
            InvokeBody::Json(v) => v,
            InvokeBody::Raw(_) => &null,
        };
        commands::call(&state, message.command(), args).map(InvokeResponseBody::Json).map_err(|e| InvokeError(serde_json::Value::String(e)))
    };
    if long {
        resolver.respond_async_serialized(async move {
            tauri::async_runtime::spawn_blocking(run)
                .await
                .map_err(|e| InvokeError(serde_json::Value::String(klang_i18n::tr!("Cancelled: {error}", error = e))))?
        });
    } else {
        resolver.respond_async_serialized(async move { run() });
    }
}

/// Commands that compute for a long time and run on their own thread (not on
/// one of the control flow's).
const LONG_RUNNING: &[&str] = &["export_run"];

fn status_loop(handle: tauri::AppHandle) {
    loop {
        std::thread::sleep(Duration::from_millis(33));
        let st = handle.state::<AppState>();
        // work on the side: pre-render clips when the live mixer can't keep up; the
        // agent indicator (listening, working, connected – also timed out) is reported
        // from here too, as in the browser
        st.tick();
        if handle.emit("engine-status", st.status()).is_err() {
            break;
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    run_with(None)
}

/// `KLANGWELT_HINTERGRUND=1`: window for automated tests in the background –
/// off screen, no taskbar entry, no focus. The UI still runs and renders
/// (tests drive it through the debug port).
pub fn background_mode() -> bool {
    std::env::var_os("KLANGWELT_HINTERGRUND").is_some_and(|v| !v.is_empty() && v != "0")
}

fn show_in_background(w: &tauri::WebviewWindow) {
    let _ = w.set_skip_taskbar(true);
    let _ = w.set_position(tauri::PhysicalPosition::new(-24000, -24000));
    // As large as the viewport the e2e harness emulates (1600 × 1000): the WebView drops
    // input beyond its real size, so with the default 1440 × 900 the wheel never reached
    // anything in the bottom 100 pixels of the page (the library's note roll).
    let _ = w.set_size(tauri::LogicalSize::new(1600.0, 1000.0));
    #[cfg(windows)]
    if let Ok(hwnd) = w.hwnd() {
        #[link(name = "user32")]
        extern "system" {
            fn ShowWindow(hwnd: *mut std::ffi::c_void, cmd: i32) -> i32;
        }
        const SW_SHOWNOACTIVATE: i32 = 4;
        // SAFETY: valid window handle of our own window.
        unsafe {
            ShowWindow(hwnd.0 as _, SW_SHOWNOACTIVATE);
        }
    }
    #[cfg(not(windows))]
    let _ = w.show();
}

/// Desktop-only commands; the core answers everything else.
fn desktop_commands() -> impl Fn(Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        app_close,
        export_reveal,
        open_url,
        ui_scale_get,
        ui_scale_set,
        project_pick,
        library::library_add,
        libraries::library_list,
        libraries::library_create,
        libraries::library_switch,
        libraries::library_rename,
        libraries::library_delete,
        library::library_catalog,
        library::library_download,
        library::library_dequeue,
        library::library_cancel,
        library::library_enrich,
        library::library_reindex,
    ]
}

/// Starts the window; `open`: project file to open right away
/// (double-click on a .klangwelt file).
pub fn run_with(open: Option<std::path::PathBuf>) {
    let desktop = desktop_commands();
    tauri::Builder::default()
        .manage(AppState::new())
        .setup(move |app| {
            let handle = app.handle().clone();
            app.state::<AppState>().set_host(Box::new(DesktopHost(handle.clone())));
            // The window starts invisible (tauri.conf.json) and appears here –
            // for automated tests in the background, without popping up.
            if let Some(w) = app.get_webview_window("main") {
                // the interface size of last time, before anything shows
                let scale = saved_ui_scale(&handle);
                if scale != 1.0 {
                    let _ = w.set_zoom(scale);
                }
                if background_mode() {
                    show_in_background(&w);
                } else {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            if let Some(p) = &open {
                if let Err(e) = app.state::<AppState>().open_project(p) {
                    eprintln!("{}: {e}", p.display());
                }
            }
            // Apply remembered settings (metronome on/off, audio devices from last time)
            {
                let st = app.state::<AppState>();
                let file = settings_file(&handle);
                let saved = settings::read(&file);
                if let Some(on) = saved.get("metronom").and_then(serde_json::Value::as_bool) {
                    let _ = st.set_metronome(on);
                }
                st.apply_audio_settings(&saved);
                *st.settings_file.lock().unwrap_or_else(|e| e.into_inner()) = Some(file);
            }
            mcp::start(handle.clone());
            // Load the active library (set it up on first run), then resume
            // interrupted downloading/importing
            libraries::startup(&handle);
            std::thread::Builder::new().name("klang-status".into()).spawn(move || status_loop(handle))?;
            Ok(())
        })
        // Unsaved changes or library work in progress: hold back closing, the
        // UI asks.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let st = window.state::<AppState>();
                let busy = library::busy(&st);
                if (st.is_dirty() || busy.is_some()) && !st.force_close.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("close-requested", CloseInfo { dirty: st.is_dirty(), busy });
                } else {
                    // a normal close: nothing to recover at the next start
                    klang_app::autosave::clear_recovery(&st);
                }
            }
        })
        .invoke_handler(move |invoke| {
            if commands::has(invoke.message.command()) {
                invoke_core(invoke);
                true
            } else {
                desktop(invoke)
            }
        })
        .run(tauri::generate_context!())
        .expect("Klangwelt konnte nicht gestartet werden");
}

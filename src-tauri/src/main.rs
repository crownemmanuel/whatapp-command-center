use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    path::BaseDirectory, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Monitor,
    RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_updater::UpdaterExt;

#[derive(Default)]
struct BackendState {
    url: Mutex<Option<String>>,
    error: Mutex<Option<String>>,
    child: Mutex<Option<CommandChild>>,
    second_screen_monitor: Mutex<String>,
}

#[derive(Default)]
struct DesktopState {
    minimize_to_tray: AtomicBool,
    quitting: AtomicBool,
    startup_settings_seen: AtomicBool,
    main_fullscreen: AtomicBool,
    second_screen_item: Mutex<Option<MenuItem<tauri::Wry>>>,
}

const TRAY_ID: &str = "main-tray";
const DISPLAY_LABEL: &str = "display";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendStatus {
    ready: bool,
    url: Option<String>,
    error: Option<String>,
}

#[tauri::command]
fn backend_status(state: State<'_, BackendState>) -> BackendStatus {
    let url = state.url.lock().expect("backend url lock").clone();
    let error = state.error.lock().expect("backend error lock").clone();
    BackendStatus {
        ready: url.is_some(),
        url,
        error,
    }
}

#[tauri::command]
fn open_in_browser(app: AppHandle, state: State<'_, BackendState>) -> Result<(), String> {
    let url = state
        .url
        .lock()
        .map_err(|_| "Could not read backend URL".to_string())?
        .clone()
        .ok_or_else(|| "The dashboard is not ready yet.".to_string())?;
    let display_url = format!("{}/?display=1", url.trim_end_matches('/'));
    app.opener()
        .open_url(display_url, None::<String>)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<Value, String> {
    if cfg!(debug_assertions) {
        return Err(
            "Development builds update from git. Install a release to use app updates.".into(),
        );
    }
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    Ok(match update {
        Some(update) => serde_json::json!({"version": update.version, "notes": update.body}),
        None => serde_json::json!({"current": true}),
    })
}

#[tauri::command]
async fn install_update(app: AppHandle, version: String) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Install updates from a release build.".into());
    }
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("No update is available")?;
    if update.version != version {
        return Err("The release changed. Check again.".into());
    }
    let progress_app = app.clone();
    let bytes = update
        .download(
            move |chunk, total| {
                let _ = progress_app.emit(
                    "update-progress",
                    serde_json::json!({"chunk": chunk, "total": total}),
                );
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    // Keep receiving messages during download. Stop only once verified bytes are ready.
    let child = app
        .state::<BackendState>()
        .child
        .lock()
        .map_err(|e| e.to_string())?
        .take();
    if let Some(child) = child {
        child.kill().map_err(|e| e.to_string())?;
    }
    update.install(bytes).map_err(|e| e.to_string())?;
    app.restart();
}

fn show_updates(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("updates") {
        window.set_focus()?;
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(
        app,
        "updates",
        tauri::WebviewUrl::App("updates.html".into()),
    )
    .title("App Updates")
    .inner_size(520.0, 460.0)
    .build()?;
    Ok(())
}

fn kill_backend(app: &AppHandle) {
    let child = app
        .state::<BackendState>()
        .child
        .lock()
        .ok()
        .and_then(|mut child| child.take());
    if let Some(child) = child {
        let _ = child.kill();
    }
}

fn send_to_backend(app: &AppHandle, message: Value) {
    let state = app.state::<BackendState>();
    let Ok(mut child) = state.child.lock() else {
        return;
    };
    if let Some(child) = child.as_mut() {
        let _ = child.write(format!("{message}\n").as_bytes());
    }
}

fn monitor_name(monitor: &Monitor, index: usize) -> String {
    monitor
        .name()
        .cloned()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| format!("Display {}", index + 1))
}

fn same_monitor(a: &Monitor, b: &Monitor) -> bool {
    a.name() == b.name() && a.position() == b.position()
}

fn send_screens(app: &AppHandle) {
    let monitors = app.available_monitors().unwrap_or_default();
    let primary = app.primary_monitor().ok().flatten();
    let screens: Vec<Value> = monitors
        .iter()
        .enumerate()
        .map(|(index, monitor)| {
            serde_json::json!({
                "name": monitor_name(monitor, index),
                "width": monitor.size().width,
                "height": monitor.size().height,
                "primary": primary.as_ref().is_some_and(|p| same_monitor(p, monitor)),
            })
        })
        .collect();
    send_to_backend(app, serde_json::json!({"type": "screens", "screens": screens}));
}

fn set_second_screen_open(app: &AppHandle, open: bool) {
    send_to_backend(
        app,
        serde_json::json!({"type": "second-screen-state", "open": open}),
    );
    let item = app
        .state::<DesktopState>()
        .second_screen_item
        .lock()
        .ok()
        .and_then(|item| item.clone());
    if let Some(item) = item {
        let _ = item.set_text(if open {
            "Close Second Screen"
        } else {
            "Open Second Screen"
        });
    }
}

/// Picks the named monitor, else the first non-primary one. None means there is no second monitor.
fn pick_second_monitor(app: &AppHandle, name: &str) -> Option<Monitor> {
    let monitors = app.available_monitors().ok()?;
    if monitors.len() < 2 {
        return None;
    }
    let name = name.trim();
    if !name.is_empty() {
        if let Some(index) = monitors
            .iter()
            .enumerate()
            .position(|(index, monitor)| monitor_name(monitor, index) == name)
        {
            return monitors.into_iter().nth(index);
        }
    }
    let primary = app.primary_monitor().ok().flatten();
    monitors
        .into_iter()
        .find(|monitor| !primary.as_ref().is_some_and(|p| same_monitor(p, monitor)))
}

fn open_second_screen(app: &AppHandle, monitor: &str) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(DISPLAY_LABEL) {
        return window.set_focus().map_err(|e| e.to_string());
    }
    let base = app
        .state::<BackendState>()
        .url
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("The dashboard is not ready yet.")?;
    let url: tauri::Url = format!("{}/?display=1&kiosk=1", base.trim_end_matches('/'))
        .parse()
        .map_err(|e| format!("Invalid display URL: {e}"))?;
    let builder = WebviewWindowBuilder::new(app, DISPLAY_LABEL, WebviewUrl::External(url))
        .title("Command Center Display")
        .visible(false);

    let window = match pick_second_monitor(app, monitor) {
        Some(target) => {
            let scale = target.scale_factor();
            let position: LogicalPosition<f64> = target.position().to_logical(scale);
            let size: LogicalSize<f64> = target.size().to_logical(scale);
            let window = builder
                .decorations(false)
                .position(position.x, position.y)
                .inner_size(size.width, size.height)
                .build()
                .map_err(|e| e.to_string())?;
            window.show().map_err(|e| e.to_string())?;
            window.set_fullscreen(true).map_err(|e| e.to_string())?;
            window
        }
        // Single monitor: a normal window, so the user can still reach the main window.
        None => {
            let window = builder
                .inner_size(1280.0, 720.0)
                .build()
                .map_err(|e| e.to_string())?;
            window.show().map_err(|e| e.to_string())?;
            window
        }
    };

    let destroyed_app = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            set_second_screen_open(&destroyed_app, false);
        }
    });
    set_second_screen_open(app, true);
    Ok(())
}

fn close_second_screen(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(DISPLAY_LABEL) {
        let _ = window.destroy();
    }
}

fn toggle_second_screen(app: &AppHandle) {
    if app.get_webview_window(DISPLAY_LABEL).is_some() {
        close_second_screen(app);
    } else {
        let monitor = stored_monitor(app);
        if let Err(error) = open_second_screen(app, &monitor) {
            println!("could not open second screen: {error}");
        }
    }
}

fn stored_monitor(app: &AppHandle) -> String {
    app.state::<BackendState>()
        .second_screen_monitor
        .lock()
        .map(|name| name.clone())
        .unwrap_or_default()
}

fn show_main(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

fn quit_app(app: &AppHandle) {
    app.state::<DesktopState>()
        .quitting
        .store(true, Ordering::SeqCst);
    kill_backend(app);
    app.exit(0);
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "tray-show", "Show Command Center", true, None::<&str>)?;
    let second_screen = MenuItem::with_id(
        app,
        "tray-second-screen",
        "Open Second Screen",
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &show,
            &second_screen,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    *app.state::<DesktopState>()
        .second_screen_item
        .lock()
        .expect("tray item lock") = Some(second_screen);

    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("WhatsApp Command Center")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    let tray = tray.build(app)?;
    // Shown once the backend reports minimizeToTray.
    tray.set_visible(false)?;
    Ok(())
}

fn apply_desktop_settings(app: &AppHandle, value: &Value) {
    let minimize_to_tray = value
        .get("minimizeToTray")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let auto_open = value
        .get("secondScreenEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let monitor = value
        .get("secondScreenMonitor")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let desktop = app.state::<DesktopState>();
    desktop
        .minimize_to_tray
        .store(minimize_to_tray, Ordering::SeqCst);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(minimize_to_tray);
    }
    if let Ok(mut stored) = app.state::<BackendState>().second_screen_monitor.lock() {
        *stored = monitor.clone();
    }
    send_screens(app);

    let first = !desktop.startup_settings_seen.swap(true, Ordering::SeqCst);
    if first && auto_open && app.get_webview_window(DISPLAY_LABEL).is_none() {
        if let Err(error) = open_second_screen(app, &monitor) {
            println!("could not open second screen: {error}");
        }
    }
}

// The webview blocks the HTML fullscreen API, so the page asks the shell to fullscreen the window.
fn set_main_fullscreen(app: &AppHandle, open: bool) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.set_fullscreen(open) {
            println!("could not change fullscreen: {error}");
        }
    }
}

fn report_main_fullscreen(app: &AppHandle, open: bool) {
    let desktop = app.state::<DesktopState>();
    if desktop.main_fullscreen.swap(open, Ordering::SeqCst) != open {
        send_to_backend(
            app,
            serde_json::json!({"type": "main-fullscreen-state", "open": open}),
        );
    }
}

fn handle_second_screen_event(app: &AppHandle, value: &Value) {
    let open = value.get("open").and_then(Value::as_bool).unwrap_or(false);
    if open {
        let monitor = value
            .get("monitor")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| stored_monitor(app));
        if let Err(error) = open_second_screen(app, &monitor) {
            println!("could not open second screen: {error}");
        }
    } else {
        close_second_screen(app);
    }
    send_screens(app);
}

fn main() {
    tauri::Builder::default()
        .manage(BackendState::default())
        .manage(DesktopState::default())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            backend_status,
            open_in_browser,
            check_update,
            install_update
        ])
        .setup(|app| {
            let updates =
                MenuItem::with_id(app, "updates", "Check for Updates…", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &Submenu::with_items(
                        app,
                        "Command Center",
                        true,
                        &[
                            &updates,
                            &PredefinedMenuItem::separator(app)?,
                            &PredefinedMenuItem::quit(app, None)?,
                        ],
                    )?,
                    &Submenu::with_items(
                        app,
                        "Edit",
                        true,
                        &[
                            &PredefinedMenuItem::undo(app, None)?,
                            &PredefinedMenuItem::redo(app, None)?,
                            &PredefinedMenuItem::cut(app, None)?,
                            &PredefinedMenuItem::copy(app, None)?,
                            &PredefinedMenuItem::paste(app, None)?,
                            &PredefinedMenuItem::select_all(app, None)?,
                        ],
                    )?,
                ],
            )?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "updates" => {
                    let _ = show_updates(app);
                }
                "tray-show" => show_main(app),
                "tray-second-screen" => toggle_second_screen(app),
                "tray-quit" => quit_app(app),
                _ => {}
            });
            build_tray(app.handle())?;
            let update_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if !cfg!(debug_assertions) {
                    if let Ok(updater) = update_app.updater() {
                        if let Ok(Some(_)) = updater.check().await {
                            let _ = show_updates(&update_app);
                        }
                    }
                }
            });
            let handle = app.handle().clone();
            if let Err(error) = start_backend(handle.clone()) {
                let state = handle.state::<BackendState>();
                *state.error.lock().expect("backend error lock") = Some(error);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let app = window.app_handle();
            let desktop = app.state::<DesktopState>();
            let to_tray = desktop.minimize_to_tray.load(Ordering::SeqCst)
                && !desktop.quitting.load(Ordering::SeqCst);
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if to_tray {
                        api.prevent_close();
                        hide_main(app);
                    } else {
                        quit_app(app);
                    }
                }
                WindowEvent::Resized(_) => {
                    if to_tray && window.is_minimized().unwrap_or(false) {
                        hide_main(app);
                    }
                    report_main_fullscreen(app, window.is_fullscreen().unwrap_or(false));
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            // Covers Cmd+Q and any other exit path so the node sidecar never outlives the app.
            RunEvent::Exit => kill_backend(app),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main(app),
            _ => {}
        });
}

fn start_backend(app: AppHandle) -> Result<(), String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    fs::create_dir_all(&app_data_dir)
        .map_err(|error| format!("Could not create app data directory: {error}"))?;

    let backend_entry = app
        .path()
        .resolve(
            "resources/backend/src/desktop-sidecar.js",
            BaseDirectory::Resource,
        )
        .map_err(|error| format!("Could not resolve bundled backend: {error}"))?;

    let (mut rx, child) = app
        .shell()
        .sidecar("wacc-node")
        .map_err(|error| format!("Could not create backend sidecar command: {error}"))?
        .args([
            backend_entry.to_string_lossy().to_string(),
            "--data-dir".to_string(),
            app_data_dir.to_string_lossy().to_string(),
            "--host".to_string(),
            "0.0.0.0".to_string(),
            "--port".to_string(),
            "3399".to_string(),
        ])
        .spawn()
        .map_err(|error| format!("Could not start backend sidecar: {error}"))?;

    let state = app.state::<BackendState>();
    *state.child.lock().expect("backend child lock") = Some(child);

    tauri::async_runtime::spawn(async move {
        let mut stdout_buffer = String::new();
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    stdout_buffer.push_str(&String::from_utf8_lossy(&bytes));
                    process_stdout_buffer(&app, &mut stdout_buffer);
                }
                CommandEvent::Stderr(bytes) => {
                    let text = String::from_utf8_lossy(&bytes).trim().to_string();
                    if !text.is_empty() {
                        println!("backend stderr: {text}");
                    }
                }
                CommandEvent::Error(error) => {
                    set_backend_error(&app, error);
                }
                CommandEvent::Terminated(payload) => {
                    if payload.code.unwrap_or_default() != 0 {
                        set_backend_error(
                            &app,
                            format!("Backend exited with status {:?}", payload.code),
                        );
                    }
                }
                _ => {}
            }
        }
    });

    Ok(())
}

fn process_stdout_buffer(app: &AppHandle, buffer: &mut String) {
    while let Some(index) = buffer.find('\n') {
        let line = buffer[..index].trim().to_string();
        *buffer = buffer[index + 1..].to_string();
        if line.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(&line) {
            match value.get("type").and_then(Value::as_str) {
                Some("ready") => {
                    if let Some(url) = value.get("url").and_then(Value::as_str) {
                        let state = app.state::<BackendState>();
                        *state.url.lock().expect("backend url lock") = Some(url.to_string());
                        *state.error.lock().expect("backend error lock") = None;
                        let _ = app.emit("backend-ready", url.to_string());
                        send_screens(app);
                    }
                }
                Some("desktop-settings") => apply_desktop_settings(app, &value),
                Some("second-screen") => handle_second_screen_event(app, &value),
                Some("main-fullscreen") => set_main_fullscreen(
                    app,
                    value.get("open").and_then(Value::as_bool).unwrap_or(false),
                ),
                Some("error") => {
                    let message = value
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Backend error")
                        .to_string();
                    set_backend_error(app, message);
                }
                _ => {}
            }
        } else {
            println!("backend stdout: {line}");
        }
    }
}

fn set_backend_error(app: &AppHandle, message: String) {
    let state = app.state::<BackendState>();
    *state.error.lock().expect("backend error lock") = Some(message.clone());
    let _ = app.emit("backend-error", message);
}

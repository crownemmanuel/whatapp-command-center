use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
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
    error: Mutex<Option<BackendError>>,
    child: Mutex<Option<CommandChild>>,
    /// Set once the current child has exited, so a graceful stop knows when to stop waiting.
    exited: Mutex<Option<Arc<AtomicBool>>>,
    /// Bumped on every start and stop. Events from an older child are ignored.
    generation: AtomicU64,
    crash_restarts: AtomicU32,
    second_screen_monitor: Mutex<String>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendError {
    message: String,
    code: Option<String>,
    port: Option<u16>,
    suggested_port: Option<u16>,
}

#[derive(Default)]
struct DesktopState {
    minimize_to_tray: AtomicBool,
    quitting: AtomicBool,
    startup_settings_seen: AtomicBool,
    main_fullscreen: AtomicBool,
    /// The user wants the second screen open. The watchdog reopens it when it can.
    display_wanted: AtomicBool,
    /// The display window covers a second monitor (fullscreen, on top, not closable).
    display_kiosk: AtomicBool,
    display_opening: AtomicBool,
    main_start_url: Mutex<Option<tauri::Url>>,
    second_screen_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    show_item: Mutex<Option<MenuItem<tauri::Wry>>>,
}

const TRAY_ID: &str = "main-tray";
const DISPLAY_LABEL: &str = "display";
const MAX_CRASH_RESTARTS: u32 = 3;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendStatus {
    ready: bool,
    url: Option<String>,
    error: Option<String>,
    error_code: Option<String>,
    port: Option<u16>,
    suggested_port: Option<u16>,
}

#[tauri::command]
fn backend_status(state: State<'_, BackendState>) -> BackendStatus {
    let url = state.url.lock().expect("backend url lock").clone();
    let error = state.error.lock().expect("backend error lock").clone();
    BackendStatus {
        ready: url.is_some(),
        url,
        error: error.as_ref().map(|e| e.message.clone()),
        error_code: error.as_ref().and_then(|e| e.code.clone()),
        port: error.as_ref().and_then(|e| e.port),
        suggested_port: error.as_ref().and_then(|e| e.suggested_port),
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

/// Stops the backend and starts it again, optionally on a new port that is then saved.
#[tauri::command]
fn restart_backend(app: AppHandle, port: Option<u16>) -> Result<(), String> {
    if let Some(port) = port {
        if port < 1024 {
            return Err("Choose a port from 1024 to 65535.".into());
        }
    }
    app.state::<BackendState>()
        .crash_restarts
        .store(0, Ordering::SeqCst);
    restart_backend_in_background(&app, port);
    Ok(())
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
    app.state::<DesktopState>()
        .quitting
        .store(true, Ordering::SeqCst);
    let stop_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || stop_backend(&stop_app))
        .await
        .map_err(|e| e.to_string())?;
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

/// Asks the backend to shut down cleanly (saving the WhatsApp session), then makes sure it is gone.
/// Blocks for at most a few seconds.
fn stop_backend(app: &AppHandle) {
    let state = app.state::<BackendState>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    let child = state.child.lock().ok().and_then(|mut child| child.take());
    let exited = state
        .exited
        .lock()
        .ok()
        .and_then(|mut exited| exited.take());
    if let Ok(mut url) = state.url.lock() {
        *url = None;
    }
    let Some(mut child) = child else {
        return;
    };
    let _ = child.write(b"{\"type\":\"shutdown\"}\n");
    if let Some(exited) = exited {
        let deadline = Instant::now() + Duration::from_millis(3500);
        while !exited.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(40));
        }
    }
    // Harmless if it already exited; ends it if it ignored the request.
    let _ = child.kill();
}

fn restart_backend_in_background(app: &AppHandle, port: Option<u16>) {
    let app = app.clone();
    std::thread::spawn(move || {
        close_display_window(&app);
        stop_backend(&app);
        show_loader(&app);
        if let Err(error) = start_backend(app.clone(), port) {
            set_backend_error(
                &app,
                BackendError {
                    message: error,
                    ..Default::default()
                },
            );
        }
    });
}

/// Sends the main window back to the bundled start page, which waits for the backend.
fn show_loader(app: &AppHandle) {
    let url = app
        .state::<DesktopState>()
        .main_start_url
        .lock()
        .ok()
        .and_then(|url| url.clone());
    if let (Some(window), Some(url)) = (app.get_webview_window("main"), url) {
        let _ = window.navigate(url);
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

fn screens_json(app: &AppHandle) -> Vec<Value> {
    let monitors = app.available_monitors().unwrap_or_default();
    let primary = app.primary_monitor().ok().flatten();
    monitors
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
        .collect()
}

fn send_screens(app: &AppHandle) {
    let screens = screens_json(app);
    send_to_backend(
        app,
        serde_json::json!({"type": "screens", "screens": screens}),
    );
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

/// Window creation can deadlock on Windows when run on the main thread from a menu or event
/// handler, so the display window is always opened from its own thread.
fn request_open_second_screen(app: &AppHandle, monitor: String) {
    app.state::<DesktopState>()
        .display_wanted
        .store(true, Ordering::SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = open_second_screen(&app, &monitor) {
            println!("could not open second screen: {error}");
        }
    });
}

fn open_second_screen(app: &AppHandle, monitor: &str) -> Result<(), String> {
    let desktop = app.state::<DesktopState>();
    if let Some(window) = app.get_webview_window(DISPLAY_LABEL) {
        if !desktop.display_kiosk.load(Ordering::SeqCst) {
            let _ = window.set_focus();
        }
        return Ok(());
    }
    if desktop.display_opening.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let result = build_display_window(app, monitor);
    desktop.display_opening.store(false, Ordering::SeqCst);
    result
}

fn build_display_window(app: &AppHandle, monitor: &str) -> Result<(), String> {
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

    let desktop = app.state::<DesktopState>();
    let window = match pick_second_monitor(app, monitor) {
        // A second monitor: the display owns it. Fullscreen, above every other window, and it
        // cannot be closed, minimized or moved by the user. Close it from the app or the tray.
        Some(target) => {
            let scale = target.scale_factor();
            let position: LogicalPosition<f64> = target.position().to_logical(scale);
            let size: LogicalSize<f64> = target.size().to_logical(scale);
            // On Mac, native fullscreen already gives the display its own Space that nothing
            // else covers, and a floating window level would stop it going fullscreen.
            let window = builder
                .decorations(false)
                .always_on_top(!cfg!(target_os = "macos"))
                .skip_taskbar(true)
                .closable(false)
                .minimizable(false)
                .resizable(false)
                .focused(false)
                .position(position.x, position.y)
                .inner_size(size.width, size.height)
                .build()
                .map_err(|e| e.to_string())?;
            #[cfg(not(target_os = "macos"))]
            let _ = window.remove_menu();
            desktop.display_kiosk.store(true, Ordering::SeqCst);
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
            desktop.display_kiosk.store(false, Ordering::SeqCst);
            window.show().map_err(|e| e.to_string())?;
            window
        }
    };

    let event_app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            let desktop = event_app.state::<DesktopState>();
            if desktop.display_kiosk.load(Ordering::SeqCst)
                && !desktop.quitting.load(Ordering::SeqCst)
            {
                // Alt+F4 and similar: the display stays up.
                api.prevent_close();
            } else {
                desktop.display_wanted.store(false, Ordering::SeqCst);
            }
        }
        WindowEvent::Destroyed => set_second_screen_open(&event_app, false),
        _ => {}
    });
    set_second_screen_open(app, true);
    Ok(())
}

/// Closes the display window without changing whether the user wants it open.
fn close_display_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(DISPLAY_LABEL) {
        let _ = window.destroy();
    }
}

fn close_second_screen(app: &AppHandle) {
    app.state::<DesktopState>()
        .display_wanted
        .store(false, Ordering::SeqCst);
    close_display_window(app);
}

fn toggle_second_screen(app: &AppHandle) {
    if app.get_webview_window(DISPLAY_LABEL).is_some() {
        close_second_screen(app);
    } else {
        request_open_second_screen(app, stored_monitor(app));
    }
}

fn stored_monitor(app: &AppHandle) -> String {
    app.state::<BackendState>()
        .second_screen_monitor
        .lock()
        .map(|name| name.clone())
        .unwrap_or_default()
}

/// Keeps the second screen where the user wants it: fullscreen and on top of its monitor,
/// reopened after a restart or when its monitor comes back, and closed when its monitor is
/// unplugged so it never covers the main screen.
fn watch_second_screen(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_screens = String::new();
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let desktop = app.state::<DesktopState>();
            if desktop.quitting.load(Ordering::SeqCst) {
                return;
            }
            let backend_ready = app
                .state::<BackendState>()
                .url
                .lock()
                .map(|url| url.is_some())
                .unwrap_or(false);
            if !backend_ready {
                continue;
            }

            let screens = serde_json::to_string(&screens_json(&app)).unwrap_or_default();
            if screens != last_screens {
                last_screens = screens;
                send_screens(&app);
            }

            let has_second = pick_second_monitor(&app, &stored_monitor(&app)).is_some();
            let kiosk = desktop.display_kiosk.load(Ordering::SeqCst);
            match app.get_webview_window(DISPLAY_LABEL) {
                Some(window) if kiosk && !has_second => {
                    let _ = window.destroy();
                }
                Some(window) if !kiosk && has_second => {
                    // A monitor was connected: move the display onto it.
                    let _ = window.destroy();
                }
                Some(window) if kiosk => {
                    if window.is_minimized().unwrap_or(false) {
                        let _ = window.unminimize();
                    }
                    if !window.is_visible().unwrap_or(true) {
                        let _ = window.show();
                    }
                    if !window.is_fullscreen().unwrap_or(true) {
                        let _ = window.set_fullscreen(true);
                    }
                    #[cfg(not(target_os = "macos"))]
                    let _ = window.set_always_on_top(true);
                }
                Some(_) => {}
                None => {
                    if desktop.display_wanted.load(Ordering::SeqCst) && has_second {
                        if let Err(error) = open_second_screen(&app, &stored_monitor(&app)) {
                            println!("could not reopen second screen: {error}");
                        }
                    }
                }
            }
        }
    });
}

fn set_show_item_text(app: &AppHandle, visible: bool) {
    let item = app
        .state::<DesktopState>()
        .show_item
        .lock()
        .ok()
        .and_then(|item| item.clone());
    if let Some(item) = item {
        let _ = item.set_text(if visible {
            "Hide Command Center"
        } else {
            "Show Command Center"
        });
    }
}

fn show_main(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    set_show_item_text(app, true);
}

fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    set_show_item_text(app, false);
}

fn toggle_main(app: &AppHandle) {
    let visible = app
        .get_webview_window("main")
        .map(|window| {
            window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
        })
        .unwrap_or(false);
    if visible {
        hide_main(app);
    } else {
        show_main(app);
    }
}

fn quit_app(app: &AppHandle) {
    app.state::<DesktopState>()
        .quitting
        .store(true, Ordering::SeqCst);
    close_display_window(app);
    stop_backend(app);
    app.exit(0);
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "tray-show", "Hide Command Center", true, None::<&str>)?;
    let second_screen = MenuItem::with_id(
        app,
        "tray-second-screen",
        "Open Second Screen",
        true,
        None::<&str>,
    )?;
    let browser = MenuItem::with_id(app, "tray-browser", "Open in Browser", true, None::<&str>)?;
    let quit = MenuItem::with_id(
        app,
        "tray-quit",
        "Quit Whatapp Command Center",
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(
        app,
        &[
            &show,
            &second_screen,
            &browser,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let desktop = app.state::<DesktopState>();
    *desktop.second_screen_item.lock().expect("tray item lock") = Some(second_screen);
    *desktop.show_item.lock().expect("tray item lock") = Some(show);

    // Always shown: the menu bar icon (Mac) or system tray icon (Windows) is how a hidden app
    // comes back. On Windows a left click brings the window back; on Mac it opens the menu.
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Whatapp Command Center")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } if !cfg!(target_os = "macos") => show_main(tray.app_handle()),
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => show_main(tray.app_handle()),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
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
    if let Ok(mut stored) = app.state::<BackendState>().second_screen_monitor.lock() {
        *stored = monitor.clone();
    }
    send_screens(app);

    let first = !desktop.startup_settings_seen.swap(true, Ordering::SeqCst);
    if first && auto_open && app.get_webview_window(DISPLAY_LABEL).is_none() {
        request_open_second_screen(app, monitor);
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
        if let Ok(mut stored) = app.state::<BackendState>().second_screen_monitor.lock() {
            *stored = monitor.clone();
        }
        request_open_second_screen(app, monitor);
    } else {
        close_second_screen(app);
    }
    send_screens(app);
}

fn main() {
    tauri::Builder::default()
        // Must be first: a second launch (for example from the Start menu while the app is
        // hidden in the tray) brings back this window instead of starting a second backend
        // that would fight over the port.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .manage(BackendState::default())
        .manage(DesktopState::default())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            backend_status,
            open_in_browser,
            restart_backend,
            check_update,
            install_update
        ])
        .setup(|app| {
            let updates =
                MenuItem::with_id(app, "updates", "Check for Updates…", true, None::<&str>)?;
            let hide = MenuItem::with_id(
                app,
                "hide-to-tray",
                if cfg!(target_os = "macos") {
                    "Hide to Menu Bar"
                } else {
                    "Hide to System Tray"
                },
                true,
                Some("CmdOrCtrl+Shift+H"),
            )?;
            let second_screen = MenuItem::with_id(
                app,
                "menu-second-screen",
                "Open or Close Second Screen",
                true,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(
                app,
                "menu-quit",
                "Quit Whatapp Command Center",
                true,
                Some("CmdOrCtrl+Q"),
            )?;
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
                            &hide,
                            &second_screen,
                            &PredefinedMenuItem::separator(app)?,
                            &quit,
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
                "hide-to-tray" => hide_main(app),
                "menu-second-screen" | "tray-second-screen" => toggle_second_screen(app),
                "tray-show" => toggle_main(app),
                "tray-browser" => {
                    let state = app.state::<BackendState>();
                    if let Err(error) = open_in_browser(app.clone(), state) {
                        println!("could not open browser: {error}");
                    }
                }
                "menu-quit" | "tray-quit" => quit_app(app),
                _ => {}
            });
            build_tray(app.handle())?;
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(url) = window.url() {
                    *app.state::<DesktopState>()
                        .main_start_url
                        .lock()
                        .expect("start url lock") = Some(url);
                }
            }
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
            if let Err(error) = start_backend(handle.clone(), None) {
                set_backend_error(
                    &handle,
                    BackendError {
                        message: error,
                        ..Default::default()
                    },
                );
            }
            watch_second_screen(handle);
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
                        api.prevent_close();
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
            // Covers Cmd+Q, the installer closing the app and every other exit path, so the
            // node sidecar never outlives the app and keeps its port.
            RunEvent::Exit => {
                app.state::<DesktopState>()
                    .quitting
                    .store(true, Ordering::SeqCst);
                stop_backend(app);
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main(app),
            _ => {}
        });
}

fn start_backend(app: AppHandle, port: Option<u16>) -> Result<(), String> {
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

    let state = app.state::<BackendState>();
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    *state.url.lock().expect("backend url lock") = None;
    *state.error.lock().expect("backend error lock") = None;

    // The port comes from the saved settings unless the user just picked a new one.
    let mut args = vec![
        backend_entry.to_string_lossy().to_string(),
        "--data-dir".to_string(),
        app_data_dir.to_string_lossy().to_string(),
        "--host".to_string(),
        "0.0.0.0".to_string(),
    ];
    if let Some(port) = port {
        args.extend([
            "--port".to_string(),
            port.to_string(),
            "--save-port".to_string(),
        ]);
    }

    let (mut rx, child) = app
        .shell()
        .sidecar("wacc-node")
        .map_err(|error| format!("Could not create backend sidecar command: {error}"))?
        .args(args)
        .spawn()
        .map_err(|error| format!("Could not start backend sidecar: {error}"))?;

    tie_backend_to_app(child.pid());

    let exited = Arc::new(AtomicBool::new(false));
    *state.child.lock().expect("backend child lock") = Some(child);
    *state.exited.lock().expect("backend exited lock") = Some(exited.clone());

    tauri::async_runtime::spawn(async move {
        let mut stdout_buffer = String::new();
        let current = |app: &AppHandle| {
            app.state::<BackendState>()
                .generation
                .load(Ordering::SeqCst)
                == generation
        };
        while let Some(event) = rx.recv().await {
            if let CommandEvent::Terminated(_) = event {
                exited.store(true, Ordering::SeqCst);
            }
            if !current(&app) {
                continue;
            }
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
                    set_backend_error(
                        &app,
                        BackendError {
                            message: error,
                            ..Default::default()
                        },
                    );
                }
                CommandEvent::Terminated(payload) => {
                    handle_unexpected_exit(&app, payload.code);
                }
                _ => {}
            }
        }
    });

    Ok(())
}

/// The backend stopped without being asked to. Restart it a few times if it had been running;
/// otherwise keep the reason on screen with Retry and port options.
fn handle_unexpected_exit(app: &AppHandle, code: Option<i32>) {
    if app.state::<DesktopState>().quitting.load(Ordering::SeqCst) {
        return;
    }
    let state = app.state::<BackendState>();
    let was_ready = state
        .url
        .lock()
        .map(|mut url| url.take().is_some())
        .unwrap_or(false);
    if let Ok(mut child) = state.child.lock() {
        child.take();
    }
    let has_error = state
        .error
        .lock()
        .map(|error| error.is_some())
        .unwrap_or(false);

    if was_ready && state.crash_restarts.fetch_add(1, Ordering::SeqCst) < MAX_CRASH_RESTARTS {
        println!("backend stopped unexpectedly ({code:?}); restarting");
        restart_backend_in_background(app, None);
        return;
    }
    if !has_error {
        let detail = code
            .map(|code| format!(" (exit code {code})"))
            .unwrap_or_default();
        set_backend_error(
            app,
            BackendError {
                message: format!("The command center stopped unexpectedly{detail}. Click Retry to start it again."),
                ..Default::default()
            },
        );
    }
    if was_ready {
        show_loader(app);
    }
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
                Some("hide-main") => hide_main(app),
                Some("restart-backend") => {
                    let port = value
                        .get("port")
                        .and_then(Value::as_u64)
                        .and_then(|port| u16::try_from(port).ok());
                    restart_backend_in_background(app, port);
                }
                Some("error") => {
                    let as_port = |key: &str| {
                        value
                            .get(key)
                            .and_then(Value::as_u64)
                            .and_then(|port| u16::try_from(port).ok())
                            .filter(|port| *port > 0)
                    };
                    set_backend_error(
                        app,
                        BackendError {
                            message: value
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("Backend error")
                                .to_string(),
                            code: value
                                .get("code")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            port: as_port("port"),
                            suggested_port: as_port("suggestedPort"),
                        },
                    );
                }
                _ => {}
            }
        } else {
            println!("backend stdout: {line}");
        }
    }
}

fn set_backend_error(app: &AppHandle, error: BackendError) {
    let state = app.state::<BackendState>();
    let message = error.message.clone();
    *state.error.lock().expect("backend error lock") = Some(error);
    let _ = app.emit("backend-error", message);
}

#[cfg(windows)]
fn tie_backend_to_app(pid: u32) {
    if let Err(error) = windows_job::kill_with_app(pid) {
        println!("could not tie backend lifetime to the app: {error}");
    }
}

// Elsewhere the backend notices the app is gone when its stdin closes, and exits.
#[cfg(not(windows))]
fn tie_backend_to_app(_pid: u32) {}

/// On Windows, puts the backend in a job object that the OS closes when this app's process ends,
/// however it ends (crash, Task Manager, sign-out). Closing the job ends the backend with it.
#[cfg(windows)]
mod windows_job {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    pub fn kill_with_app(pid: u32) -> Result<(), String> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err("CreateJobObjectW failed".into());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if set == 0 {
                CloseHandle(job);
                return Err("SetInformationJobObject failed".into());
            }
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                CloseHandle(job);
                return Err("OpenProcess failed".into());
            }
            let assigned = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if assigned == 0 {
                CloseHandle(job);
                return Err("AssignProcessToJobObject failed".into());
            }
            // The job handle is deliberately kept open for the life of the app. Windows closes it
            // when this process exits, which ends the backend.
            Ok(())
        }
    }
}

//! Compact standalone startup splash window controller and seamless handoff
//! into the main RiffWave window.
//!
//! Zero `unsafe` Rust (`workspace.lints.rust.unsafe_code = "forbid"`).

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use tauri::{App, AppHandle, Emitter, EventTarget, Manager, WebviewUrl, WebviewWindowBuilder};

pub const SPLASH_WINDOW_LABEL: &str = "splash";
pub const SPLASH_WIDTH: f64 = 780.0;
pub const SPLASH_HEIGHT: f64 = 460.0;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplashHandoffPayload {
    pub start_center_x: f64,
    pub start_center_y: f64,
    pub start_size: f64,
    pub icon_id: String,
    pub skip_handoff: bool,
}

fn splash_pref_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("startup-splash.txt"))
}

pub fn load_persisted_splash_enabled(app: &AppHandle) -> bool {
    let Some(path) = splash_pref_path(app) else {
        return true;
    };
    fs::read_to_string(path)
        .ok()
        .map(|s| !matches!(s.trim().to_ascii_lowercase().as_str(), "false" | "0" | "off"))
        .unwrap_or(true)
}

pub fn save_persisted_splash_enabled(app: &AppHandle, enabled: bool) {
    if let Some(path) = splash_pref_path(app) {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(path, if enabled { "true" } else { "false" });
    }
}

pub fn close_splash_and_show_main(app: &AppHandle) {
    if let Some(splash) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = splash.close();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

pub fn init_startup_splash(app: &App) {
    let handle = app.handle();
    if !load_persisted_splash_enabled(handle) {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.show();
            let _ = main.set_focus();
        }
        return;
    }

    let built = WebviewWindowBuilder::new(
        app,
        SPLASH_WINDOW_LABEL,
        WebviewUrl::App("index.html?splash=1".into()),
    )
    .title("RiffWave")
    .inner_size(SPLASH_WIDTH, SPLASH_HEIGHT)
    .decorations(false)
    .resizable(false)
    .center()
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .build();

    match built {
        Ok(win) => {
            crate::commands::app_icon::apply_icon_to_window(handle, &win);
            // Safety watchdog: never leave the user stuck with a hidden main window.
            let watchdog_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(7)).await;
                let main_visible = watchdog_handle
                    .get_webview_window("main")
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false);
                if !main_visible {
                    close_splash_and_show_main(&watchdog_handle);
                }
            });
        }
        Err(err) => {
            eprintln!("[riffwave] failed to create splash window: {err}");
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
            }
        }
    }
}

#[tauri::command]
pub fn app_set_startup_splash(app: AppHandle, enabled: bool) {
    save_persisted_splash_enabled(&app, enabled);
}

#[tauri::command]
pub fn app_splash_ready(app: AppHandle) {
    if let Some(splash) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = splash.center();
        let _ = splash.show();
        let _ = splash.set_focus();
    }
}

#[tauri::command]
pub fn app_finish_splash(
    app: AppHandle,
    local_center_x: f64,
    local_center_y: f64,
    size: f64,
    skip_handoff: bool,
) {
    let icon_id = crate::commands::app_icon::load_persisted_icon_id(&app);
    let main_opt = app.get_webview_window("main");
    let splash_opt = app.get_webview_window(SPLASH_WINDOW_LABEL);

    let (start_center_x, start_center_y, start_size) = match (&main_opt, &splash_opt) {
        (Some(main), Some(splash)) => {
            let main_scale = main.scale_factor().unwrap_or(1.0);
            let splash_scale = splash.scale_factor().unwrap_or(main_scale);
            match (main.inner_position(), splash.inner_position()) {
                (Ok(mp), Ok(sp)) => {
                    let screen_x = sp.x as f64 + local_center_x * splash_scale;
                    let screen_y = sp.y as f64 + local_center_y * splash_scale;
                    let main_x = (screen_x - mp.x as f64) / main_scale;
                    let main_y = (screen_y - mp.y as f64) / main_scale;
                    let main_size = (size * splash_scale) / main_scale;
                    (main_x, main_y, main_size)
                }
                _ => (720.0, 450.0, size),
            }
        }
        _ => (720.0, 450.0, size),
    };

    if let Some(main) = main_opt {
        let _ = app.emit_to(
            EventTarget::webview_window(main.label()),
            "riffwave:splash-handoff",
            &SplashHandoffPayload {
                start_center_x,
                start_center_y,
                start_size,
                icon_id,
                skip_handoff,
            },
        );
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }

    if let Some(splash) = splash_opt {
        tauri::async_runtime::spawn(async move {
            // Brief overlap lets WebView2 paint the main window's flying icon before closing splash.
            tokio::time::sleep(Duration::from_millis(65)).await;
            let _ = splash.close();
        });
    }
}

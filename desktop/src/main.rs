//! UAS shares one authenticated service with the terminal.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod notch;
use notch::{Camera, Rect, Settings};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// What the windows share.
#[derive(Default)]
struct Desk {
    /// The address of the service, and its key in base64.
    service: Option<(Url, String)>,
    settings: Settings,
    /// The height that the open notch panel wants.
    panel: Option<f64>,
    /// Where the user put the notch (`notch::place`); `None`: on top.
    at: Option<(f64, f64)>,
    /// The bar follows the mouse until the page says "drop".
    dragging: bool,
    /// The main window was away at the last look (`follow`).
    away: bool,
    /// Quit has stopped the service already.
    stopped: bool,
    /// Quit works or asks now. A second Cmd+Q must not ask again.
    quitting: bool,
}

fn desk(app: &AppHandle) -> MutexGuard<'_, Desk> {
    // A panic elsewhere must not lock the windows for ever.
    app.state::<Mutex<Desk>>()
        .inner()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// The program that runs UAS, and what comes before its arguments: `UAS_BIN`, else the UAS inside this
/// app (`bundle.sh` puts it there), else the `uas` of the terminal.
fn program(chosen: Option<String>, exe: Option<&Path>) -> (String, Option<String>) {
    if let Some(bin) = chosen {
        return (bin, None);
    }
    exe.and_then(inside)
        .filter(|(node, _)| node.exists())
        .and_then(|(node, main)| Some((node.to_str()?.to_owned(), Some(main.to_str()?.to_owned()))))
        .unwrap_or(("uas".into(), None))
}

/// Node.js and UAS inside this app, if it is one from the installer.
fn inside(exe: &Path) -> Option<(PathBuf, PathBuf)> {
    let dir = exe.parent()?;
    let (uas, node) = if cfg!(windows) {
        (dir.join("uas"), ["node", "node.exe"].iter().collect())
    } else {
        (
            dir.parent()?.join("Resources/uas"),
            PathBuf::from("node/bin/node"),
        )
    };
    let main: PathBuf = ["dist", "src", "control", "cli", "main.js"]
        .iter()
        .collect();
    Some((uas.join(node), uas.join(main)))
}

fn cli(args: &[&str]) -> std::io::Result<Output> {
    let exe = std::env::current_exe().ok();
    let (bin, main) = program(std::env::var("UAS_BIN").ok(), exe.as_deref());
    #[cfg(not(windows))]
    let mut cmd = {
        let mut cmd = Command::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()));
        // The Node.js of this app is the last choice, for `npx` and scripts: what the user has goes first.
        let run = match main {
            Some(_) => r#"PATH="$PATH:${0%/*}" exec "$0" "$@""#,
            None => r#"exec "$0" "$@""#,
        };
        cmd.args(["-lic", run, &bin]);
        cmd
    };
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut cmd = match main {
            Some(_) => Command::new(&bin),
            None => {
                let mut cmd = Command::new("cmd");
                cmd.args(["/C", &bin]);
                cmd
            }
        };
        // The Node.js and Git of this app are the last choice: what the user has goes first.
        if let Some(uas) = Path::new(&bin).parent().and_then(Path::parent) {
            let mut path = std::env::var_os("PATH").unwrap_or_default();
            for dir in [uas.join("node"), uas.join("git").join("cmd")] {
                path.push(";");
                path.push(dir);
            }
            cmd.env("PATH", path);
        }
        // Windows starts an app in its own folder: a new chat must not work there.
        if let Some(home) = std::env::var_os("USERPROFILE") {
            cmd.current_dir(home);
        }
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no black window
        cmd
    };
    let mut child = cmd
        .args(main)
        .args(args)
        .env("UAS_DESKTOP_PIPE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(b"uas-desktop\n")?;
    }
    child.wait_with_output()
}

fn handoff(line: &str) -> Option<(Url, String)> {
    let (port, key) = line.strip_prefix("desktop ")?.split_once(' ')?;
    let port = port.parse::<u16>().ok()?;
    if port == 0
        || key.is_empty()
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
    {
        return None;
    }
    Some((
        Url::parse(&format!("http://127.0.0.1:{port}/")).ok()?,
        key.into(),
    ))
}

/// Start the service, or find the one that runs. It keeps its address, but another program can have that now.
fn start() -> Option<(Url, String)> {
    let result = cli(&["serve", "--background", "--desktop"]).ok()?;
    if !result.status.success() {
        return None;
    }
    String::from_utf8_lossy(&result.stdout)
        .lines()
        .find_map(handoff)
}

/// "Reconnect" in a page: the service can be gone. When it comes back at another address, the windows go there.
fn reconnect(app: &AppHandle) {
    let Some((url, key)) = start() else { return };
    let moved = desk(app)
        .service
        .replace((url.clone(), key))
        .is_none_or(|(old, _)| old.origin() != url.origin());
    if !moved {
        return;
    }
    if let Some(notch) = app.get_webview_window("notch") {
        let _ = notch.navigate(url.join("notch").expect("fixed path"));
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.navigate(url);
    }
}

/// Ask on the screen, and wait for the answer. The web view of a Mac has no `confirm` or `alert`: it
/// says no at once and shows nothing.
#[cfg(target_os = "macos")]
fn ask(window: &WebviewWindow, text: &str, detail: &str, buttons: &'static [&'static str]) -> bool {
    use objc2_foundation::NSString;
    let (tx, rx) = std::sync::mpsc::channel();
    let (text, detail) = (text.to_owned(), detail.to_owned());
    let shown = window.run_on_main_thread(move || {
        let main = objc2_foundation::MainThreadMarker::new().expect("the main thread");
        let alert = objc2_app_kit::NSAlert::new(main);
        alert.setMessageText(&NSString::from_str(&text));
        alert.setInformativeText(&NSString::from_str(&detail));
        for button in buttons {
            alert.addButtonWithTitle(&NSString::from_str(button));
        }
        let _ = tx.send(alert.runModal() == objc2_app_kit::NSAlertFirstButtonReturn);
    });
    shown.is_ok() && rx.recv().unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
fn ask(window: &WebviewWindow, text: &str, detail: &str, buttons: &'static [&'static str]) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    let what = if buttons.len() > 1 {
        "confirm"
    } else {
        "alert"
    };
    let shown =
        window.eval_with_callback(format!("window.{what}('{text} {detail}')"), move |value| {
            let _ = tx.send(value == "true");
        });
    shown.is_ok() && rx.recv().unwrap_or(false)
}

fn quit(app: AppHandle) {
    if std::mem::replace(&mut desk(&app).quitting, true) {
        return;
    }
    std::thread::spawn(move || {
        stop_and_exit(&app);
        desk(&app).quitting = false;
    });
}

fn stop_and_exit(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        app.exit(0);
        return;
    };
    let done = match cli(&["stop"]) {
        Ok(result) if result.status.code() == Some(3) => {
            show_main(app, None); // The question must be on the screen.
            let n = String::from_utf8_lossy(&result.stderr)
                .lines()
                .rev()
                .find_map(|s| s.split_whitespace().next()?.parse::<usize>().ok())
                .unwrap_or(1);
            if !ask(
                &window,
                "Stop and quit?",
                &format!("Tasks that still run: {n}. Cancel to keep UAS running."),
                &["Stop and quit", "Cancel"],
            ) {
                return;
            }
            cli(&["stop", "--force"])
        }
        other => other,
    };
    if done.is_ok_and(|out| out.status.success()) {
        desk(app).stopped = true;
        app.exit(0);
    } else {
        ask(&window, "UAS could not stop.", "Try again.", &["OK"]);
    }
}

fn hide_notch(app: &AppHandle) {
    let notch = app.get_webview_window("notch");
    if let Some(w) = notch.filter(|w| w.is_visible().unwrap_or(false)) {
        let _ = w.hide();
        let _ = w.eval("dispatchEvent(new Event('uas-close'))");
        desk(app).panel = None;
    }
}

fn show_main(app: &AppHandle, chat: Option<&str>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // The notch goes now. `follow` would see it only at its next look, up to half a second later.
    desk(app).away = false;
    hide_notch(app);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    if let Some(id) = chat {
        let _ = window.eval(format!("location.hash='chat={id}'"));
    }
}

/// Web pages open in the browser of the user, never in a UAS window.
fn open_in_browser(url: &Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    #[cfg(target_os = "macos")]
    let (program, args): (&str, Vec<&str>) = ("open", vec![]);
    #[cfg(windows)]
    let (program, args) = ("rundll32", vec!["url.dll,FileProtocolHandler"]);
    #[cfg(not(any(target_os = "macos", windows)))]
    let (program, args): (&str, Vec<&str>) = ("xdg-open", vec![]);
    let _ = Command::new(program).args(args).arg(url.as_str()).spawn();
}

fn chat_id(id: &str) -> bool {
    (1..=80).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

/// A page asks for something with a visit to `/__desktop/<what>`. The visit never happens. So the
/// pages need no Tauri rights, and only these few requests exist.
fn request(app: &AppHandle, from: &str, url: &Url) {
    let get = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    match (from, url.path().trim_start_matches("/__desktop/")) {
        ("main", "settings") => {
            let next = notch::settings(url.query_pairs());
            if desk(app).settings == next {
                return;
            }
            let keys = app.global_shortcut();
            let _ = keys.unregister_all();
            // Another app may own these keys: then the notch works without them.
            if next.enabled
                && !next.hotkey.is_empty()
                && keys.register(next.hotkey.as_str()).is_err()
            {
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.eval("dispatchEvent(new Event('uas-keys-taken'))");
                }
            }
            desk(app).settings = next;
        }
        ("main", "quit") => quit(app.clone()),
        ("main", "reconnect") => reconnect(app),
        ("notch", "open") => {
            desk(app).panel = Some(get("height").and_then(|h| h.parse().ok()).unwrap_or(0.))
        }
        ("notch", "close") => desk(app).panel = None,
        ("main" | "notch", "place") => desk(app).at = notch::at(get("at").as_deref()),
        ("notch", "drag") => drag(app),
        ("notch", "drop") => desk(app).dragging = false,
        ("notch", "app") => {
            desk(app).panel = None;
            show_main(app, get("chat").as_deref().filter(|id| chat_id(id)));
        }
        _ => {}
    }
}

/// `false` stops the visit.
fn navigation(app: &AppHandle, from: &str, url: &Url) -> bool {
    let ours = desk(app)
        .service
        .as_ref()
        .is_some_and(|(service, _)| service.origin() == url.origin());
    if ours && url.path().starts_with("/__desktop/") {
        // Not here: this runs inside the web view.
        let (app, from, url) = (app.clone(), from.to_owned(), url.clone());
        std::thread::spawn(move || {
            request(&app, &from, &url);
            follow(&app);
        });
        return false;
    }
    let inside = ours
        || matches!(url.scheme(), "tauri" | "about" | "blob" | "data")
        || url.host_str() == Some("tauri.localhost");
    if !inside {
        open_in_browser(url);
    }
    inside
}

/// The quick-ask keys: open the notch, or the app when it is on the screen.
fn quick_ask(app: &AppHandle) {
    match app
        .get_webview_window("notch")
        .filter(|w| w.is_visible().unwrap_or(false))
    {
        Some(notch) => {
            let _ = notch.set_focus();
            let _ = notch.eval("dispatchEvent(new Event('uas-ask'))");
        }
        None => show_main(app, None),
    }
}

fn hidden(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .is_some_and(|w| !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false))
}

/// The script that gives a page of the service its key (base64, checked by `handoff`), once per tab.
/// `then` runs after it, inside the same check.
fn sign_in(service: &Url, key: &str, then: &str) -> String {
    format!(
        "if(location.origin==='{}'&&sessionStorage.getItem('uas.desktop')!=='1'){{sessionStorage.setItem('uas.desktop','1');sessionStorage.setItem('uas.apiKey',atob('{key}'));{then}}}",
        service.origin().ascii_serialization()
    )
}

fn build_notch(app: &AppHandle, service: &Url, key: &str) -> tauri::Result<WebviewWindow> {
    let url = service.join("notch").expect("fixed path");
    let window = WebviewWindowBuilder::new(app, "notch", WebviewUrl::External(url))
        // Before the page's own scripts: the key after the first load came too late for this window.
        .initialization_script(sign_in(service, key, ""))
        .title("UAS")
        .inner_size(280., 36.)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        .accept_first_mouse(true)
        .visible(false)
        .on_new_window(|url, _| {
            open_in_browser(&url);
            NewWindowResponse::Deny
        })
        .build()?;
    #[cfg(target_os = "macos")]
    on_mac(&window, |w| {
        w.setLevel(25); // Above the menu bar, which is 24.
        w.setCanHide(false); // Cmd+H hides UAS, not the notch.
    });
    Ok(window)
}

/// Run on the main thread with the Mac window, and wait for the answer.
#[cfg(target_os = "macos")]
fn on_mac<T: Send + 'static>(
    window: &WebviewWindow,
    work: impl FnOnce(&objc2_app_kit::NSWindow) -> T + Send + 'static,
) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            if let Ok(ns) = w.ns_window() {
                // SAFETY: Tauri gives the NSWindow of `w`. `w` is alive here, and this is the main thread.
                let _ = tx.send(work(unsafe { &*ns.cast::<objc2_app_kit::NSWindow>() }));
            }
        })
        .ok()?;
    rx.recv_timeout(Duration::from_secs(2)).ok()
}

/// The camera area of the screen where the notch window is.
#[cfg(target_os = "macos")]
fn camera_of(window: &WebviewWindow) -> Option<Camera> {
    on_mac(window, |w| {
        let s = w.screen()?;
        notch::camera(
            s.frame().size.width,
            s.safeAreaInsets().top,
            s.auxiliaryTopLeftArea().size.width,
            s.auxiliaryTopRightArea().size.width,
        )
    })
    .flatten()
}
#[cfg(not(target_os = "macos"))]
fn camera_of(_: &WebviewWindow) -> Option<Camera> {
    None
}

fn move_to(window: &WebviewWindow, monitor: &tauri::Monitor, at: Rect) {
    let _ = window.set_size(tauri::LogicalSize::new(at.w, at.h));
    // A Mac counts all screens in points. Windows and Linux count in pixels.
    #[cfg(target_os = "macos")]
    let _ = (
        monitor,
        window.set_position(tauri::LogicalPosition::new(at.x, at.y)),
    );
    #[cfg(not(target_os = "macos"))]
    {
        let scale = monitor.scale_factor();
        let _ = window.set_position(tauri::PhysicalPosition::new(at.x * scale, at.y * scale));
    }
}

fn screen_of(monitor: &tauri::Monitor) -> Rect {
    let scale = monitor.scale_factor();
    Rect {
        x: f64::from(monitor.position().x) / scale,
        y: f64::from(monitor.position().y) / scale,
        w: f64::from(monitor.size().width) / scale,
        h: f64::from(monitor.size().height) / scale,
    }
}

/// Where the notch window is. `follow` moves it only when this changes.
static PLACED: Mutex<Option<Rect>> = Mutex::new(None);

/// Move the bar with the mouse, then keep the spot. The page says when the button goes up; a Mac
/// also tells us, in case the page misses it.
fn drag(app: &AppHandle) {
    let Some(window) = app.get_webview_window("notch") else {
        return;
    };
    let (Ok(start), Ok(from)) = (app.cursor_position(), window.outer_position()) else {
        return;
    };
    desk(app).dragging = true;
    // ponytail: 30 s at 60 Hz at most, in case nobody says "drop".
    for _ in 0..1800 {
        #[cfg(target_os = "macos")]
        if objc2_app_kit::NSEvent::pressedMouseButtons() & 1 == 0 {
            break;
        }
        if !desk(app).dragging {
            break;
        }
        if let Ok(now) = app.cursor_position() {
            let _ = window.set_position(tauri::PhysicalPosition::new(
                from.x + (now.x - start.x).round() as i32,
                from.y + (now.y - start.y).round() as i32,
            ));
        }
        std::thread::sleep(Duration::from_millis(16));
    }
    desk(app).dragging = false;
    let (Ok(Some(monitor)), Ok(spot), Ok(size)) = (
        window.current_monitor(),
        window.outer_position(),
        window.outer_size(),
    ) else {
        return;
    };
    let scale = monitor.scale_factor();
    let dropped = Rect {
        x: f64::from(spot.x) / scale,
        y: f64::from(spot.y) / scale,
        w: f64::from(size.width) / scale,
        h: f64::from(size.height) / scale,
    };
    // Dropped over the edge of the screen, it must come back, even to the spot it had before.
    *PLACED.lock().unwrap_or_else(|e| e.into_inner()) = Some(dropped);
    let at = notch::share(screen_of(&monitor), dropped.x, dropped.y, dropped.w);
    desk(app).at = Some(at);
    // The page keeps it in the settings.
    let _ = window.eval(format!(
        "dispatchEvent(new CustomEvent('uas-moved',{{detail:[{},{}]}}))",
        at.0, at.1
    ));
}

/// Show, hide and place the notch. It runs twice a second, so it also sees Cmd+H, a minimized
/// window and new screens, for which there is no event on every system.
fn follow(app: &AppHandle) {
    let mut placed = PLACED.lock().unwrap_or_else(|e| e.into_inner());
    let (service, settings, panel, at) = {
        let d = desk(app);
        if d.dragging {
            return;
        }
        (d.service.clone(), d.settings.clone(), d.panel, d.at)
    };
    let window = app.get_webview_window("notch");
    let Some((service, key)) = service.filter(|_| settings.enabled) else {
        if let Some(w) = window {
            let _ = w.destroy();
            *placed = None;
        }
        return;
    };
    // Not while the desk is locked: this waits for the main thread, which may want the desk.
    let away = hidden(app);
    desk(app).away = away;
    // Made while the main window is still there: a page that loads on the first click grows in steps.
    let Some(window) = window.or_else(|| build_notch(app, &service, &key).ok()) else {
        return;
    };
    if !away {
        hide_notch(app);
        return;
    }
    let mouse = || {
        app.cursor_position()
            .ok()
            .and_then(|p| app.monitor_from_point(p.x, p.y).ok()?)
    };
    // An open panel stays where it is.
    let monitor = if settings.follow_mouse && panel.is_none() {
        mouse()
    } else {
        None
    };
    let monitor = monitor
        .or_else(|| {
            window
                .current_monitor()
                .ok()
                .flatten()
                .filter(|_| settings.follow_mouse && placed.is_some())
        })
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let screen = screen_of(&monitor);
    // The camera can be read only from the screen where the window is: go there first.
    if placed.is_none_or(|p| {
        p.y < screen.y || p.x < screen.x || p.x >= screen.x + screen.w || p.y >= screen.y + screen.h
    }) {
        move_to(&window, &monitor, notch::place(screen, None, None, at));
    }
    // Away from the top, the bar has no camera to go around.
    let camera = camera_of(&window).filter(|_| at.is_none());
    let next = notch::place(screen, camera, panel, at);
    if *placed != Some(next) {
        move_to(&window, &monitor, next);
        let (w, h) = camera.map_or((0., 36.), |c| (c.w, c.h));
        let _ = window.eval(format!(
            "document.documentElement.style.cssText='--camera:{w}px;--bar:{h}px'"
        ));
        *placed = Some(next);
    }
    if !window.is_visible().unwrap_or(false) {
        #[cfg(target_os = "macos")]
        {
            let app = app.clone();
            on_mac(&window, move |w| {
                // Look again: the main window may be back since the start of `follow`.
                if hidden(&app) {
                    w.orderFrontRegardless(); // It must not take the keyboard.
                }
            });
        }
        #[cfg(not(target_os = "macos"))]
        let _ = window.show();
    }
}

/// People type code and commands here. macOS would make `"a" --b ...` into `“a” —b …`. This is only the
/// default: the menu Edit > Substitutions of the text box still works.
#[cfg(target_os = "macos")]
fn plain_typing() {
    use objc2_foundation::{NSDictionary, NSNumber, NSString, NSUserDefaults};
    let keys = ["Quote", "Dash"]
        .map(|k| NSString::from_str(&format!("NSAutomatic{k}SubstitutionEnabled")));
    let text = NSString::from_str("NSAutomaticTextReplacementEnabled");
    let off = NSNumber::new_bool(false);
    let values = NSDictionary::from_slices(
        &[&*keys[0], &*keys[1], &*text],
        &[&****off, &****off, &****off],
    );
    // SAFETY: the values are numbers, which a property list may hold.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&values) };
}

/// The Quit of the standard menu ends the app at once: UAS would run on, and nobody would ask about open chats.
#[cfg(target_os = "macos")]
fn own_quit(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    let menu = Menu::default(app)?;
    if let Some(first) = menu.items()?.first().and_then(|m| m.as_submenu()) {
        if let Some(last) = first.items()?.len().checked_sub(1) {
            first.remove_at(last)?;
        }
        first.append(&MenuItem::with_id(
            app,
            "quit",
            "Quit UAS",
            true,
            Some("Cmd+Q"),
        )?)?;
    }
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        if event.id() == "quit" {
            quit(app.clone());
        }
    });
    Ok(())
}

fn main() {
    let builder = tauri::Builder::default();
    // First of all plugins. A second click on the icon shows the UAS that runs: two would share one service, and
    // closing one would stop the other.
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        let app = app.clone();
        std::thread::spawn(move || show_main(&app, None));
    }));
    let app = builder
        .manage(Mutex::new(Desk::default()))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        quick_ask(app);
                    }
                })
                .build(),
        )
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("uas-pages")
                .on_navigation(|view, url| navigation(view.app_handle(), view.label(), url))
                .build(),
        )
        .on_page_load(|view, payload| {
            if !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            let service = desk(view.app_handle()).service.clone();
            if let Some((url, key)) =
                service.filter(|(url, _)| url.origin() == payload.url().origin())
            {
                let _ = view.eval(sign_in(&url, &key, "location.reload()"));
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                plain_typing();
                own_quit(app.handle())?;
            }
            let config = app.config().app.windows[0].clone();
            let window = WebviewWindowBuilder::from_config(app.handle(), &config)?
                .on_new_window(|url, _| {
                    open_in_browser(&url);
                    NewWindowResponse::Deny
                })
                .build()?;
            // No zoom when the window opens or closes: it is a wait of a quarter second.
            #[cfg(target_os = "macos")]
            if let Ok(ns) = window.ns_window() {
                // SAFETY: Tauri gives the NSWindow of `window`, and `setup` runs on the main thread.
                unsafe { &*ns.cast::<objc2_app_kit::NSWindow>() }
                    .setAnimationBehavior(objc2_app_kit::NSWindowAnimationBehavior::None);
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Some((url, key)) = start() {
                    desk(&handle).service = Some((url.clone(), key));
                    if window.navigate(url).is_ok() {
                        loop {
                            follow(&handle);
                            std::thread::sleep(Duration::from_millis(500));
                        }
                    }
                }
                let _ =
                    window.eval("document.body.textContent='UAS could not start. Reopen the app.'");
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("UAS could not open");
    app.run(|app, event| match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            api.prevent_close();
            if label != "main" {
                return;
            }
            // With the notch on, a closed window is only hidden. Quit is Cmd+Q, or the button in Settings.
            if desk(app).settings.enabled {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
                // The notch comes now, not at the next look. Not on this thread: `follow` waits for it.
                let app = app.clone();
                std::thread::spawn(move || follow(&app));
            } else {
                quit(app.clone());
            }
        }
        // A click on the notch wakes a hidden UAS, and macOS brings back all its windows. The user
        // clicked the notch, not the app: the main window goes away again.
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Focused(true),
            ..
        } if cfg!(target_os = "macos") && label == "notch" && desk(app).away => {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.hide();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app, None),
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            quit(app.clone());
        }
        // Quit in the Dock, or the Mac logs out: nobody can ask here. UAS stops, but not when a chat still works.
        RunEvent::Exit if !desk(app).stopped => {
            let _ = cli(&["stop"]);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{chat_id, handoff, inside, program, sign_in};
    use std::path::Path;
    #[test]
    fn the_app_runs_the_uas_inside_it() {
        let app = std::env::temp_dir().join(format!("uas app ü {}", std::process::id()));
        let exe = app.join("Contents/MacOS/uas-desktop");
        let (node, _) = inside(&exe).unwrap();
        let plain = ("uas".to_owned(), None);
        assert_eq!(program(None, Some(&exe)), plain); // `cargo run`: nothing inside
        std::fs::create_dir_all(node.parent().unwrap()).unwrap();
        std::fs::write(&node, "").unwrap();
        let (bin, main) = program(None, Some(&exe));
        assert_eq!(Path::new(&bin), node);
        assert!(Path::new(&main.unwrap()).ends_with("uas/dist/src/control/cli/main.js"));
        assert_eq!(
            program(Some("/x/uas".into()), Some(&exe)),
            ("/x/uas".into(), None)
        );
        assert_eq!(program(None, None), plain);
        std::fs::remove_dir_all(app).unwrap();
    }
    #[test]
    fn the_key_goes_only_to_the_service_page_and_once() {
        let (url, key) = handoff("desktop 51234 YWJj").unwrap();
        assert_eq!(
            sign_in(&url, &key, "location.reload()"),
            "if(location.origin==='http://127.0.0.1:51234'&&sessionStorage.getItem('uas.desktop')!=='1'){sessionStorage.setItem('uas.desktop','1');sessionStorage.setItem('uas.apiKey',atob('YWJj'));location.reload()}"
        );
    }
    #[test]
    fn only_numeric_loopback_port_and_base64() {
        let (url, _) = handoff("desktop 51234 YWJj").unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:51234/");
        assert!(handoff("desktop 123@evil.test YWJj").is_none());
        assert!(handoff("desktop 123 a'b").is_none());
    }
    #[test]
    fn a_chat_id_cannot_carry_script() {
        assert!(chat_id("chat_01-aB"));
        for bad in ["", "a'b", "a;alert(1)", &"x".repeat(81)] {
            assert!(!chat_id(bad));
        }
    }
}

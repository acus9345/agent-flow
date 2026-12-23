// Agent Flow: the agent-flow node editor in a window of its own (WebView2), in
// place of a browser window held over Claude's.
//
// The editor's server is started by whichever Claude session with the agent-flow
// mod came first; it writes its address to `server/live.json` in the plugin
// folder. This app watches that file and shows the editor at that address, and a
// short waiting page while no session runs it.
//
//   agent-flow.exe [--url <editor address>]
#![windows_subsystem = "windows"]

use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowBuilderExtWindows;
use tao::window::{Icon, ResizeDirection, WindowBuilder};
use wry::{PermissionKind, PermissionResponse, WebContext, WebViewBuilder};

const CLASS: &str = "AgentFlowApp";
const TITLE: &str = "Agent Flow";
/// The window's colors in the editor's two themes: what shows before a page draws, and the
/// hairline border (0x00BBGGRR).
struct Skin {
    bg: (u8, u8, u8, u8),
    border: u32,
}
const DARK: Skin = Skin { bg: (0x19, 0x19, 0x19, 255), border: 0x002d_2d2d };
const LIGHT: Skin = Skin { bg: (0xfa, 0xf9, 0xf5, 255), border: 0x00d5_d9da };

fn skin(light: bool) -> Skin {
    if light { LIGHT } else { DARK }
}

enum UserEvent {
    /// A message from the page: window controls and the drag.
    Ipc(String),
    /// The editor's address changed (a session started its server, or another took over).
    Load(String),
    /// The window went out of sight (true) or came back into it.
    Covered(bool),
}

fn main() {
    if focus_running() {
        return;
    }
    let args: Vec<String> = std::env::args().collect();
    let given = args.iter().position(|a| a == "--url").and_then(|i| args.get(i + 1)).cloned();
    let data = data_dir();
    let _ = fs::create_dir_all(&data);
    let saved = load_window(&data);
    // The theme the editor last showed, so the window opens in it.
    let mut light = fs::read_to_string(data.join("theme")).is_ok_and(|t| t.trim() == "light");

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let mut builder = WindowBuilder::new()
        .with_title(TITLE)
        .with_window_classname(CLASS)
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_resizable(true)
        .with_min_inner_size(LogicalSize::new(360.0, 420.0))
        .with_inner_size(LogicalSize::new(560.0, 860.0))
        .with_window_icon(Some(icon()))
        .with_taskbar_icon(Some(icon()));
    if let Some((x, y, w, h)) = saved {
        builder = builder.with_position(PhysicalPosition::new(x, y)).with_inner_size(PhysicalSize::new(w, h));
    }
    let window = builder.build(&event_loop).expect("window");
    #[cfg(windows)]
    win11_frame(&window, skin(light).border);
    keep_on_screen(&window);

    let mut context = WebContext::new(Some(data.join("webview")));
    let proxy = event_loop.create_proxy();
    let start = given.clone().or_else(live_url);
    let mut current = start.clone().unwrap_or_default();
    let ipc_proxy = proxy.clone();
    // The microphone, for dictation in the editor's composer: allowed without WebView2's
    // own prompt, only while the page shown is the local editor this app loaded.
    let editor = Arc::new(Mutex::new(current.clone()));
    let page = Arc::new(Mutex::new(String::new()));
    let (page_seen, page_now, editor_now, editor_loaded) = (page.clone(), page, editor.clone(), editor);
    let mut web = WebViewBuilder::new_with_web_context(&mut context)
        .with_background_color(skin(light).bg)
        .with_initialization_script(INIT_SCRIPT)
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(UserEvent::Ipc(req.body().clone()));
        })
        .with_on_page_load_handler(move |_, url| {
            if let Ok(mut seen) = page_seen.lock() {
                *seen = url;
            }
        })
        .with_permission_handler(move |kind| {
            let page = page_now.lock().map(|p| p.clone()).unwrap_or_default();
            let editor = editor_now.lock().map(|e| e.clone()).unwrap_or_default();
            if kind == PermissionKind::Microphone && same_local_editor(&page, &editor) {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Default
            }
        });
    web = match &start {
        Some(url) if reachable(url) => web.with_url(url),
        _ => web.with_html(WAITING.replacen("<html>", if light { "<html style=\"color-scheme:light\">" } else { "<html style=\"color-scheme:dark\">" }, 1)),
    };
    let webview = web.build(&window).expect("webview");

    // Follows the address the server writes, unless one was given on the command line.
    if given.is_none() {
        let watch = proxy.clone();
        let mut last = current.clone();
        let mut shown = start.as_deref().map(reachable).unwrap_or(false);
        thread::spawn(move || loop {
            thread::sleep(Duration::from_millis(1500));
            let Some(url) = live_url() else { continue };
            let up = reachable(&url);
            if up && (url != last || !shown) {
                last = url.clone();
                shown = true;
                if watch.send_event(UserEvent::Load(url)).is_err() {
                    return;
                }
            } else if !up {
                shown = false;
            }
        });
    }

    // Tells the page when nobody can see it, so its animations stop drawing.
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        let (hwnd, watch) = (window.hwnd(), proxy.clone());
        thread::spawn(move || {
            let mut last = false;
            loop {
                thread::sleep(Duration::from_millis(700));
                let now = is_covered(hwnd as isize);
                if now != last {
                    last = now;
                    if watch.send_event(UserEvent::Covered(now)).is_err() {
                        return;
                    }
                }
            }
        });
    }
    let mut covered = false;

    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(UserEvent::Covered(now)) => {
                covered = now;
                tell_covered(&webview, covered);
            }
            // Brought to the front: move again at once, not at the next look.
            Event::WindowEvent { event: WindowEvent::Focused(true), .. } if covered => {
                covered = false;
                tell_covered(&webview, covered);
            }
            Event::UserEvent(UserEvent::Load(url)) => {
                if url != current || !reachable(&current) {
                    current = url.clone();
                }
                if let Ok(mut editor) = editor_loaded.lock() {
                    *editor = url.clone();
                }
                let _ = webview.load_url(&url);
            }
            Event::UserEvent(UserEvent::Ipc(message)) => match message.as_str() {
                "drag" => {
                    let _ = window.drag_window();
                }
                "min" => window.set_minimized(true),
                "max" => window.set_maximized(!window.is_maximized()),
                "close" => {
                    save_window(&data, &window);
                    *flow = ControlFlow::Exit;
                }
                "theme:light" | "theme:dark" => {
                    let now = message == "theme:light";
                    if now != light {
                        light = now;
                        let _ = webview.set_background_color(skin(light).bg);
                        #[cfg(windows)]
                        win11_frame(&window, skin(light).border);
                        let _ = fs::write(data.join("theme"), if light { "light" } else { "dark" });
                    }
                }
                // A page that just loaded doesn't know yet.
                "covered?" => tell_covered(&webview, covered),
                "top:on" => window.set_always_on_top(true),
                "top:off" => window.set_always_on_top(false),
                "refocus" => {
                    window.set_focus();
                    #[cfg(windows)]
                    refocus_window(&window);
                }
                other => {
                    if let Some(dir) = other.strip_prefix("resize:").and_then(direction) {
                        let _ = window.drag_resize_window(dir);
                    }
                }
            },
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                save_window(&data, &window);
                *flow = ControlFlow::Exit;
            }
            _ => {}
        }
    });
}

fn tell_covered(webview: &wry::WebView, covered: bool) {
    let _ = webview.evaluate_script(&format!("window.afCovered && afCovered({covered})"));
}

/// Left, top, right and bottom, in pixels.
type Rect = (i32, i32, i32, i32);

/// What is left of `rect` once `over` lies on it.
fn uncovered(rect: Rect, over: Rect) -> Vec<Rect> {
    let (l, t, r, b) = (rect.0.max(over.0), rect.1.max(over.1), rect.2.min(over.2), rect.3.min(over.3));
    if l >= r || t >= b {
        return vec![rect];
    }
    [(rect.0, rect.1, rect.2, t), (rect.0, b, rect.2, rect.3), (rect.0, t, l, b), (r, t, rect.2, b)]
        .into_iter()
        .filter(|p| p.0 < p.2 && p.1 < p.3)
        .collect()
}

/// Whether nobody can see the window: it is minimized, on another virtual desktop, or the
/// windows over it hide all of it. WebView2 keeps drawing in all three. Windows that may be
/// see-through don't count as hiding it.
#[cfg(windows)]
fn is_covered(hwnd: isize) -> bool {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindow, GetWindowLongPtrW, IsIconic, IsWindowVisible, GWL_EXSTYLE, GW_HWNDPREV, WS_EX_LAYERED, WS_EX_TRANSPARENT,
    };
    let cloaked = |h: HWND| {
        let mut on = 0u32;
        unsafe { DwmGetWindowAttribute(h, DWMWA_CLOAKED, (&mut on as *mut u32).cast(), 4) }.is_ok() && on != 0
    };
    let frame = |h: HWND| {
        let mut r = RECT::default();
        let size = std::mem::size_of::<RECT>() as u32;
        unsafe { DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, (&mut r as *mut RECT).cast(), size) }.ok()?;
        Some((r.left, r.top, r.right, r.bottom))
    };
    let me = HWND(hwnd as *mut core::ffi::c_void);
    if unsafe { IsIconic(me) }.as_bool() || cloaked(me) {
        return true;
    }
    let Some(mine) = frame(me) else { return false };
    let mut left = vec![mine];
    let mut at = me;
    // The order can change while it is read, so the walk up has an end.
    for _ in 0..2000 {
        let Ok(above) = (unsafe { GetWindow(at, GW_HWNDPREV) }) else { break };
        at = above;
        let see_through = (WS_EX_LAYERED | WS_EX_TRANSPARENT).0 as isize;
        let solid = unsafe { IsWindowVisible(at).as_bool() && !IsIconic(at).as_bool() && GetWindowLongPtrW(at, GWL_EXSTYLE) & see_through == 0 };
        if !solid || cloaked(at) {
            continue;
        }
        let Some(over) = frame(at) else { continue };
        left = left.into_iter().flat_map(|r| uncovered(r, over)).collect();
        if left.is_empty() {
            return true;
        }
    }
    false
}

/// Another Agent Flow is open: bring it forward instead of opening a second.
#[cfg(windows)]
fn focus_running() -> bool {
    use windows::core::HSTRING;
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE};
    unsafe {
        match FindWindowW(&HSTRING::from(CLASS), None) {
            Ok(h) if !h.is_invalid() => {
                let _ = ShowWindow(h, SW_RESTORE);
                let _ = SetForegroundWindow(h);
                true
            }
            _ => false,
        }
    }
}

#[cfg(not(windows))]
fn focus_running() -> bool {
    false
}

fn direction(name: &str) -> Option<ResizeDirection> {
    Some(match name {
        "n" => ResizeDirection::North,
        "s" => ResizeDirection::South,
        "e" => ResizeDirection::East,
        "w" => ResizeDirection::West,
        "ne" => ResizeDirection::NorthEast,
        "nw" => ResizeDirection::NorthWest,
        "se" => ResizeDirection::SouthEast,
        "sw" => ResizeDirection::SouthWest,
        _ => return None,
    })
}

/// `%LOCALAPPDATA%\agent-flow`: the window's place and WebView2's own folder.
fn data_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("agent-flow")
}

/// The plugin folder's `server/live.json`: the exe lives in `<plugin>/app/bin/`.
fn live_file() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.parent()?.parent()?.parent()?.join("server").join("live.json"))
}

fn live_url() -> Option<String> {
    let text = fs::read_to_string(live_file()?).ok()?;
    let live: serde_json::Value = serde_json::from_str(&text).ok()?;
    let port = live.get("port")?.as_u64()?;
    let token = live.get("token")?.as_str()?;
    if token.len() < 16 || !token.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}/?t={token}"))
}

/// The port of an `http://127.0.0.1:<port>` or `http://localhost:<port>` address.
fn local_port(url: &str) -> Option<u16> {
    let authority = url.strip_prefix("http://")?.split(['/', '?', '#']).next()?;
    let (host, port) = authority.rsplit_once(':')?;
    if host != "127.0.0.1" && host != "localhost" {
        return None;
    }
    port.parse::<u16>().ok().filter(|p| *p > 0)
}

/// Whether the page shown is on the local editor's port (by either local name).
fn same_local_editor(page: &str, editor: &str) -> bool {
    matches!((local_port(page), local_port(editor)), (Some(a), Some(b)) if a == b)
}

/// Whether the editor's server takes connections at that address now.
fn reachable(url: &str) -> bool {
    let port = url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|rest| rest.split('/').next())
        .and_then(|p| p.parse::<u16>().ok());
    match port {
        Some(port) => TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok(),
        None => false,
    }
}

#[cfg(windows)]
fn refocus_window(window: &tao::window::Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, SetForegroundWindow, SetWindowPos,
        HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
    };
    let hwnd = HWND(window.hwnd() as *mut core::ffi::c_void);
    unsafe {
        if GetForegroundWindow() != hwnd {
            // Briefly pulse TOPMOST -> NOTOPMOST so Windows brings Agent Flow back above
            // the session app without leaving it pinned always-on-top.
            let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;
            let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
            let _ = SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

/// A place saved on a screen since unplugged, or dragged half off one: brought back
/// whole onto the screen it is mostly on.
/// Windows 11's rounded corners and a hairline border, as Agent HUD's window has.
#[cfg(windows)]
fn win11_frame(window: &tao::window::Window, border: u32) {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND};
    let hwnd = HWND(window.hwnd() as *mut core::ffi::c_void);
    let corner = DWMWCP_ROUND.0 as u32;
    unsafe {
        let _ = DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, (&corner as *const u32).cast(), 4);
        let _ = DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, (&border as *const u32).cast(), 4);
    }
}

fn keep_on_screen(window: &tao::window::Window) {
    let Some(monitor) = window.current_monitor().or_else(|| window.primary_monitor()) else { return };
    let (Ok(pos), size) = (window.outer_position(), window.outer_size()) else { return };
    let (mp, ms) = (monitor.position(), monitor.size());
    let w = size.width.min(ms.width) as i32;
    let h = size.height.min(ms.height.saturating_sub(48)) as i32;
    let x = pos.x.clamp(mp.x, mp.x + ms.width as i32 - w);
    let y = pos.y.clamp(mp.y, mp.y + ms.height as i32 - 48 - h);
    if w != size.width as i32 || h != size.height as i32 {
        window.set_inner_size(PhysicalSize::new(w as u32, h as u32));
    }
    if x != pos.x || y != pos.y {
        window.set_outer_position(PhysicalPosition::new(x, y));
    }
}

fn load_window(data: &PathBuf) -> Option<(i32, i32, u32, u32)> {
    let text = fs::read_to_string(data.join("window.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let (x, y, w, h) = (v["x"].as_i64()?, v["y"].as_i64()?, v["w"].as_u64()?, v["h"].as_u64()?);
    if w < 200 || h < 200 || w > 10000 || h > 10000 {
        return None;
    }
    Some((x as i32, y as i32, w as u32, h as u32))
}

fn save_window(data: &PathBuf, window: &tao::window::Window) {
    if window.is_minimized() || window.is_maximized() {
        return;
    }
    let (Ok(pos), size) = (window.outer_position(), window.inner_size()) else { return };
    let json = serde_json::json!({ "x": pos.x, "y": pos.y, "w": size.width, "h": size.height });
    let _ = fs::write(data.join("window.json"), json.to_string());
}

/// The app's icon, drawn here: three linked nodes on a dark rounded square.
fn icon() -> Icon {
    const N: usize = 64;
    let mut px = vec![0u8; N * N * 4];
    let nodes = [(0.355f32, 0.375f32), (0.645, 0.375), (0.500, 0.645)];
    let seg = |x: f32, y: f32, a: (f32, f32), b: (f32, f32)| {
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let t = (((x - a.0) * dx + (y - a.1) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        ((x - a.0 - t * dx).powi(2) + (y - a.1 - t * dy).powi(2)).sqrt()
    };
    let sd_rbox = |x: f32, y: f32, bx: f32, by: f32, r: f32| {
        let qx = x.abs() - bx + r;
        let qy = y.abs() - by + r;
        qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - r
    };
    let ring_r = 0.088f32;
    let ring_half = 0.032f32;
    let line_half = 0.028f32;
    let hole_r = ring_r - ring_half * 0.92;
    for j in 0..N {
        for i in 0..N {
            let (mut rs, mut gs, mut bs, mut as_) = (0u32, 0u32, 0u32, 0u32);
            for sy in 0..4 {
                for sx in 0..4 {
                    let u = (i as f32 + (sx as f32 + 0.5) / 4.0) / N as f32;
                    let v = (j as f32 + (sy as f32 + 0.5) / 4.0) / N as f32;
                    let d = sd_rbox(u - 0.5, v - 0.5, 0.465, 0.465, 0.195);
                    if d > 0.0 {
                        continue;
                    }
                    let (bg_r, bg_g, bg_b) = if d > -0.022 { (72, 72, 75) } else { (56, 56, 58) };
                    let in_hole = nodes.iter().any(|a| (u - a.0).hypot(v - a.1) < hole_r);
                    let mut ink = false;
                    if !in_hole {
                        for (k, a) in nodes.iter().enumerate() {
                            let b = nodes[(k + 1) % 3];
                            if seg(u, v, *a, b) <= line_half || ((u - a.0).hypot(v - a.1) - ring_r).abs() <= ring_half {
                                ink = true;
                                break;
                            }
                        }
                    }
                    let (cr, cg, cb) = if ink { (245, 245, 243) } else { (bg_r, bg_g, bg_b) };
                    rs += cr;
                    gs += cg;
                    bs += cb;
                    as_ += 255;
                }
            }
            let o = (j * N + i) * 4;
            if as_ > 0 {
                let hits = as_ / 255;
                px[o] = (rs / hits) as u8;
                px[o + 1] = (gs / hits) as u8;
                px[o + 2] = (bs / hits) as u8;
                px[o + 3] = (as_ / 16) as u8;
            }
        }
    }
    Icon::from_rgba(px, N as u32, N as u32).expect("icon")
}

/// Runs in every page: marks the app, and resizes from the window's edges, which
/// the page covers.
const INIT_SCRIPT: &str = r#"
(() => {
  window.__agentFlowApp = true
  const mark = () => document.documentElement && document.documentElement.classList.add('app')
  mark(); document.addEventListener('DOMContentLoaded', mark)
  const EDGE = 6
  const dirAt = (x, y) => {
    const w = innerWidth, h = innerHeight
    const n = y < EDGE, s = y > h - EDGE, west = x < EDGE, e = x > w - EDGE
    return (n ? 'n' : s ? 's' : '') + (west ? 'w' : e ? 'e' : '')
  }
  const CURSOR = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' }
  let set = false
  addEventListener('mousemove', ev => {
    const d = dirAt(ev.clientX, ev.clientY)
    if (d) { document.documentElement.style.cursor = CURSOR[d]; set = true }
    else if (set) { document.documentElement.style.cursor = ''; set = false }
  }, true)
  addEventListener('mousedown', ev => {
    if (ev.button !== 0) return
    const d = dirAt(ev.clientX, ev.clientY)
    if (d) { ev.preventDefault(); ev.stopPropagation(); window.ipc.postMessage('resize:' + d) }
  }, true)
})()
"#;

/// Shown while no local agent-flow server is running.
const WAITING: &str = r#"<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:light-dark(#faf9f5,#191919);color:light-dark(#5f5e5a,#a3a19b);font:13.5px/1.5 "Anthropic Sans","Segoe UI Variable Text","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
#bar{height:44px;display:flex;align-items:center;justify-content:flex-end;padding:0}
#bar button{width:44px;height:44px;border:0;border-radius:0;background:transparent;color:inherit;font-size:14px;cursor:pointer}
#bar button:hover{background:light-dark(#e8e7e2,#2a2a2a);color:light-dark(#1f1e1d,#eae9e6)}
#bar button:last-child:hover{background:#c42b1c;color:#fff}
main{height:calc(100% - 44px);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;text-align:center;padding:0 28px}
b{color:light-dark(#1f1e1d,#eae9e6);font:400 20px/1.3 "Copernicus","Tiempos Text",Georgia,Cambria,serif}
div.hint{max-width:400px;color:light-dark(#6d6c69,#8a8883)}
code{font:12.5px/1.4 "Cascadia Code",Consolas,monospace;color:light-dark(#1f1e1d,#eae9e6);background:light-dark(#efeee9,#2a2a2a);border:1px solid light-dark(#dad9d5,#363636);border-radius:5px;padding:1px 6px}
</style></head><body>
<div id="bar"><button onclick="ipc.postMessage('min')" title="Minimize">&#8211;</button><button onclick="ipc.postMessage('close')" title="Close">&#10005;</button></div>
<main><b>No active session</b><div class="hint">Run <code>/agent-flow</code> in a coding agent or start the local server with <code>node cli/af.mjs open</code>. Connects automatically.</div></main>
<script>document.getElementById('bar').addEventListener('mousedown', e => { if (e.target.id === 'bar') ipc.postMessage('drag') })</script>
</body></html>"#;

#[cfg(test)]
mod tests {
    use super::{uncovered, Rect};

    /// Every way two rectangles can lie on a small grid, against counting the squares left.
    #[test]
    fn uncovered_leaves_exactly_what_is_not_hidden() {
        let has = |r: &Rect, x: i32, y: i32| r.0 <= x && x < r.2 && r.1 <= y && y < r.3;
        let rect = (2, 2, 5, 5);
        for l in 0..7 {
            for t in 0..7 {
                for r in l..8 {
                    for b in t..8 {
                        let over = (l, t, r, b);
                        let left = uncovered(rect, over);
                        for x in 0..8 {
                            for y in 0..8 {
                                let want = has(&rect, x, y) && !has(&over, x, y);
                                let got = left.iter().filter(|p| has(p, x, y)).count();
                                assert_eq!(got, want as usize, "{over:?} at {x},{y}: {left:?}");
                            }
                        }
                    }
                }
            }
        }
    }
}

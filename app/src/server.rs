// The agent-flow node editor's local server, in place of server/server.mjs. The
// mod starts it and reads its stdout; it serves editor.html on 127.0.0.1 and
// relays between the page and the mod:
//   page  -> POST /api/op     -> one JSON line on stdout  -> mod
//   mod   -> POST /api/state  -> server-sent event        -> page
//   any session's mod -> POST /api/hello  -> listed to the page; answered with
//                        the runs waiting for that session
//   host mod -> POST /api/deliver -> held for the addressed session's next hello
//   any session's mod -> POST /api/progress -> one JSON line on stdout -> mod
// Every API call carries the token the mod handed in on stdin, so another site
// open in a browser cannot drive Claude through this port.
//
// Standard library and serde_json only: one thread per connection, the shared
// state behind one lock.
#![windows_subsystem = "console"]

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde_json::{json, Value};

const MAX_BODY: usize = 1_000_000;
// A file the page attaches to a run: saved under the temp folder for the run's agent to read.
const MAX_UPLOAD: usize = 25_000_000;
// A dictation recording (16 kHz mono PCM, about 10 minutes) for the Whisper worker, server/dictate.py.
const MAX_DICTATE: usize = 20_000_000;
const DICTATE_START_WAIT: Duration = Duration::from_secs(20);
// A final pass over a five-minute recording on the CPU can take a couple of minutes.
const DICTATE_REPLY_WAIT: Duration = Duration::from_secs(300);
const MAX_HEAD: usize = 32_000;
const PORT_TRIES: u16 = 20;
const SAME_PORT_RETRIES: u32 = 15;
const SAME_PORT_WAIT: Duration = Duration::from_millis(200);
// The mod pushes its state at least every 30 s; past this the session is gone.
const IDLE_EXIT: Duration = Duration::from_secs(120);
const SESSION_GONE_MS: u64 = 30_000;
const OP_WAIT: Duration = Duration::from_millis(600);
const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

struct Session {
    id: String,
    label: String,
    model: String,
    cwd: String,
    transcript_path: String,
    hook_controlled: bool,
    is_cli: Option<bool>,
    client: String,
    ui_bridge_seen: u64,
    active: f64,
    /// When /agent-flow was last typed in that chat: the editor switches to it.
    claimed: f64,
    seen: u64,
}

#[derive(Default)]
struct Shared {
    state: Option<Value>,
    /// Bumped on every new state, so a waiting /api/op knows one came.
    state_seq: u64,
    sessions: HashMap<String, Session>,
    saved_chats: HashMap<String, Value>,
    inbox: HashMap<String, Vec<Value>>,
    ext_convos: HashMap<String, Vec<Value>>,
    watched_transcript: (String, u64),
    clients: Vec<TcpStream>,
}

struct Server {
    token: String,
    version: f64,
    /// The chat and the loaded copy of the mod that started it: a newer copy in the
    /// same chat (after a hot reload) takes it over.
    host: Value,
    dir: PathBuf,
    shared: Mutex<Shared>,
    pushed: Condvar,
    last_push: Mutex<Instant>,
    /// The dictation worker, started on the first /api/dictate call.
    dictation: Mutex<Option<DictateWorker>>,
}

/// server/dictate.py, running: it keeps Whisper loaded and leaves when this server's
/// process (its DICTATE_PARENT_PID) ends.
struct DictateWorker {
    child: Child,
    port: u16,
    key: String,
}

enum Forwarded {
    /// Nothing answered, or the connection reset before any reply: the worker left just now.
    NoConnect,
    Failed(String),
    Reply(u16, Vec<u8>),
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// One JSON line for the mod; a closed stdout means the mod is gone.
fn emit(message: &Value) {
    let mut out = std::io::stdout().lock();
    if writeln!(out, "{message}").and_then(|_| out.flush()).is_err() {
        std::process::exit(0);
    }
}

fn text(value: Option<&Value>, max: usize) -> String {
    match value.and_then(Value::as_str) {
        Some(s) => s.chars().take(max).collect(),
        None => String::new(),
    }
}

/// Compares every byte whatever the first difference, as timingSafeEqual does.
fn same_secret(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn query_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (k == name).then(|| percent_decode(v))
    })
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                match u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 3;
                        continue;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            b'+' => out.push(b' '),
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

struct Request {
    method: String,
    path: String,
    query: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut headers = HashMap::new();
    let mut size = line.len();
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).ok()? == 0 {
            return None;
        }
        size += h.len();
        if size > MAX_HEAD {
            return None;
        }
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let length: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    let limit = body_limit(&target);
    let mut body = Vec::new();
    if length > limit {
        body = vec![0; limit + 1];
    } else if length > 0 {
        body = vec![0; length];
        reader.read_exact(&mut body).ok()?;
    }
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target, String::new()),
    };
    Some(Request { method, path, query, headers, body })
}

fn body_limit(target: &str) -> usize {
    if target.starts_with("/api/upload") {
        MAX_UPLOAD
    } else if target.starts_with("/api/dictate") {
        MAX_DICTATE
    } else {
        MAX_BODY
    }
}

/// Saves an attached file as `<ms>-<name>` in the temp folder's agent-flow-files; its path.
fn save_upload(name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let dir = std::env::temp_dir().join("agent-flow-files");
    fs::create_dir_all(&dir)?;
    let clean: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')).take(80).collect();
    let clean = clean.trim_start_matches('.');
    let path = dir.join(format!("{}-{}", now_ms(), if clean.is_empty() { "file" } else { clean }));
    fs::write(&path, bytes)?;
    Ok(path)
}

fn send(stream: &mut TcpStream, status: u16, body: &[u8], kind: &str) {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: {kind}\r\ncache-control: no-store\r\nx-content-type-options: nosniff\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn send_json(stream: &mut TcpStream, value: &Value) {
    send(stream, 200, value.to_string().as_bytes(), "application/json; charset=utf-8");
}

fn send_status_json(stream: &mut TcpStream, status: u16, value: &Value) {
    send(stream, status, value.to_string().as_bytes(), "application/json; charset=utf-8");
}

/// The dictation venv's python, or AGENT_FLOW_DICTATION_PYTHON (a path, or a command on PATH).
fn dictation_python() -> PathBuf {
    if let Some(given) = std::env::var_os("AGENT_FLOW_DICTATION_PYTHON").filter(|v| !v.is_empty()) {
        return PathBuf::from(given);
    }
    let venv = home_dir().unwrap_or_default().join(".agent-flow").join("dictation").join("venv");
    if cfg!(windows) {
        venv.join("Scripts").join("python.exe")
    } else {
        venv.join("bin").join("python")
    }
}

/// 48 hex digits from std's per-process random SipHash keys: the worker's shared secret.
fn random_key() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    (0..3u64)
        .map(|i| {
            let mut h = RandomState::new().build_hasher();
            h.write_u64(i);
            h.write_u128(nanos);
            h.write_u32(std::process::id());
            format!("{:016x}", h.finish())
        })
        .collect()
}

/// Starts `python -u dictate.py` and waits for the `{"port": N}` line it prints once listening.
fn start_dictation(script: &Path) -> Result<DictateWorker, String> {
    let key = random_key();
    let mut cmd = Command::new(dictation_python());
    cmd.arg("-u").arg(script).env("DICTATE_KEY", &key).env("DICTATE_PARENT_PID", std::process::id().to_string()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = cmd.spawn().map_err(|e| format!("Couldn't start the dictation worker: {e}"))?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Couldn't start the dictation worker".into());
    };
    let (tx, rx) = std::sync::mpsc::channel();
    // Reads the port line, then drains stdout until the worker exits.
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let mut sent = false;
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            if !sent {
                let port = serde_json::from_str::<Value>(line.trim()).ok().and_then(|v| v.get("port")?.as_u64());
                if let Some(port) = port.filter(|p| *p > 0 && *p < 65_536) {
                    sent = tx.send(port as u16).is_ok();
                }
            }
        }
    });
    match rx.recv_timeout(DICTATE_START_WAIT) {
        Ok(port) => Ok(DictateWorker { child, port, key }),
        Err(err) => {
            let _ = child.kill();
            let code = child.wait().ok().and_then(|s| s.code());
            Err(match (err, code) {
                (std::sync::mpsc::RecvTimeoutError::Disconnected, Some(code)) => format!("The dictation worker stopped (exit code {code})"),
                (std::sync::mpsc::RecvTimeoutError::Disconnected, None) => "The dictation worker stopped".to_string(),
                _ => "The dictation worker didn't start within 20 s".to_string(),
            })
        }
    }
}

/// One HTTP/1.0 request to the worker; it closes the connection after its answer.
fn dictate_forward(port: u16, key: &str, target: &str, prompt: &str, words: &str, body: &[u8]) -> Forwarded {
    let Ok(mut s) = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_secs(3)) else {
        return Forwarded::NoConnect;
    };
    let _ = s.set_read_timeout(Some(DICTATE_REPLY_WAIT));
    let _ = s.set_write_timeout(Some(Duration::from_secs(30)));
    let head = format!(
        "POST {target} HTTP/1.0\r\nhost: 127.0.0.1:{port}\r\nx-dictate-key: {key}\r\nx-prompt: {prompt}\r\nx-words: {words}\r\ncontent-type: application/octet-stream\r\ncontent-length: {}\r\n\r\n",
        body.len()
    );
    // A worker that is going away (killed, or leaving idle) can still accept, then reset.
    let gone = |err: &std::io::Error| {
        matches!(err.kind(), std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::BrokenPipe)
    };
    if let Err(err) = s.write_all(head.as_bytes()).and_then(|_| s.write_all(body)).and_then(|_| s.flush()) {
        if gone(&err) {
            return Forwarded::NoConnect;
        }
        return Forwarded::Failed("Couldn't send the recording to the dictation worker".into());
    }
    let mut raw = Vec::new();
    if let Err(err) = s.take(2_000_000).read_to_end(&mut raw) {
        if gone(&err) && raw.is_empty() {
            return Forwarded::NoConnect;
        }
        return Forwarded::Failed(if matches!(err.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) {
            "The dictation worker took too long to answer".into()
        } else {
            format!("The dictation worker failed: {err}")
        });
    }
    let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Forwarded::Failed("The dictation worker gave no answer".into());
    };
    let status = std::str::from_utf8(&raw[..split])
        .ok()
        .and_then(|head| head.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);
    Forwarded::Reply(status, raw[split + 4..].to_vec())
}

fn clip_str(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

fn clean_agy_user(raw: &str) -> String {
    let mut s = raw.to_string();
    if let (Some(a), Some(b)) = (s.find("<USER_REQUEST>"), s.find("</USER_REQUEST>")) {
        if b > a + 14 {
            s = s[a + 14..b].to_string();
        }
    }
    for tag in ["ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"] {
        let open = format!("<{tag}>");
        let close = format!("</{tag}>");
        while let (Some(a), Some(b)) = (s.find(&open), s.find(&close)) {
            if b > a {
                s.replace_range(a..b + close.len(), "");
            } else {
                break;
            }
        }
    }
    s.trim().to_string()
}

fn agy_tool_line(args: Option<&Value>) -> String {
    let Some(obj) = args.and_then(Value::as_object) else { return String::new() };
    for k in ["toolSummary", "focus", "description", "command", "CommandLine", "file_path", "Path", "path", "pattern", "url", "query", "prompt"] {
        if let Some(v) = obj.get(k).and_then(Value::as_str) {
            let trimmed = v.trim().trim_matches('"');
            if !trimmed.is_empty() {
                return clip_str(trimmed.lines().next().unwrap_or(""), 140);
            }
        }
    }
    for v in obj.values() {
        if let Some(s) = v.as_str() {
            let trimmed = s.trim().trim_matches('"');
            if !trimmed.is_empty() {
                return clip_str(trimmed.lines().next().unwrap_or(""), 140);
            }
        }
    }
    String::new()
}

fn resolve_agy_transcript(shared: &Shared, chat: &str) -> Option<PathBuf> {
    if let Some(sess) = shared.sessions.get(chat) {
        if !sess.transcript_path.is_empty() {
            let p = PathBuf::from(&sess.transcript_path);
            if p.exists() {
                return Some(p);
            }
        }
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok()?;
    let p = PathBuf::from(home)
        .join(".gemini")
        .join("antigravity")
        .join("brain")
        .join(chat)
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl");
    p.exists().then_some(p)
}

fn read_agy_transcript(path: &Path) -> Vec<Value> {
    let Ok(mut file) = File::open(path) else { return Vec::new() };
    let Ok(meta) = file.metadata() else { return Vec::new() };
    let size = meta.len();
    const MAX_READ: u64 = 2_000_000;
    let start = size.saturating_sub(MAX_READ);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let raw = String::from_utf8_lossy(&buf);
    let body = if start > 0 {
        match raw.find('\n') {
            Some(i) => &raw[i + 1..],
            None => return Vec::new(),
        }
    } else {
        &raw
    };

    let mut items: Vec<Value> = Vec::new();
    let mut seq_ms: u64 = 1;
    for line in body.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(kind) = v.get("type").and_then(Value::as_str) else { continue };
        seq_ms += 1;
        let at = now_ms().saturating_sub(10_000).saturating_add(seq_ms);
        if kind == "USER_INPUT" {
            let content = v.get("content").and_then(Value::as_str).unwrap_or("");
            let clean = clean_agy_user(content);
            if !clean.is_empty() {
                items.push(json!({ "kind": "user", "at": at, "text": clip_str(&clean, 6000), "images": 0 }));
            }
        } else if kind == "PLANNER_RESPONSE" {
            if let Some(calls) = v.get("tool_calls").and_then(Value::as_array) {
                if !calls.is_empty() {
                    let mut tools: Vec<Value> = Vec::new();
                    for tc in calls {
                        let name = tc.get("name").and_then(Value::as_str).unwrap_or("");
                        if name.is_empty() {
                            continue;
                        }
                        tools.push(json!({ "name": name, "text": agy_tool_line(tc.get("args")) }));
                    }
                    if !tools.is_empty() {
                        if let Some(last) = items.last_mut() {
                            if last.get("kind").and_then(Value::as_str) == Some("work") {
                                if let Some(arr) = last.get_mut("tools").and_then(Value::as_array_mut) {
                                    arr.extend(tools);
                                }
                                last["end"] = json!(at);
                            } else {
                                items.push(json!({ "kind": "work", "at": at, "end": at, "tools": tools }));
                            }
                        } else {
                            items.push(json!({ "kind": "work", "at": at, "end": at, "tools": tools }));
                        }
                    }
                }
            }
            if let Some(content) = v.get("content").and_then(Value::as_str) {
                let clean = content.trim();
                if !clean.is_empty() {
                    items.push(json!({ "kind": "text", "at": at, "text": clip_str(clean, 6000) }));
                }
            }
        }
    }
    if items.len() > 120 {
        let drop_n = items.len() - 120;
        items.drain(..drop_n);
    }
    items
}

fn home_dir() -> Option<PathBuf> {
    std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok().map(PathBuf::from)
}

fn open_uri(uri: &str) -> bool {
    if uri.is_empty() {
        return false;
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/c", "start", "", uri]).creation_flags(0x08000000);
        return cmd.spawn().is_ok();
    }
    #[cfg(target_os = "macos")]
    {
        return Command::new("open").arg(uri).spawn().is_ok();
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        return Command::new("xdg-open").arg(uri).spawn().is_ok();
    }
}

fn is_app_running(kind: &str) -> bool {
    #[cfg(windows)]
    {
        let images: &[&str] = match kind {
            "antigravity" => &["Antigravity.exe"],
            "codex" => &["Codex.exe"],
            "dsh" => &["DeepSeek Harness.exe", "dsh.exe"],
            "opencode" => &["OpenCode.exe", "opencode-desktop.exe"],
            "zcode" => &["ZCode.exe"],
            "cursor" => &["Cursor.exe"],
            "vscode" => &["Code.exe"],
            "windsurf" => &["Windsurf.exe"],
            "qoder" => &["Qoder.exe"],
            "kiro" => &["Kiro.exe"],
            "zed" => &["Zed.exe"],
            _ => &["claude.exe"],
        };
        for image in images {
            let mut cmd = Command::new("tasklist");
            cmd.args(["/FI", &format!("IMAGENAME eq {image}"), "/NH"])
                .creation_flags(0x08000000);
            if let Ok(out) = cmd.output() {
                let s = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
                if s.contains(&image.to_ascii_lowercase()) {
                    return true;
                }
            }
        }
        return false;
    }
    #[cfg(not(windows))]
    {
        let proc_name = match kind {
            "antigravity" => "Antigravity",
            "codex" => "Codex",
            "dsh" => "DeepSeek Harness",
            "opencode" => "OpenCode",
            "zcode" => "ZCode",
            "cursor" => "Cursor",
            "vscode" => "Code",
            "windsurf" => "Windsurf",
            "qoder" => "Qoder",
            "kiro" => "Kiro",
            "zed" => "Zed",
            _ => "Claude",
        };
        Command::new("pgrep")
            .args(["-x", proc_name])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
}

fn open_desktop_app(kind: &str, session_id: &str, desktop_session_id: &str, cwd: &str) -> bool {
    let cwd_slash = cwd.replace('\\', "/");
    match kind {
        "antigravity" => open_uri("antigravity://"),
        "codex" => {
            let uri = if !session_id.is_empty() {
                format!("codex://threads/{session_id}")
            } else {
                "codex://".to_string()
            };
            open_uri(&uri)
        }
        "dsh" => {
            let clean = session_id.strip_prefix("deepseek:").unwrap_or(session_id);
            let uri = if !clean.is_empty() {
                format!("dsh://open?session={clean}")
            } else {
                "dsh://".to_string()
            };
            open_uri(&uri)
        }
        "opencode" => open_uri("opencode://"),
        "cursor" => {
            let uri = if session_id.starts_with("bc-") {
                format!("cursor://anysphere.cursor-deeplink/agent?id={session_id}")
            } else if !cwd_slash.is_empty() {
                format!("cursor://file/{cwd_slash}")
            } else {
                "cursor://".to_string()
            };
            open_uri(&uri)
        }
        "zcode" | "vscode" | "windsurf" | "qoder" | "kiro" | "zed" => {
            let uri = if !cwd_slash.is_empty() {
                format!("{kind}://file/{cwd_slash}")
            } else {
                format!("{kind}://")
            };
            open_uri(&uri)
        }
        _ => {
            let uri = if !desktop_session_id.is_empty() {
                format!("claude://claude.ai/epitaxy/{desktop_session_id}")
            } else {
                "claude://".to_string()
            };
            open_uri(&uri)
        }
    }
}

fn unarchive_claude_desktop_session(cli_id: &str) -> Option<String> {
    if cli_id.is_empty() {
        return None;
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let claude_data = PathBuf::from(local_app).join("Claude-Data");
            if let Ok(entries) = fs::read_dir(&claude_data) {
                for ent in entries.flatten() {
                    if ent.path().is_dir() {
                        roots.push(ent.path().join("claude-code-sessions"));
                    }
                }
            }
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            roots.push(PathBuf::from(app_data).join("Claude").join("claude-code-sessions"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = home_dir() {
            roots.push(home.join("Library").join("Application Support").join("Claude").join("claude-code-sessions"));
        }
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(home) = home_dir() {
            roots.push(home.join(".config").join("Claude").join("claude-code-sessions"));
        }
    }
    fn walk(dir: &Path, cli_id: &str, depth: usize) -> Option<String> {
        if depth > 4 || !dir.exists() {
            return None;
        }
        let Ok(entries) = fs::read_dir(dir) else { return None };
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_dir() {
                if let Some(id) = walk(&p, cli_id, depth + 1) {
                    return Some(id);
                }
            } else if p.extension().and_then(|e| e.to_str()) == Some("json") {
                let Ok(raw) = fs::read_to_string(&p) else { continue };
                if !raw.contains(cli_id) {
                    continue;
                }
                let Ok(mut obj) = serde_json::from_str::<Value>(&raw) else { continue };
                if obj.get("cliSessionId").and_then(Value::as_str) == Some(cli_id) {
                    if obj.get("isArchived") == Some(&Value::Bool(true)) {
                        obj["isArchived"] = Value::Bool(false);
                        let _ = fs::write(&p, obj.to_string());
                    }
                    return obj.get("sessionId").and_then(Value::as_str).map(str::to_string);
                }
            }
        }
        None
    }
    for r in roots {
        if let Some(id) = walk(&r, cli_id, 0) {
            return Some(id);
        }
    }
    None
}

fn scan_claude_desktop_dir(dir: &Path, cli_id: &str, depth: usize) -> Option<(String, String, String)> {
    if depth > 4 || !dir.exists() {
        return None;
    }
    let Ok(entries) = fs::read_dir(dir) else { return None };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if let Some(hit) = scan_claude_desktop_dir(&p, cli_id, depth + 1) {
                return Some(hit);
            }
        } else if p.extension().and_then(|e| e.to_str()) == Some("json") {
            let Ok(raw) = fs::read_to_string(&p) else { continue };
            if !raw.contains(cli_id) {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(&raw) else { continue };
            if obj.get("cliSessionId").and_then(Value::as_str) == Some(cli_id) {
                let desktop_id = obj.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                let title = obj.get("title").and_then(Value::as_str).unwrap_or("").to_string();
                let cwd = obj.get("cwd").and_then(Value::as_str).unwrap_or("").to_string();
                return Some((desktop_id, title, cwd));
            }
        }
    }
    None
}

fn find_claude_desktop_session(cli_id: &str) -> Option<(String, String, String)> {
    if cli_id.is_empty() {
        return None;
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let claude_data = PathBuf::from(local_app).join("Claude-Data");
            if let Ok(entries) = fs::read_dir(&claude_data) {
                for ent in entries.flatten() {
                    if ent.path().is_dir() {
                        roots.push(ent.path().join("claude-code-sessions"));
                    }
                }
            }
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            roots.push(PathBuf::from(app_data).join("Claude").join("claude-code-sessions"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = home_dir() {
            roots.push(home.join("Library").join("Application Support").join("Claude").join("claude-code-sessions"));
        }
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(home) = home_dir() {
            roots.push(home.join(".config").join("Claude").join("claude-code-sessions"));
        }
    }
    for root in roots {
        if let Some(hit) = scan_claude_desktop_dir(&root, cli_id, 0) {
            return Some(hit);
        }
    }
    None
}

fn find_claude_transcript_meta(chat_id: &str) -> Option<(String, String, String)> {
    let base = std::env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".claude")))?;
    let proj_dir = base.join("projects");
    let Ok(entries) = fs::read_dir(&proj_dir) else { return None };
    let file_name = format!("{chat_id}.jsonl");
    for ent in entries.flatten() {
        let p = ent.path().join(&file_name);
        if !p.exists() {
            continue;
        }
        let Ok(mut f) = File::open(&p) else { continue };
        let mut buf = vec![0u8; 16_384];
        let Ok(n) = f.read(&mut buf) else { continue };
        buf.truncate(n);
        let raw = String::from_utf8_lossy(&buf);
        let mut entrypoint = String::new();
        let mut cwd = String::new();
        for line in raw.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
            if entrypoint.is_empty() {
                if let Some(ep) = v.get("entrypoint").and_then(Value::as_str) {
                    entrypoint = ep.to_ascii_lowercase();
                }
            }
            if cwd.is_empty() {
                if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                    cwd = c.to_string();
                }
            }
            if !entrypoint.is_empty() && !cwd.is_empty() {
                break;
            }
        }
        return Some((entrypoint, cwd, p.to_string_lossy().into_owned()));
    }
    None
}

fn is_agy_chat_id(chat_id: &str) -> bool {
    home_dir()
        .map(|h| h.join(".gemini").join("antigravity").join("brain").join(chat_id).exists())
        .unwrap_or(false)
}

fn enrich_saved_chat(id: &str, base: Option<Value>, claimed_at: f64) -> Value {
    let mut obj = match base {
        Some(Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    obj.insert("id".into(), Value::String(id.to_string()));
    let prev_claimed = obj.get("claimed").and_then(Value::as_f64).unwrap_or(0.0);
    obj.insert("claimed".into(), json!(prev_claimed.max(claimed_at)));
    let is_agy = obj.get("hookControlled") == Some(&Value::Bool(true))
        || obj.get("client").and_then(Value::as_str) == Some("antigravity")
        || is_agy_chat_id(id);
    if is_agy {
        obj.insert("hookControlled".into(), Value::Bool(true));
        obj.insert("client".into(), Value::String("antigravity".into()));
        obj.insert("isCli".into(), Value::Bool(false));
        return Value::Object(obj);
    }
    let needs_desktop = obj.get("desktopSessionId").and_then(Value::as_str).unwrap_or("").is_empty()
        || obj.get("label").and_then(Value::as_str).unwrap_or("").is_empty();
    if needs_desktop {
        if let Some((desktop_id, title, cwd)) = find_claude_desktop_session(id) {
            if !desktop_id.is_empty() {
                obj.insert("desktopSessionId".into(), Value::String(desktop_id));
            }
            if obj.get("label").and_then(Value::as_str).unwrap_or("").is_empty() && !title.is_empty() {
                obj.insert("label".into(), Value::String(title));
            }
            if obj.get("cwd").and_then(Value::as_str).unwrap_or("").is_empty() && !cwd.is_empty() {
                obj.insert("cwd".into(), Value::String(cwd));
            }
            obj.entry("isCli".to_string()).or_insert(Value::Bool(false));
            if obj.get("client").and_then(Value::as_str).unwrap_or("").is_empty() {
                obj.insert("client".into(), Value::String("claude-desktop".into()));
            }
        }
    }
    let needs_tr = !obj.contains_key("isCli")
        || obj.get("cwd").and_then(Value::as_str).unwrap_or("").is_empty()
        || obj.get("client").and_then(Value::as_str).unwrap_or("").is_empty();
    if needs_tr {
        if let Some((ep, cwd, tp)) = find_claude_transcript_meta(id) {
            if obj.get("cwd").and_then(Value::as_str).unwrap_or("").is_empty() && !cwd.is_empty() {
                obj.insert("cwd".into(), Value::String(cwd));
            }
            if obj.get("transcriptPath").and_then(Value::as_str).unwrap_or("").is_empty() && !tp.is_empty() {
                obj.insert("transcriptPath".into(), Value::String(tp));
            }
            if !obj.contains_key("isCli") && !ep.is_empty() {
                obj.insert("isCli".into(), Value::Bool(ep == "cli"));
            }
            if obj.get("client").and_then(Value::as_str).unwrap_or("").is_empty() && !ep.is_empty() {
                obj.insert("client".into(), Value::String(ep));
            }
        }
    }
    obj.entry("isCli".to_string()).or_insert(Value::Bool(false));
    Value::Object(obj)
}

fn load_saved_chats_file(dir: &Path) -> HashMap<String, Value> {
    let p = dir.join("saved-chats.json");
    let Ok(raw) = fs::read_to_string(&p) else { return HashMap::new() };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else { return HashMap::new() };
    map.into_iter().collect()
}

fn save_saved_chats_file(dir: &Path, saved: &HashMap<String, Value>) {
    let mut map = serde_json::Map::new();
    for (k, v) in saved {
        map.insert(k.clone(), v.clone());
    }
    let _ = fs::write(dir.join("saved-chats.json"), Value::Object(map).to_string());
}

impl Server {
    fn token_ok(&self, given: Option<&str>) -> bool {
        same_secret(given.unwrap_or("").as_bytes(), self.token.as_bytes())
    }

    fn load_models(&self, refresh: bool) -> Value {
        let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
        if !refresh && !home.is_empty() {
            let cache = PathBuf::from(&home).join(".agent-flow").join("models-cache.json");
            if let Ok(raw) = fs::read_to_string(&cache) {
                if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&raw) {
                    if !arr.is_empty() {
                        return Value::Array(arr);
                    }
                }
            }
        }
        let script = self.dir.parent().unwrap_or(&self.dir).join("cli").join("run-local.mjs");
        if script.exists() {
            let mut cmd = Command::new("node");
            cmd.arg(&script).arg("--models").arg("--json");
            if refresh {
                cmd.arg("--refresh");
            }
            #[cfg(windows)]
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
            if let Ok(out) = cmd.output() {
                if let Ok(Value::Array(arr)) = serde_json::from_slice::<Value>(&out.stdout) {
                    return Value::Array(arr);
                }
            }
        }
        Value::Array(Vec::new())
    }

    /// The live sessions, after dropping those that stopped checking in.
    fn live_sessions(shared: &mut Shared) -> Vec<Value> {
        let now = now_ms();
        shared.sessions.retain(|_, s| now.saturating_sub(s.seen) <= SESSION_GONE_MS);
        let mut list: Vec<&Session> = shared.sessions.values().collect();
        list.sort_by(|a, b| b.active.partial_cmp(&a.active).unwrap_or(std::cmp::Ordering::Equal).then(a.id.cmp(&b.id)));
        list.iter()
            .map(|s| json!({
                "id": s.id,
                "label": s.label,
                "model": s.model,
                "cwd": s.cwd,
                "active": s.active,
                "claimed": s.claimed,
                "hookControlled": s.hook_controlled,
                "isCli": s.is_cli.unwrap_or(false),
                "client": s.client,
                "uiBridge": s.ui_bridge_seen > 0 && now.saturating_sub(s.ui_bridge_seen) <= 8_000,
            }))
            .collect()
    }

    fn with_sessions(shared: &mut Shared) -> Value {
        match shared.state.clone() {
            Some(Value::Object(mut state)) => {
                state.insert("sessions".into(), Value::Array(Self::live_sessions(shared)));
                let mut merged_saved = serde_json::Map::new();
                if let Some(Value::Object(from_mod)) = state.get("savedChats") {
                    for (id, meta) in from_mod {
                        if let Some(existing) = shared.saved_chats.get(id) {
                            merged_saved.insert(id.clone(), existing.clone());
                        } else {
                            let c_at = meta.get("claimed").and_then(Value::as_f64).unwrap_or(0.0);
                            let enriched = enrich_saved_chat(id, Some(meta.clone()), c_at);
                            shared.saved_chats.insert(id.clone(), enriched.clone());
                            merged_saved.insert(id.clone(), enriched);
                        }
                    }
                }
                if let Some(Value::Object(chats_map)) = state.get("chats") {
                    for (id, val) in chats_map {
                        let c_at = val.as_f64().unwrap_or(0.0);
                        if c_at <= 0.0 {
                            continue;
                        }
                        if let Some(existing) = shared.saved_chats.get(id) {
                            merged_saved.insert(id.clone(), existing.clone());
                        } else {
                            let enriched = enrich_saved_chat(id, None, c_at);
                            shared.saved_chats.insert(id.clone(), enriched.clone());
                            merged_saved.insert(id.clone(), enriched);
                        }
                    }
                }
                for (id, meta) in &shared.saved_chats {
                    if !merged_saved.contains_key(id) {
                        merged_saved.insert(id.clone(), meta.clone());
                    }
                }
                state.insert("savedChats".into(), Value::Object(merged_saved));
                if let Some(Value::Object(convo)) = state.get_mut("convo") {
                    let chat = convo.get("chat").and_then(Value::as_str).unwrap_or("").to_string();
                    let empty_items = convo.get("items").and_then(Value::as_array).map(|a| a.is_empty()).unwrap_or(true);
                    if !chat.is_empty() && empty_items {
                        if let Some(path) = resolve_agy_transcript(shared, &chat) {
                            let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                            shared.watched_transcript = (chat.clone(), size);
                            let items = read_agy_transcript(&path);
                            if !items.is_empty() {
                                convo.insert("items".into(), Value::Array(items));
                                convo.insert("note".into(), Value::String(String::new()));
                            }
                        } else if let Some(ext) = shared.ext_convos.get(&chat) {
                            if !ext.is_empty() {
                                convo.insert("items".into(), Value::Array(ext.clone()));
                                convo.insert("note".into(), Value::String(String::new()));
                            }
                        } else if convo.get("note").and_then(Value::as_str) == Some("This chat's messages aren't on this computer.") {
                            convo.insert("note".into(), Value::String("Messages sent through Agent Flow to this chat appear here.".into()));
                        }
                    } else if !chat.is_empty() {
                        if let Some(ext) = shared.ext_convos.get(&chat) {
                            if !ext.is_empty() {
                                if let Some(Value::Array(items)) = convo.get_mut("items") {
                                    let last_ts = items
                                        .iter()
                                        .filter_map(|it| it.get("at").and_then(Value::as_u64))
                                        .max()
                                        .unwrap_or(0);
                                    for item in ext {
                                        let ts = item.get("at").and_then(Value::as_u64).unwrap_or(0);
                                        if ts > last_ts {
                                            let k = item.get("kind").and_then(Value::as_str).unwrap_or("");
                                            let t = item.get("text").and_then(Value::as_str).unwrap_or("").trim();
                                            let dup = items.iter().rev().take(4).any(|prev| {
                                                prev.get("kind").and_then(Value::as_str).unwrap_or("") == k
                                                    && prev.get("text").and_then(Value::as_str).unwrap_or("").trim() == t
                                            });
                                            if !dup {
                                                items.push(item.clone());
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                Value::Object(state)
            }
            Some(other) => other,
            None => Value::Null,
        }
    }

    fn broadcast(&self, shared: &mut Shared) {
        let data = format!("data: {}\n\n", Self::with_sessions(shared));
        shared.clients.retain_mut(|c| c.write_all(data.as_bytes()).and_then(|_| c.flush()).is_ok());
    }

    fn handle(self: &Arc<Self>, mut stream: TcpStream, port: u16) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
        let Some(req) = read_request(&mut stream) else { return };
        // Only this machine, by this server's own name: no DNS rebinding.
        let host = req.headers.get("host").cloned().unwrap_or_default();
        if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
            return send(&mut stream, 403, b"bad host", "text/plain; charset=utf-8");
        }
        if let Some(origin) = req.headers.get("origin") {
            if *origin != format!("http://{host}") {
                return send(&mut stream, 403, b"bad origin", "text/plain; charset=utf-8");
            }
        }
        if req.body.len() > body_limit(&req.path) {
            return send(&mut stream, 413, b"too large", "text/plain; charset=utf-8");
        }
        let header_token = req.headers.get("x-flow-token").map(String::as_str);
        let query_token = query_param(&req.query, "t");
        let plain = "text/plain; charset=utf-8";

        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/") => {
                let html = fs::read(self.dir.join("editor.html")).unwrap_or_default();
                let head = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncache-control: no-store\r\nx-content-type-options: nosniff\r\nreferrer-policy: no-referrer\r\nx-frame-options: DENY\r\ncontent-security-policy: {CSP}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    html.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&html);
            }
            ("GET", "/api/events") => {
                if !self.token_ok(query_token.as_deref()) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                let _ = stream.set_read_timeout(None);
                let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-store\r\nconnection: keep-alive\r\n\r\nretry: 1500\n\n";
                if stream.write_all(head.as_bytes()).is_err() {
                    return;
                }
                let mut shared = self.shared.lock().unwrap();
                if shared.state.is_some() {
                    let data = format!("data: {}\n\n", Self::with_sessions(&mut shared));
                    if stream.write_all(data.as_bytes()).is_err() {
                        return;
                    }
                }
                shared.clients.push(stream);
            }
            ("GET", "/api/health") => {
                send_json(&mut stream, &json!({ "ok": true, "standalone": false }));
            }
            ("GET", "/api/models") => {
                if !self.token_ok(header_token.or(query_token.as_deref())) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                let refresh = query_param(&req.query, "refresh").as_deref() == Some("1");
                let models = self.load_models(refresh);
                send_json(&mut stream, &json!({ "ok": true, "models": models }));
            }
            ("GET", "/api/agy-patch") => {
                if !self.token_ok(header_token) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                send_json(&mut stream, &self.agy_patch("status"));
            }
            ("GET", "/api/state") => {
                if !self.token_ok(header_token.or(query_token.as_deref())) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                let state = Self::with_sessions(&mut self.shared.lock().unwrap());
                send_json(&mut stream, &json!({ "ok": true, "state": state }));
            }
            ("POST", "/api/upload") => {
                if !self.token_ok(header_token) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                let name = query_param(&req.query, "name").unwrap_or_default();
                match save_upload(&name, &req.body) {
                    Ok(path) => send_json(&mut stream, &json!({ "ok": true, "path": path.to_string_lossy() })),
                    Err(err) => send(&mut stream, 500, err.to_string().as_bytes(), plain),
                }
            }
            // Voice dictation: the recording goes to the local Whisper worker.
            ("POST", "/api/dictate") => {
                if !self.token_ok(header_token) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                self.dictate(&mut stream, &req);
            }
            // A session with newer agent-flow code asks this server to step aside.
            ("POST", "/api/quit") => {
                if !self.token_ok(header_token) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                send(&mut stream, 204, b"", plain);
                thread::spawn(|| {
                    thread::sleep(Duration::from_millis(50));
                    std::process::exit(0);
                });
            }
            ("POST", path @ ("/api/hello" | "/api/deliver" | "/api/progress" | "/api/op" | "/api/state" | "/api/agy" | "/api/agy-patch")) => {
                if !self.token_ok(header_token) {
                    return send(&mut stream, 401, b"bad token", plain);
                }
                let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
                    return send(&mut stream, 400, b"bad body", plain);
                };
                self.post(&mut stream, path, body);
            }
            _ => send(&mut stream, 404, b"not found", plain),
        }
    }

    /// POST /api/dictate: query warm=1 | final=1|0 | lang, headers x-dictate-prompt and
    /// x-dictate-words (URI-encoded, decoded by the worker), body PCM s16le mono 16 kHz.
    fn dictate(&self, stream: &mut TcpStream, req: &Request) {
        let python = dictation_python();
        // symlink_metadata: Store Python's python.exe is an app execution alias that metadata() can't follow.
        if python.is_absolute() && fs::symlink_metadata(&python).is_err() {
            return send_status_json(stream, 503, &self.dictate_setup());
        }
        let warm = query_param(&req.query, "warm").as_deref() == Some("1");
        let final_pass = query_param(&req.query, "final").as_deref() != Some("0");
        let lang: String = query_param(&req.query, "lang")
            .unwrap_or_default()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(12)
            .collect();
        let target = format!("/transcribe?warm={}&final={}&lang={lang}", u8::from(warm), u8::from(final_pass));
        let header = |name: &str, max: usize| -> String {
            req.headers.get(name).map(|v| v.chars().filter(|c| (' '..='~').contains(c)).take(max).collect()).unwrap_or_default()
        };
        let (prompt, words) = (header("x-dictate-prompt", 24_000), header("x-dictate-words", 12_000));
        let mut reply = Forwarded::NoConnect;
        let mut failed: Option<u16> = None;
        for _ in 0..2 {
            let (port, key) = match self.dictation_worker(failed) {
                Ok(found) => found,
                Err(err) => return send_status_json(stream, 502, &json!({ "ok": false, "error": err })),
            };
            reply = dictate_forward(port, &key, &target, &prompt, &words, &req.body);
            // It left (idle) just as this came in: start another, once.
            if !matches!(reply, Forwarded::NoConnect) {
                break;
            }
            failed = Some(port);
        }
        match reply {
            Forwarded::Reply(status, body) => {
                let parsed = serde_json::from_slice::<Value>(&body).ok();
                match (status, parsed) {
                    (200, Some(value)) if value.is_object() => send_status_json(stream, 200, &value),
                    // Installed only in part (no packages or no model): the same fix, so the same notice.
                    (503, Some(value)) if value.get("setup") == Some(&Value::Bool(true)) => send_status_json(stream, 503, &self.dictate_setup()),
                    (status, parsed) => {
                        let error = parsed
                            .as_ref()
                            .and_then(|v| v.get("error"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("The dictation worker answered {status}"));
                        send_status_json(stream, 502, &json!({ "ok": false, "error": error }))
                    }
                }
            }
            Forwarded::Failed(error) => send_status_json(stream, 502, &json!({ "ok": false, "error": error })),
            Forwarded::NoConnect => send_status_json(stream, 502, &json!({ "ok": false, "error": "The dictation worker isn't answering" })),
        }
    }

    /// The page shows this as its notice when the mic is clicked before the install.
    fn dictate_setup(&self) -> Value {
        let cli = self.dir.parent().unwrap_or(&self.dir).join("cli").join("af.mjs");
        let error = format!(
            "Dictation needs a one-time install (about 3 GB, runs on this computer). In a terminal: node \"{}\" dictation setup",
            cli.display()
        );
        json!({ "ok": false, "setup": true, "error": error })
    }

    /// The running worker's port and key, starting it when there is none or it has
    /// gone. `failed` is the port that just refused a request: only that worker is
    /// replaced, so two requests retrying at once don't replace each other's new one.
    fn dictation_worker(&self, failed: Option<u16>) -> Result<(u16, String), String> {
        let mut slot = self.dictation.lock().unwrap();
        if let Some(w) = slot.as_mut() {
            if failed != Some(w.port) && matches!(w.child.try_wait(), Ok(None)) {
                return Ok((w.port, w.key.clone()));
            }
            let _ = w.child.kill();
            let _ = w.child.wait();
            *slot = None;
        }
        let w = start_dictation(&self.dir.join("dictate.py"))?;
        let found = (w.port, w.key.clone());
        *slot = Some(w);
        Ok(found)
    }

    /// The "Patch Antigravity" setting: cli/agy-patch.mjs does the work and answers as JSON.
    fn agy_patch(&self, action: &str) -> Value {
        let script = self.dir.parent().unwrap_or(&self.dir).join("cli").join("agy-patch.mjs");
        let mut cmd = Command::new("node");
        cmd.arg(&script).arg(action).stdin(std::process::Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd.output()
            .ok()
            .and_then(|out| serde_json::from_slice::<Value>(&out.stdout).ok())
            .unwrap_or_else(|| json!({ "ok": false, "error": "Couldn't run the patch script (is Node on PATH?)." }))
    }

    fn post(self: &Arc<Self>, stream: &mut TcpStream, path: &str, body: Value) {
        let plain = "text/plain; charset=utf-8";
        match path {
            "/api/hello" => {
                let id = text(body.get("id"), 200);
                if id.is_empty() {
                    return send(stream, 400, b"no id", plain);
                }
                let mut shared = self.shared.lock().unwrap();
                let prev_tp = shared.sessions.get(&id).map(|s| s.transcript_path.clone()).unwrap_or_default();
                let prev_hc = shared.sessions.get(&id).map(|s| s.hook_controlled).unwrap_or(false);
                let prev_ub = shared.sessions.get(&id).map(|s| s.ui_bridge_seen).unwrap_or(0);
                let prev_cli = shared.sessions.get(&id).and_then(|s| s.is_cli);
                let prev_client = shared.sessions.get(&id).map(|s| s.client.clone()).unwrap_or_default();
                let given_tp = text(body.get("transcriptPath"), 500);
                let given_client = text(body.get("client"), 40);
                let ts_now = now_ms();
                let now = Session {
                    id: id.clone(),
                    label: text(body.get("label"), 160),
                    model: text(body.get("model"), 80),
                    cwd: text(body.get("cwd"), 400),
                    transcript_path: if given_tp.is_empty() { prev_tp } else { given_tp },
                    hook_controlled: body.get("hookControlled") == Some(&Value::Bool(true)) || prev_hc,
                    is_cli: body.get("isCli").and_then(Value::as_bool).or(prev_cli),
                    client: if given_client.is_empty() { prev_client } else { given_client },
                    ui_bridge_seen: if body.get("uiBridge") == Some(&Value::Bool(true)) { ts_now } else { prev_ub },
                    active: body.get("active").and_then(Value::as_f64).unwrap_or(0.0),
                    claimed: body.get("claimed").and_then(Value::as_f64).unwrap_or(0.0),
                    seen: ts_now,
                };
                let state_claimed = shared
                    .state
                    .as_ref()
                    .and_then(|st| st.get("chats"))
                    .and_then(|c| c.get(&id))
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                let eff_claimed = now.claimed.max(state_claimed);
                if eff_claimed > 0.0 {
                    let prev_saved = shared.saved_chats.get(&id).cloned();
                    let mut obj = match prev_saved {
                        Some(Value::Object(m)) => m,
                        _ => serde_json::Map::new(),
                    };
                    obj.insert("id".into(), Value::String(id.clone()));
                    if !now.label.is_empty() {
                        obj.insert("label".into(), Value::String(now.label.clone()));
                    }
                    if !now.model.is_empty() {
                        obj.insert("model".into(), Value::String(now.model.clone()));
                    }
                    if !now.cwd.is_empty() {
                        obj.insert("cwd".into(), Value::String(now.cwd.clone()));
                    }
                    if !now.transcript_path.is_empty() {
                        obj.insert("transcriptPath".into(), Value::String(now.transcript_path.clone()));
                    }
                    if now.hook_controlled {
                        obj.insert("hookControlled".into(), Value::Bool(true));
                    }
                    if let Some(cli) = now.is_cli {
                        obj.insert("isCli".into(), Value::Bool(cli));
                    }
                    if !now.client.is_empty() {
                        obj.insert("client".into(), Value::String(now.client.clone()));
                    }
                    obj.insert("claimed".into(), json!(eff_claimed));
                    let enriched = enrich_saved_chat(&id, Some(Value::Object(obj)), eff_claimed);
                    if shared.saved_chats.get(&id) != Some(&enriched) {
                        shared.saved_chats.insert(id.clone(), enriched);
                        save_saved_chats_file(&self.dir, &shared.saved_chats);
                    }
                }
                let changed = match shared.sessions.get(&id) {
                    Some(b) => {
                        b.label != now.label
                            || b.model != now.model
                            || b.active != now.active
                            || b.claimed != now.claimed
                            || b.hook_controlled != now.hook_controlled
                            || b.is_cli != now.is_cli
                            || b.client != now.client
                    }
                    None => true,
                };
                shared.sessions.insert(id.clone(), now);
                if changed && shared.state.is_some() {
                    self.broadcast(&mut shared);
                }
                let peek = body.get("peek") == Some(&Value::Bool(true));
                let waiting = if peek { Vec::new() } else { shared.inbox.remove(&id).unwrap_or_default() };
                drop(shared);
                send_json(stream, &json!({ "ok": true, "runs": waiting, "version": self.version, "host": self.host }));
            }
            "/api/deliver" => {
                let to = text(body.get("to"), 200);
                if to.is_empty() {
                    return send(stream, 400, b"no session", plain);
                }
                let task_text = text(body.get("task"), 8000);
                let mut shared = self.shared.lock().unwrap();
                let held = shared.inbox.entry(to.clone()).or_default();
                held.push(json!({
                    "task": task_text,
                    "text": text(body.get("text"), 200_000),
                    "model": text(body.get("model"), 80),
                    "effort": text(body.get("effort"), 10),
                    "flow": body.get("flow").cloned().unwrap_or(Value::Null),
                    // A message from the editor's message panel, typed into the chat as it is.
                    "plain": body.get("plain") == Some(&Value::Bool(true)),
                }));
                let extra = held.len().saturating_sub(5);
                held.drain(..extra);
                if !task_text.trim().is_empty() {
                    let log = shared.ext_convos.entry(to.clone()).or_default();
                    log.push(json!({ "kind": "user", "at": now_ms(), "text": task_text.trim(), "images": 0 }));
                    if log.len() > 200 {
                        let drop_n = log.len() - 200;
                        log.drain(..drop_n);
                    }
                    if shared.state.is_some() {
                        self.broadcast(&mut shared);
                    }
                }
                let is_live = shared.sessions.contains_key(&to);
                drop(shared);
                send_json(stream, &json!({ "ok": true, "isLive": is_live }));
            }
            "/api/progress" => {
                emit(&json!({ "type": "op", "op": {
                    "op": "progress",
                    "from": text(body.get("from"), 200),
                    "step": text(body.get("step"), 200),
                    "status": text(body.get("status"), 20),
                    "note": text(body.get("note"), 500),
                }}));
                send(stream, 204, b"", plain);
            }
            "/api/agy-patch" => {
                let Some(on) = body.get("on").and_then(Value::as_bool) else {
                    return send(stream, 400, b"missing on", plain);
                };
                return send_json(stream, &self.agy_patch(if on { "on" } else { "off" }));
            }
            "/api/agy" => {
                let chat = text(body.get("chat"), 200);
                let msg = text(body.get("text"), 12_000);
                let workflow = body.get("workflow").and_then(Value::as_bool).unwrap_or(false);
                if chat.is_empty() || msg.trim().is_empty() {
                    return send(stream, 400, json!({ "ok": false, "error": "missing chat or text" }).to_string().as_bytes(), "application/json; charset=utf-8");
                }
                let is_agy_owner = {
                    let shared = self.shared.lock().unwrap();
                    let saved_client = shared.saved_chats.get(&chat)
                        .and_then(|v| v.get("client"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let live_client = shared.sessions.get(&chat)
                        .map(|s| s.client.as_str())
                        .unwrap_or("");
                    let client = if !saved_client.is_empty() { saved_client } else { live_client };
                    if !client.is_empty() {
                        client == "antigravity"
                    } else {
                        is_agy_chat_id(&chat)
                    }
                };
                if !is_agy_owner {
                    return send(stream, 409, json!({ "ok": false, "error": "not an antigravity chat" }).to_string().as_bytes(), "application/json; charset=utf-8");
                }
                let status = forward_to_agent(&chat, msg.trim(), workflow);
                if status == 409 {
                    return send(stream, 409, json!({ "ok": false, "error": "foreign session id" }).to_string().as_bytes(), "application/json; charset=utf-8");
                }
                return send_json(stream, &json!({ "ok": status == 200 }));
            }
            "/api/op" => {
                if let Some(op_obj) = body.get("op").and_then(Value::as_object) {
                    let op_name = op_obj.get("op").and_then(Value::as_str).unwrap_or("");
                    if op_name == "open-session" {
                        if op_obj.get("isCli") == Some(&Value::Bool(true)) {
                            return send_json(stream, &json!({ "ok": true, "launched": false, "skipped": true }));
                        }
                        let chat = text(op_obj.get("session"), 200);
                        let mut launched = false;
                        if !chat.is_empty() {
                            let saved = self.shared.lock().unwrap().saved_chats.get(&chat).cloned();
                            let saved_is_cli = saved.as_ref().and_then(|v| v.get("isCli")).and_then(Value::as_bool).unwrap_or(false);
                            if saved_is_cli {
                                return send_json(stream, &json!({ "ok": true, "launched": false, "skipped": true }));
                            }
                            let is_agy = op_obj.get("hookControlled") == Some(&Value::Bool(true))
                                || op_obj.get("client").and_then(Value::as_str) == Some("antigravity")
                                || saved.as_ref().and_then(|v| v.get("hookControlled")) == Some(&Value::Bool(true))
                                || is_agy_chat_id(&chat);
                            let given_client = text(op_obj.get("client"), 40);
                            let saved_client = saved
                                .as_ref()
                                .and_then(|v| v.get("client"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let client = if !given_client.is_empty() { given_client } else { saved_client };
                            let kind = if is_agy {
                                "antigravity"
                            } else if client == "codex" {
                                "codex"
                            } else if client == "dsh" || client == "deepseek" || chat.starts_with("deepseek:") || chat.starts_with("session-") {
                                "dsh"
                            } else if client == "opencode" {
                                "opencode"
                            } else if client == "zcode" {
                                "zcode"
                            } else if client == "cursor" {
                                "cursor"
                            } else if client == "claude-vscode" || client == "vscode" {
                                "vscode"
                            } else if client == "windsurf" {
                                "windsurf"
                            } else if client == "qoder" {
                                "qoder"
                            } else if client == "kiro" {
                                "kiro"
                            } else if client == "zed" {
                                "zed"
                            } else {
                                "claude"
                            };
                            let was_running = is_app_running(kind);
                            launched = !was_running;
                            let cwd = {
                                let g = text(op_obj.get("cwd"), 400);
                                if !g.is_empty() {
                                    g
                                } else {
                                    saved.as_ref().and_then(|v| v.get("cwd")).and_then(Value::as_str).unwrap_or("").to_string()
                                }
                            };
                            if kind == "claude" {
                                let unarchived_id = unarchive_claude_desktop_session(&chat).unwrap_or_default();
                                let given_desktop = text(op_obj.get("desktopSessionId"), 200);
                                let saved_desktop = saved
                                    .as_ref()
                                    .and_then(|v| v.get("desktopSessionId"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let desktop_id = if !unarchived_id.is_empty() {
                                    unarchived_id
                                } else if !given_desktop.is_empty() {
                                    given_desktop
                                } else {
                                    saved_desktop
                                };
                                open_desktop_app("claude", &chat, &desktop_id, &cwd);
                            } else {
                                open_desktop_app(kind, &chat, "", &cwd);
                            }
                        }
                        return send_json(stream, &json!({ "ok": true, "launched": launched }));
                    }
                    if op_name == "delete-chat" {
                        let chat = text(op_obj.get("session"), 200);
                        if !chat.is_empty() {
                            let mut shared = self.shared.lock().unwrap();
                            shared.sessions.remove(&chat);
                            if shared.saved_chats.remove(&chat).is_some() {
                                save_saved_chats_file(&self.dir, &shared.saved_chats);
                            }
                        }
                    }
                    if op_name == "ext-msg" {
                        let chat = text(op_obj.get("session"), 200);
                        let role = text(op_obj.get("role"), 20);
                        let msg = text(op_obj.get("text"), 12_000);
                        if !chat.is_empty() && !msg.trim().is_empty() {
                            let mut shared = self.shared.lock().unwrap();
                            let log = shared.ext_convos.entry(chat).or_default();
                            if role == "user" {
                                log.push(json!({ "kind": "user", "at": now_ms(), "text": msg.trim(), "images": 0 }));
                            } else {
                                log.push(json!({ "kind": "text", "at": now_ms(), "text": msg.trim() }));
                            }
                            if log.len() > 200 {
                                let drop_n = log.len() - 200;
                                log.drain(..drop_n);
                            }
                            if shared.state.is_some() {
                                self.broadcast(&mut shared);
                            }
                        }
                        return send(stream, 204, b"", plain);
                    }
                    if op_name == "say" {
                        let chat = text(op_obj.get("session"), 200);
                        let msg = text(op_obj.get("text"), 20_000);
                        // What the panel chose besides the text: attachments, and the agent it is for.
                        let say_files: Vec<String> = op_obj
                            .get("files")
                            .and_then(Value::as_array)
                            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).filter(|s| !s.is_empty()).take(20).collect())
                            .unwrap_or_default();
                        let say_to = op_obj
                            .get("to")
                            .and_then(|t| t.get("name"))
                            .and_then(Value::as_str)
                            .map(|s| s.chars().take(80).collect::<String>())
                            .unwrap_or_default();
                        let host_id = self.host.get("chat").and_then(Value::as_str).unwrap_or("");
                        let uuid_ok = chat.len() == 36
                            && chat.chars().enumerate().all(|(i, c)| match i {
                                8 | 13 | 18 | 23 => c == '-',
                                _ => c.is_ascii_hexdigit(),
                            });
                        if uuid_ok && (!msg.trim().is_empty() || !say_files.is_empty()) && chat != host_id {
                            let (is_live, client, cwd) = {
                                let shared = self.shared.lock().unwrap();
                                let live = shared.sessions.contains_key(&chat);
                                let saved = shared.saved_chats.get(&chat);
                                let client = saved
                                    .and_then(|v| v.get("client"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_lowercase();
                                let cwd = saved
                                    .and_then(|v| v.get("cwd"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                (live, client, cwd)
                            };
                            // An empty client counts as Claude only when a Claude Code transcript exists for the id.
                            let is_claude = client.contains("claude") || client == "cli" || client.starts_with("sdk") || (client.is_empty() && find_claude_transcript_meta(&chat).is_some());
                            if !is_live && is_claude && !is_agy_chat_id(&chat) {
                                let said = msg.trim().to_string();
                                let to_agent = !say_to.is_empty() && say_to != "Claude" && say_to != "Main agent";
                                let attached = if say_files.is_empty() {
                                    String::new()
                                } else {
                                    let list = say_files.iter().map(|f| format!("- {f}")).collect::<Vec<_>>().join("\n");
                                    format!("\n\nAttached files (open each with the Read tool, which shows images too):\n{list}")
                                };
                                // The prompt the chat gets, and the line the panel shows for it.
                                let trimmed = if to_agent {
                                    format!("@{say_to}: {said}{attached}\n\n(agent-flow: pass this message to {say_to} word for word, then show me its reply.)")
                                } else {
                                    format!("{said}{attached}")
                                };
                                let shown = if to_agent { format!("@{say_to}: {said}") } else { said.clone() };
                                {
                                    let mut shared = self.shared.lock().unwrap();
                                    let log = shared.ext_convos.entry(chat.clone()).or_default();
                                    log.push(json!({ "kind": "user", "at": now_ms(), "text": shown, "images": say_files.len() }));
                                    if log.len() > 200 {
                                        let drop_n = log.len() - 200;
                                        log.drain(..drop_n);
                                    }
                                    if shared.state.is_some() {
                                        self.broadcast(&mut shared);
                                    }
                                }
                                let srv = Arc::clone(self);
                                let chat_bg = chat.clone();
                                let prompt_bg = trimmed.clone();
                                thread::spawn(move || {
                                    let reply = run_claude_resume(&chat_bg, &prompt_bg, &cwd);
                                    let mut shared = srv.shared.lock().unwrap();
                                    let log = shared.ext_convos.entry(chat_bg).or_default();
                                    log.push(json!({ "kind": "text", "at": now_ms(), "text": reply }));
                                    if log.len() > 200 {
                                        let drop_n = log.len() - 200;
                                        log.drain(..drop_n);
                                    }
                                    if shared.state.is_some() {
                                        srv.broadcast(&mut shared);
                                    }
                                });
                                return send(stream, 204, b"", plain);
                            }
                        }
                    }
                    if op_name == "run" {
                        let typed = text(op_obj.get("task"), 20_000);
                        let files: Vec<String> = op_obj
                            .get("files")
                            .and_then(Value::as_array)
                            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).filter(|s| !s.is_empty()).take(20).collect())
                            .unwrap_or_default();
                        let task_body = if files.is_empty() {
                            typed.trim().to_string()
                        } else {
                            let list = files.iter().map(|f| format!("- {f}")).collect::<Vec<_>>().join("\n");
                            format!("{}\n\nAttached files (open each with the Read tool, which shows images too):\n{}", typed.trim(), list)
                        };
                        let host_id = self.host.get("chat").and_then(Value::as_str).unwrap_or("");
                        let first_target = op_obj
                            .get("targets")
                            .and_then(Value::as_array)
                            .and_then(|arr| arr.first())
                            .and_then(|v| v.get("id"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let uuid_ok = first_target.len() == 36
                            && first_target.chars().enumerate().all(|(i, c)| match i {
                                8 | 13 | 18 | 23 => c == '-',
                                _ => c.is_ascii_hexdigit(),
                            });
                        if uuid_ok && !task_body.is_empty() && first_target != host_id {
                            let (is_live, client, cwd) = {
                                let shared = self.shared.lock().unwrap();
                                let live = shared.sessions.contains_key(&first_target);
                                let saved = shared.saved_chats.get(&first_target);
                                let client = saved
                                    .and_then(|v| v.get("client"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_lowercase();
                                let cwd = saved
                                    .and_then(|v| v.get("cwd"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                (live, client, cwd)
                            };
                            // An empty client counts as Claude only when a Claude Code transcript exists for the id.
                            let is_claude = client.contains("claude") || client == "cli" || client.starts_with("sdk") || (client.is_empty() && find_claude_transcript_meta(&first_target).is_some());
                            if !is_live && is_claude && !is_agy_chat_id(&first_target) {
                                {
                                    let mut shared = self.shared.lock().unwrap();
                                    let log = shared.ext_convos.entry(first_target.clone()).or_default();
                                    log.push(json!({ "kind": "user", "at": now_ms(), "text": typed.trim(), "images": files.len() }));
                                    if log.len() > 200 {
                                        let drop_n = log.len() - 200;
                                        log.drain(..drop_n);
                                    }
                                    if shared.state.is_some() {
                                        self.broadcast(&mut shared);
                                    }
                                }
                                let srv = Arc::clone(self);
                                let chat_bg = first_target.clone();
                                let prompt_bg = task_body.clone();
                                thread::spawn(move || {
                                    let reply = run_claude_resume(&chat_bg, &prompt_bg, &cwd);
                                    let mut shared = srv.shared.lock().unwrap();
                                    let log = shared.ext_convos.entry(chat_bg).or_default();
                                    log.push(json!({ "kind": "text", "at": now_ms(), "text": reply }));
                                    if log.len() > 200 {
                                        let drop_n = log.len() - 200;
                                        log.drain(..drop_n);
                                    }
                                    if shared.state.is_some() {
                                        srv.broadcast(&mut shared);
                                    }
                                });
                                return send(stream, 204, b"", plain);
                            }
                        }
                    }
                }
                let seq = self.shared.lock().unwrap().state_seq;
                emit(&json!({ "type": "op", "op": body.get("op").cloned().unwrap_or(Value::Null), "rev": body.get("rev").cloned().unwrap_or(Value::Null) }));
                if body.get("wait") == Some(&Value::Bool(true)) {
                    // Answer with the state the op led to, or what there is after a moment.
                    let shared = self.shared.lock().unwrap();
                    let (mut shared, _) = self.pushed.wait_timeout_while(shared, OP_WAIT, |s| s.state_seq == seq).unwrap();
                    let state = Self::with_sessions(&mut shared);
                    drop(shared);
                    return send_json(stream, &json!({ "ok": true, "state": state }));
                }
                send(stream, 204, b"", plain);
            }
            _ => {
                // POST /api/state: the mod's new state, for every open page.
                *self.last_push.lock().unwrap() = Instant::now();
                if let Some(state) = body.get("state") {
                    let mut shared = self.shared.lock().unwrap();
                    shared.state = Some(state.clone());
                    shared.state_seq += 1;
                    self.broadcast(&mut shared);
                    self.pushed.notify_all();
                }
                send(stream, 204, b"", plain);
            }
        }
    }
}

/// The port the editor link names: wait for it a moment before taking another,
/// since the server this one replaces may still be letting it go.
fn bind(first: u16) -> Result<(TcpListener, u16), String> {
    let mut last = String::new();
    for offset in 0..PORT_TRIES {
        let port = first.saturating_add(offset);
        let tries = if offset == 0 { SAME_PORT_RETRIES + 1 } else { 1 };
        for attempt in 0..tries {
            match TcpListener::bind(("127.0.0.1", port)) {
                Ok(listener) => return Ok((listener, port)),
                Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
                    last = err.to_string();
                    if attempt + 1 < tries {
                        thread::sleep(SAME_PORT_WAIT);
                    }
                }
                Err(err) => return Err(err.to_string()),
            }
        }
    }
    Err(last)
}

fn main() {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let config: Value = serde_json::from_str(&input).unwrap_or(Value::Null);
    let token = text(config.get("token"), 200);
    if token.len() < 16 {
        emit(&json!({ "type": "error", "message": "no token" }));
        std::process::exit(1);
    }
    // Where editor.html and live.json live: the mod says, else beside this program.
    let dir = match config.get("dir").and_then(Value::as_str) {
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => std::env::current_exe()
            .ok()
            .and_then(|exe| Some(exe.parent()?.parent()?.parent()?.join("server")))
            .unwrap_or_else(|| PathBuf::from(".")),
    };
    let mut initial_shared = Shared::default();
    initial_shared.saved_chats = load_saved_chats_file(&dir);
    let server = Arc::new(Server {
        token: token.clone(),
        // Which agent-flow code started this server: a session with newer code takes over.
        version: config.get("version").and_then(Value::as_f64).unwrap_or(0.0),
        host: config.get("host").cloned().unwrap_or(Value::Null),
        dir: dir.clone(),
        shared: Mutex::new(initial_shared),
        pushed: Condvar::new(),
        last_push: Mutex::new(Instant::now()),
        dictation: Mutex::new(None),
    });

    let wanted = config.get("port").and_then(Value::as_u64).filter(|p| *p > 0 && *p < 65_536).unwrap_or(4747) as u16;
    let (listener, port) = match bind(wanted) {
        Ok(bound) => bound,
        Err(message) => {
            emit(&json!({ "type": "error", "message": message }));
            std::process::exit(1);
        }
    };
    let _ = fs::write(dir.join("live.json"), json!({ "port": port, "token": token, "pid": std::process::id() }).to_string());
    emit(&json!({ "type": "listening", "port": port }));

    // A session that stopped checking in leaves the page's list, and an open
    // Antigravity transcript refreshes live when new lines arrive.
    let watcher = server.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(3));
        let mut shared = watcher.shared.lock().unwrap();
        let listed = shared.sessions.len();
        let mut dirty = Server::live_sessions(&mut shared).len() != listed;
        if !dirty {
            if let Some(chat) = shared
                .state
                .as_ref()
                .and_then(|st| st.get("convo"))
                .and_then(|c| c.get("chat"))
                .and_then(Value::as_str)
                .map(str::to_string)
            {
                if let Some(path) = resolve_agy_transcript(&shared, &chat) {
                    let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                    if shared.watched_transcript.0 != chat || shared.watched_transcript.1 != size {
                        dirty = true;
                    }
                }
            }
        }
        if dirty && shared.state.is_some() {
            watcher.broadcast(&mut shared);
        }
    });
    // Keep event streams open through proxies, and leave once the session has gone.
    let pinger = server.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(15));
        {
            let mut shared = pinger.shared.lock().unwrap();
            shared.clients.retain_mut(|c| c.write_all(b": ping\n\n").and_then(|_| c.flush()).is_ok());
        }
        if pinger.last_push.lock().unwrap().elapsed() > IDLE_EXIT {
            std::process::exit(0);
        }
    });

    for stream in listener.incoming().flatten() {
        let server = server.clone();
        thread::spawn(move || server.handle(stream, port));
    }
}

/// Run `claude --resume <chat> -p <prompt>` using temp files for stdout/stderr
/// instead of pipes so `child.wait()` returns the instant `claude` exits even
/// if background MCP/plugin children inherit file handles.
fn run_claude_resume(chat: &str, prompt: &str, cwd: &str) -> String {
    let bin = std::env::var("USERPROFILE")
        .ok()
        .map(|h| PathBuf::from(h).join(".local").join("bin").join("claude.exe"))
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "claude".to_string());
    // Unique per call: two resumes in the same millisecond must not share files.
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let stamp = format!("{}-{}-{}", std::process::id(), now_ms(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let tmp = std::env::temp_dir();
    let out_path = tmp.join(format!("af-claude-out-{stamp}.txt"));
    let err_path = tmp.join(format!("af-claude-err-{stamp}.txt"));
    let Ok(out_file) = fs::File::create(&out_path) else {
        return "Couldn't create temp output file for claude".to_string();
    };
    let Ok(err_file) = fs::File::create(&err_path) else {
        let _ = fs::remove_file(&out_path);
        return "Couldn't create temp error file for claude".to_string();
    };
    let mut cmd = std::process::Command::new(&bin);
    cmd.args(["--resume", chat, "-p", "--", prompt]);
    cmd.env_remove("CLAUDECODE");
    cmd.env_remove("CLAUDE_CODE_ENTRYPOINT");
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::from(out_file));
    cmd.stderr(std::process::Stdio::from(err_file));
    if !cwd.is_empty() && std::path::Path::new(cwd).is_dir() {
        cmd.current_dir(cwd);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let res = match cmd.spawn() {
        Ok(mut child) => {
            let _ = child.wait();
            let s = fs::read_to_string(&out_path).unwrap_or_default().trim().to_string();
            if !s.is_empty() {
                s
            } else {
                let e = fs::read_to_string(&err_path).unwrap_or_default().trim().to_string();
                if !e.is_empty() { e } else { "(no reply)".to_string() }
            }
        }
        Err(e) => format!("Couldn't run claude --resume: {e}"),
    };
    let _ = fs::remove_file(&out_path);
    let _ = fs::remove_file(&err_path);
    res
}

/// agy-inject: hand a dock submission straight to the Antigravity conversation
/// (loopback HTTP, no browser CORS involved). Returns HTTP status (200 on ok,
/// 409 on foreign session id, 503 when bridge is unreachable).
fn forward_to_agent(chat: &str, text: &str, workflow: bool) -> u16 {
    use std::io::{Read, Write};
    use std::net::{TcpStream, ToSocketAddrs};
    use std::time::Duration;

    let safe_chat: String = chat.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    if safe_chat.is_empty() {
        return 400;
    }
    let payload = serde_json::json!({ "prompt": text, "workflow": workflow }).to_string();
    let req = format!(
        "POST /session/{}/prompt HTTP/1.1\r\nHost: 127.0.0.1:9334\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        safe_chat,
        payload.len(),
        payload
    );
    let addr = match ("127.0.0.1", 9334u16).to_socket_addrs() {
        Ok(mut it) => match it.next() {
            Some(a) => a,
            None => return 503,
        },
        Err(_) => return 503,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(600)) {
        Ok(s) => s,
        Err(_) => return 503,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(20)));
    if stream.write_all(req.as_bytes()).is_err() {
        return 503;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    if buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200") {
        200
    } else if buf.starts_with("HTTP/1.1 409") || buf.starts_with("HTTP/1.0 409") {
        409
    } else {
        503
    }
}
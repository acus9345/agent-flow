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
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde_json::{json, Value};

const MAX_BODY: usize = 1_000_000;
// A file the page attaches to a run: saved under the temp folder for the run's agent to read.
const MAX_UPLOAD: usize = 25_000_000;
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
    inbox: HashMap<String, Vec<Value>>,
    ext_convos: HashMap<String, Vec<Value>>,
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
    if target.starts_with("/api/upload") { MAX_UPLOAD } else { MAX_BODY }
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
            .map(|s| json!({ "id": s.id, "label": s.label, "model": s.model, "cwd": s.cwd, "active": s.active, "claimed": s.claimed }))
            .collect()
    }

    fn with_sessions(shared: &mut Shared) -> Value {
        match shared.state.clone() {
            Some(Value::Object(mut state)) => {
                state.insert("sessions".into(), Value::Array(Self::live_sessions(shared)));
                if let Some(Value::Object(convo)) = state.get_mut("convo") {
                    let chat = convo.get("chat").and_then(Value::as_str).unwrap_or("").to_string();
                    let empty_items = convo.get("items").and_then(Value::as_array).map(|a| a.is_empty()).unwrap_or(true);
                    if !chat.is_empty() && empty_items {
                        if let Some(ext) = shared.ext_convos.get(&chat) {
                            if !ext.is_empty() {
                                convo.insert("items".into(), Value::Array(ext.clone()));
                                convo.insert("note".into(), Value::String(String::new()));
                            }
                        } else if convo.get("note").and_then(Value::as_str) == Some("This chat's messages aren't on this computer.") {
                            convo.insert("note".into(), Value::String("Messages sent through Agent Flow to this chat appear here.".into()));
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
            ("POST", path @ ("/api/hello" | "/api/deliver" | "/api/progress" | "/api/op" | "/api/state")) => {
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

    fn post(&self, stream: &mut TcpStream, path: &str, body: Value) {
        let plain = "text/plain; charset=utf-8";
        match path {
            "/api/hello" => {
                let id = text(body.get("id"), 200);
                if id.is_empty() {
                    return send(stream, 400, b"no id", plain);
                }
                let now = Session {
                    id: id.clone(),
                    label: text(body.get("label"), 160),
                    model: text(body.get("model"), 80),
                    cwd: text(body.get("cwd"), 400),
                    active: body.get("active").and_then(Value::as_f64).unwrap_or(0.0),
                    claimed: body.get("claimed").and_then(Value::as_f64).unwrap_or(0.0),
                    seen: now_ms(),
                };
                let mut shared = self.shared.lock().unwrap();
                let changed = match shared.sessions.get(&id) {
                    Some(b) => b.label != now.label || b.model != now.model || b.active != now.active || b.claimed != now.claimed,
                    None => true,
                };
                shared.sessions.insert(id.clone(), now);
                if changed && shared.state.is_some() {
                    self.broadcast(&mut shared);
                }
                let waiting = shared.inbox.remove(&id).unwrap_or_default();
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
            "/api/op" => {
                if let Some(op_obj) = body.get("op").and_then(Value::as_object) {
                    if op_obj.get("op").and_then(Value::as_str) == Some("ext-msg") {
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
    let server = Arc::new(Server {
        token: token.clone(),
        // Which agent-flow code started this server: a session with newer code takes over.
        version: config.get("version").and_then(Value::as_f64).unwrap_or(0.0),
        host: config.get("host").cloned().unwrap_or(Value::Null),
        dir: dir.clone(),
        shared: Mutex::new(Shared::default()),
        pushed: Condvar::new(),
        last_push: Mutex::new(Instant::now()),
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

    // A session that stopped checking in leaves the page's list.
    let watcher = server.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(3));
        let mut shared = watcher.shared.lock().unwrap();
        let listed = shared.sessions.len();
        if Server::live_sessions(&mut shared).len() != listed && shared.state.is_some() {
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

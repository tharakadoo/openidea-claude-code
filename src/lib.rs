//! Claude Code for OpenIDEA.
//!
//! Claude Code finds an IDE through a lock file and connects to its WebSocket
//! server. A plugin can open no port, so each open project gets one helper
//! process (`helper/helper.mjs`, run by Node). This component sends the
//! selection to the helper and answers the helper's requests. The messages are
//! described at the top of the helper.
//!
//! Two timers do the periodic work, and also keep the plugin loaded: the IDE
//! ends a plugin, and its processes, after 5 minutes without a call.
//! - `scan` has no window. It starts and ends helpers as projects open and close.
//! - `poll:<n>` belongs to a window of a project. It reads the helper's requests.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use openidea_plugin::host::{self, Child, Command, Project};
use openidea_plugin::views::{View, ViewEvent, Viewport, Views, WebTab};
use openidea_plugin::{
    Context, Error, Event, EventKind, Invocation, LogLevel, NotificationAction, NotificationLevel, Plugin, Position,
    Range, Severity, StatusItem, register_plugin,
};
use serde_json::{Value, json};

const HELPER_SOURCE: &str = include_str!("../helper/helper.mjs");
const DIFF_TAB: &str = "diff";
const TERMINAL: &str = "claude";
const STATUS: &str = "connection";
/// In the plugin's private folder: the tip was shown.
const TIP_FILE: &str = "tip-shown";
const SCAN: &str = "scan";
const SCAN_MS: u32 = 5_000;
/// While Claude Code is connected, and otherwise.
const POLL_CONNECTED_MS: u32 = 400;
const POLL_IDLE_MS: u32 = 2_000;
const RETRY: Duration = Duration::from_secs(30);
/// Time for a Claude Code session to connect by itself.
const TIP_AFTER: Duration = Duration::from_secs(10);
/// Longer selected text is cut. The host accepts at most 1 MiB in one write.
const MAX_SELECTION_BYTES: usize = 1 << 20;
const WRITE_BYTES: usize = 512 * 1024;

struct Helper {
    child: Child,
    /// Output after the last complete line.
    buffer: String,
    /// The last selection sent, to send only changes.
    selection: Option<Value>,
    connected: bool,
    /// The number in this helper's timer id.
    slot: u32,
    /// A window's timer reads this helper.
    has_window: bool,
    started: Instant,
}

impl Helper {
    fn send(&self, message: &Value) -> Result<(), Error> {
        let line = format!("{message}\n");
        let mut rest = line.as_str();
        while !rest.is_empty() {
            let (part, tail) = rest.split_at(floor_char_boundary(rest, WRITE_BYTES));
            self.child.write(part)?;
            rest = tail;
        }
        Ok(())
    }
}

struct Diff {
    root: String,
    /// The message for the page, sent when it is ready.
    content: String,
}

struct Failure {
    at: Instant,
    message: String,
}

#[derive(Default)]
pub struct Main {
    /// By project root.
    helpers: BTreeMap<String, Helper>,
    failures: BTreeMap<String, Failure>,
    /// Open diff tabs by request id, which is also the tab's key.
    diffs: BTreeMap<String, Diff>,
    /// The plugin's private folder, once the helper is written there.
    helper_dir: Option<String>,
    slots: u32,
    /// The status bar text shown for each project root.
    status: BTreeMap<String, &'static str>,
    /// The tip needs no more checks.
    tip_done: bool,
}

fn floor_char_boundary(text: &str, max: usize) -> usize {
    let mut end = max.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

fn file_url(path: &str) -> String {
    let mut url = String::from(if path.starts_with('/') { "file://" } else { "file:///" });
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => url.push(byte as char),
            b'\\' => url.push('/'),
            _ => url.push_str(&format!("%{byte:02X}")),
        }
    }
    url
}

/// The path of a `file:` URL; other text is a path already.
fn file_path(uri: &str) -> String {
    let Some(rest) = uri.strip_prefix("file://") else { return uri.to_owned() };
    let mut bytes = Vec::with_capacity(rest.len());
    let mut input = rest.bytes();
    while let Some(byte) = input.next() {
        let mut ahead = input.clone();
        let hex = (byte == b'%').then(|| Some((ahead.next()? as char, ahead.next()? as char))).flatten();
        match hex.and_then(|(a, b)| Some(a.to_digit(16)? * 16 + b.to_digit(16)?)) {
            Some(value) => {
                bytes.push(value as u8);
                input = ahead;
            }
            None => bytes.push(byte),
        }
    }
    let path = String::from_utf8_lossy(&bytes).into_owned();
    let drive = path.as_bytes().get(2) == Some(&b':') && path.starts_with('/');
    if drive { path[1..].to_owned() } else { path }
}

fn is_absolute(path: &str) -> bool {
    path.starts_with('/') || path.starts_with("\\\\") || path.as_bytes().get(1) == Some(&b':')
}

/// The focused editor's selection as the `params` of `selection_changed`.
fn current_selection(ctx: &Invocation) -> Result<Option<Value>, Error> {
    let Some(editor) = ctx.editor() else { return Ok(None) };
    let path = editor.path();
    if !is_absolute(&path) {
        return Ok(None); // a virtual document
    }
    let ranges = editor.selections()?;
    let Some(range) = ranges.iter().find(|range| !range.is_empty()).or(ranges.first()) else { return Ok(None) };
    let (start, end) = (range.start.min(range.end), range.start.max(range.end));
    let mut text = String::new();
    if start != end {
        // The text can be older or newer than the positions while the user types.
        // The IDE then sends another event.
        let document = editor.document()?;
        let Some(selected) = document.text_in(Range::new(start, end)) else { return Ok(None) };
        text = selected[..floor_char_boundary(selected, MAX_SELECTION_BYTES)].to_owned();
    }
    let position = |p: Position| json!({ "line": p.line, "character": p.character });
    Ok(Some(json!({
        "text": text,
        "filePath": path,
        "fileUrl": file_url(&path),
        "selection": { "start": position(start), "end": position(end), "isEmpty": start == end },
    })))
}

/// The answer to `getDiagnostics`, in the form of the VS Code extension.
fn diagnostics(uri: Option<&str>) -> Result<Value, Error> {
    let path = uri.filter(|uri| !uri.is_empty()).map(file_path);
    let mut files: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    if let Some(path) = &path {
        files.insert(path.clone(), vec![]);
    }
    for file in host::problems(path.as_deref())? {
        let list = files.entry(file.path).or_default();
        for problem in file.diagnostics {
            list.push(json!({
                "message": problem.message,
                "severity": match problem.severity {
                    Severity::Error => "Error",
                    Severity::Warning => "Warning",
                    Severity::Info => "Info",
                    Severity::Hint => "Hint",
                },
                "range": problem.range,
                "source": problem.source.unwrap_or_else(|| file.source.clone()),
                "code": problem.code,
            }));
        }
    }
    Ok(files.into_iter().map(|(path, list)| json!({ "uri": file_url(&path), "diagnostics": list })).collect())
}

const NO_WINDOW: &str = "OpenIDEA has not shared its problems with the plugin yet. Ask the user to click in an editor \
                         in OpenIDEA once, then try again.";

/// The focused editor's selected lines as the `params` of `at_mentioned`: 0-based, the last
/// line included. Without a selection it is the whole file.
fn current_mention(ctx: &Invocation) -> Result<Value, Error> {
    let selection = current_selection(ctx)?.ok_or_else(|| Error::Failed("Open a file in the editor first.".into()))?;
    let range = &selection["selection"];
    let mut params = json!({ "filePath": selection["filePath"] });
    if range["isEmpty"] == false {
        let (start, end) = (range["start"]["line"].as_u64().unwrap_or(0), range["end"]["line"].as_u64().unwrap_or(0));
        // A selection of whole lines ends at the start of the next line.
        let last = if range["end"]["character"] == 0 && end > start { end - 1 } else { end };
        params["lineStart"] = start.into();
        params["lineEnd"] = last.into();
    }
    Ok(params)
}

fn position_at(text: &str, offset: usize) -> Position {
    let before = &text[..offset];
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    Position::new(before.matches('\n').count() as u32, before[line_start..].encode_utf16().count() as u32)
}

/// The range from `start_text` to the end of the next `end_text`.
fn find_range(text: &str, start_text: &str, end_text: &str) -> Option<Range> {
    if start_text.is_empty() {
        return None;
    }
    let start = text.find(start_text)?;
    let after = start + start_text.len();
    let end = match end_text {
        "" => after,
        _ => text[after..].find(end_text).map_or(after, |i| after + i + end_text.len()),
    };
    Some(Range::new(position_at(text, start), position_at(text, end)))
}

fn open_file(params: &Value, project: Option<&Project>) -> Result<Value, Error> {
    let text = |key: &str| params[key].as_str().unwrap_or_default();
    let path = text("filePath");
    let selection = match (project, text("startText")) {
        (Some(project), start) if !start.is_empty() => {
            find_range(&project.read_file(path)?, start, text("endText"))
        }
        _ => None,
    };
    host::open_editor(path, selection)?;
    Ok(format!("Opened file: {path}").into())
}

impl Main {
    /// The folder with the helper as a file that Node can run. It is written again at each start of the
    /// plugin, so an update of the plugin also updates it.
    fn helper_dir(&mut self) -> Result<String, Error> {
        if let Some(dir) = &self.helper_dir {
            return Ok(dir.clone());
        }
        let dir = host::fs::plugin_dir()?;
        host::fs::write_file(&format!("{dir}/helper.mjs"), HELPER_SOURCE)?;
        self.helper_dir = Some(dir.clone());
        Ok(dir)
    }

    fn start(&mut self, root: &str, project: &Project) -> Result<Helper, Error> {
        let dir = self.helper_dir()?;
        let script = format!("{dir}/helper.mjs");
        let args = [&script, "--stdio", "--workspace", root, "--state-dir", &dir];
        let child = host::start(&Command::new("node").args(args), Some(project))?;
        self.slots += 1;
        Ok(Helper {
            child,
            buffer: String::new(),
            selection: None,
            connected: false,
            slot: self.slots,
            has_window: false, started: Instant::now(),
        })
    }

    /// Makes sure the project has a helper, unless a start failed a short time ago.
    fn ensure(&mut self, root: &str, project: &Project) {
        if self.helpers.contains_key(root) || self.failures.get(root).is_some_and(|f| f.at.elapsed() < RETRY) {
            return;
        }
        match self.start(root, project) {
            Ok(helper) => {
                self.helpers.insert(root.to_owned(), helper);
            }
            Err(error) => self.failed(root, Some(project), error),
        }
    }

    /// Reports a failure once, and again only if the reason changes.
    fn failed(&mut self, root: &str, project: Option<&Project>, error: Error) {
        let message = error.to_string();
        host::log(LogLevel::Warn, &format!("helper: {message}"));
        let known = self.failures.get(root).is_some_and(|f| f.message == message);
        if let (false, Some(project)) = (known, project) {
            let body = format!(
                "Claude Code cannot see this project: {message}. The plugin needs Node.js 20 or later, a trusted \
                 project, and the permission to run node. After a Node.js update, approve node again."
            );
            let actions = [NotificationAction::new("Open Permissions", "open-permissions")];
            let _ = project.notify(NotificationLevel::Warning, "Claude Code for OpenIDEA", &body, &actions);
        }
        self.failures.insert(root.to_owned(), Failure { at: Instant::now(), message });
    }

    fn remove(&mut self, root: &str) {
        self.helpers.remove(root); // dropping the child ends the process
        self.status.remove(root);
        self.diffs.retain(|key, diff| {
            let keep = diff.root != root;
            if !keep {
                let _ = host::close_web_tab(DIFF_TAB, key);
            }
            keep
        });
    }

    /// Reads what the helper wrote, and answers its requests.
    fn poll(&mut self, root: &str, project: Option<&Project>) {
        let Some(helper) = self.helpers.get_mut(root) else { return };
        let chunk = match helper.child.poll(1 << 20) {
            Ok(chunk) => chunk,
            Err(error) => {
                self.remove(root);
                return self.failed(root, project, error);
            }
        };
        for line in chunk.stderr.lines() {
            host::log(LogLevel::Debug, line);
        }
        helper.buffer.push_str(&chunk.stdout);
        let complete = helper.buffer.rfind('\n').map_or(0, |i| i + 1);
        let lines: String = helper.buffer.drain(..complete).collect();
        for line in lines.lines() {
            if let Ok(message) = serde_json::from_str(line) {
                self.on_message(root, &message, project);
            }
        }
        if let Some(status) = chunk.status {
            self.remove(root);
            let last = chunk.stderr.lines().last().unwrap_or_default();
            self.failed(root, project, Error::Failed(format!("the helper ended with status {status} {last}")));
        }
    }

    fn on_message(&mut self, root: &str, message: &Value, project: Option<&Project>) {
        if message["type"] == "clients" {
            if let Some(helper) = self.helpers.get_mut(root) {
                helper.connected = message["count"].as_u64().unwrap_or(0) > 0;
            }
            return;
        }
        let (Some(id), Some(method)) = (message["id"].as_str(), message["method"].as_str()) else { return };
        let params = &message["params"];
        let result = match method {
            "openDiff" => match self.open_diff(root, id, params) {
                Ok(()) => return, // answered when the user decides
                Err(error) => Err(error),
            },
            "closeDiff" => {
                if self.diffs.remove(id).is_some() {
                    let _ = host::close_web_tab(DIFF_TAB, id);
                }
                return;
            }
            "getDiagnostics" => match diagnostics(params["uri"].as_str()) {
                // Only a call from a window can read them, and no window has sent an event yet.
                Err(Error::Invalid(_)) if self.helpers.get(root).is_some_and(|helper| !helper.has_window) => {
                    Err(Error::Failed(NO_WINDOW.into()))
                }
                result => result,
            },
            "openFile" => open_file(params, project),
            _ => Err(Error::Invalid(format!("unknown request {method}"))),
        };
        self.respond(root, id, result);
    }

    fn respond(&self, root: &str, id: &str, result: Result<Value, Error>) {
        let message = match result {
            Ok(result) => json!({ "type": "response", "id": id, "result": result }),
            Err(error) => json!({ "type": "response", "id": id, "error": error.to_string() }),
        };
        if let Some(Err(error)) = self.helpers.get(root).map(|helper| helper.send(&message)) {
            host::log(LogLevel::Warn, &format!("could not answer the helper: {error}"));
        }
    }

    fn open_diff(&mut self, root: &str, id: &str, params: &Value) -> Result<(), Error> {
        let title = params["title"].as_str().unwrap_or("Proposed change");
        host::open_web_tab(&WebTab::new(DIFF_TAB, id, format!("{title} (Claude Code)")))?;
        self.diffs.insert(id.to_owned(), Diff { root: root.to_owned(), content: params.to_string() });
        Ok(())
    }

    fn send_mention(&mut self, ctx: &Invocation) -> Result<(), Error> {
        let project = ctx.project().ok_or_else(|| Error::Failed("Open a project first.".into()))?;
        let root = project.root()?;
        self.ensure(&root, &project);
        self.poll(&root, Some(&project)); // it can have connected since the last timer
        match self.helpers.get(&root) {
            Some(helper) if helper.connected => {
                helper.send(&json!({ "type": "mention", "params": current_mention(ctx)? }))
            }
            _ => Err(Error::Failed(
                "Claude Code is not connected to this project. Use Start Claude Code in the Tools menu, or run \
                 `claude --ide` in the project folder, or `/ide` in Claude Code."
                    .into(),
            )),
        }
    }

    /// Opens a terminal with Claude Code, connected to this project. Node runs it through the helper file:
    /// Claude Code updates itself often, and the user would have to approve a changed program each time.
    fn start_claude(&mut self, ctx: &Invocation) -> Result<(), Error> {
        let project = ctx.project().ok_or_else(|| Error::Failed("Open a project first.".into()))?;
        let root = project.root()?;
        self.ensure(&root, &project);
        let script = format!("{}/helper.mjs", self.helper_dir()?);
        let command = Command::new("node").args([script.as_str(), "--launch", "--workspace", &root]);
        host::open_terminal_session(TERMINAL, "Claude Code", &command).map(|_| ())
    }

    /// Shows in the window's status bar whether Claude Code is connected.
    fn show_status(&mut self, root: &str) {
        let (text, tooltip, command) = match self.helpers.get(root) {
            Some(helper) if helper.connected => {
                ("Claude: connected", "Claude Code sees your selection in this project.", None)
            }
            Some(_) => (
                "Claude: not connected",
                "Click to start Claude Code in a terminal. In a session that is open already, run /ide.",
                Some("start-claude"),
            ),
            None => (
                "Claude: not running",
                "The plugin needs Node.js 20 or later, a trusted project, and the permission to run node. Click to see \
                 the permissions.",
                Some("open-permissions"),
            ),
        };
        if self.status.get(root) == Some(&text) {
            return;
        }
        let item = StatusItem { text: text.into(), tooltip: Some(tooltip.into()), command: command.map(Into::into) };
        match host::set_window_status_item(STATUS, &item) {
            Ok(()) => {
                self.status.insert(root.to_owned(), text);
            }
            Err(error) => host::log(LogLevel::Warn, &format!("could not show the status: {error}")),
        }
    }

    /// Tells a new user once how to connect, unless Claude Code is connected already.
    fn tip(&mut self, root: &str, project: &Project) {
        if self.tip_done || !self.helpers.get(root).is_some_and(|helper| helper.started.elapsed() >= TIP_AFTER) {
            return;
        }
        self.tip_done = true;
        let Ok(dir) = self.helper_dir() else { return };
        let file = format!("{dir}/{TIP_FILE}");
        if host::fs::read_file(&file).is_ok() || host::fs::write_file(&file, "1").is_err() {
            return;
        }
        if self.helpers.get(root).is_some_and(|helper| helper.connected) {
            return;
        }
        let body = "Start Claude Code from here, and it is connected to the editor. To connect a `claude` that you start \
                    yourself, run /config in Claude Code once and turn on the automatic connection to the IDE.";
        let actions = [NotificationAction::new("Start Claude Code", "start-claude")];
        let _ = project.notify(NotificationLevel::Info, "Claude Code for OpenIDEA is ready", body, &actions);
    }

    fn send_selection(&mut self, root: &str, ctx: &Invocation) {
        let Some(helper) = self.helpers.get_mut(root) else { return };
        let selection = match current_selection(ctx) {
            Ok(Some(selection)) => selection,
            Ok(None) => return, // no editor has the focus: keep the last selection
            Err(error) => return host::log(LogLevel::Warn, &format!("could not read the selection: {error}")),
        };
        if helper.selection.as_ref() == Some(&selection) {
            return;
        }
        // On an error the process ended, and the next poll reports it.
        if helper.send(&json!({ "type": "selection", "params": selection })).is_ok() {
            helper.selection = Some(selection);
        }
    }

    /// Starts and ends helpers as projects open and close.
    fn scan(&mut self) {
        match host::projects() {
            Ok(projects) => {
                let open: Vec<_> = projects.iter().filter_map(|p| Some((p.root().ok()?, p))).collect();
                let closed: Vec<_> =
                    self.helpers.keys().filter(|root| open.iter().all(|(r, _)| r != *root)).cloned().collect();
                for root in closed {
                    self.remove(&root);
                }
                for (root, project) in open {
                    self.ensure(&root, project);
                    // Without a window's timer nothing else notices that the helper ended.
                    if self.helpers.get(&root).is_some_and(|helper| !helper.has_window) {
                        self.poll(&root, Some(project));
                    }
                }
            }
            Err(error) => host::log(LogLevel::Warn, &format!("could not list the projects: {error}")),
        }
        self.schedule(SCAN, SCAN_MS);
    }

    fn schedule(&self, id: &str, after_ms: u32) {
        if let Err(error) = host::schedule(id, after_ms) {
            host::log(LogLevel::Warn, &format!("could not set a timer: {error}"));
        }
    }
}

impl Plugin for Main {
    fn activate(&mut self, _ctx: &Context) -> Result<(), Error> {
        host::subscribe(EventKind::CaretMoved)?;
        host::subscribe(EventKind::EditorFocused)?;
        // It comes from the window, also before the user clicks in an editor. Its timer can then read the problems.
        host::subscribe(EventKind::ProblemsChanged)?;
        self.schedule(SCAN, 250);
        Ok(())
    }

    fn run_command(&mut self, id: &str, ctx: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "open-permissions" => host::open_permissions().map(|()| None),
            "start-claude" => self.start_claude(ctx).map(|()| None),
            "send-to-claude" => self.send_mention(ctx).map(|()| None),
            _ => Err(Error::Invalid(format!("unknown command {id}"))),
        }
    }

    fn handle_events(&mut self, events: &[Event], ctx: &Invocation) {
        for event in events {
            match event {
                Event::ProjectClosed(root) => self.remove(root),
                Event::Timer(id) if id == SCAN => self.scan(),
                _ => {}
            }
        }
        // Timers of a window and all editor events have a project.
        let Some(project) = ctx.project() else { return };
        let Ok(root) = project.root() else { return };
        if events.iter().any(|event| matches!(event, Event::ProjectClosed(closed) if *closed == root)) {
            let _ = host::remove_window_status_item(STATUS);
            return;
        }
        self.ensure(&root, &project);
        self.poll(&root, Some(&project));
        self.show_status(&root);
        self.tip(&root, &project);
        if !events.iter().all(|event| matches!(event, Event::Timer(_))) {
            self.send_selection(&root, ctx);
        }
        let timer = self.helpers.get_mut(&root).map(|helper| {
            helper.has_window = true;
            let delay = if helper.connected { POLL_CONNECTED_MS } else { POLL_IDLE_MS };
            (format!("poll:{}", helper.slot), delay)
        });
        if let Some((id, delay)) = timer {
            self.schedule(&id, delay);
        }
    }
}

impl Views for Main {
    fn render(&mut self, view: &str, _viewport: Option<Viewport>, _ctx: &Invocation) -> Result<View, Error> {
        Err(Error::NotFound(format!("view {view}")))
    }

    fn handle(&mut self, _view: &str, event: ViewEvent, _ctx: &Invocation) -> Result<(), Error> {
        // Closing the tab decides nothing: the prompt in the terminal is still open.
        let Some(message) = event.tab_message() else { return Ok(()) };
        let Some(diff) = self.diffs.get(&message.key) else {
            return host::close_web_tab(DIFF_TAB, &message.key);
        };
        let page: Value = serde_json::from_str(&message.text).unwrap_or_default();
        match page["op"].as_str() {
            Some("ready") => host::post_tab_message(DIFF_TAB, &message.key, &diff.content),
            Some(answer @ ("accept" | "reject")) => {
                // `text` is there if the user changed the proposal.
                let mut result = json!({ "accept": answer == "accept" });
                if page["text"].is_string() {
                    result["text"] = page["text"].clone();
                }
                self.respond(&diff.root, &message.key, Ok(result));
                self.diffs.remove(&message.key);
                host::close_web_tab(DIFF_TAB, &message.key)
            }
            _ => Ok(()),
        }
    }
}

register_plugin!(Main, views);

#[cfg(test)]
mod tests;

use super::*;
use openidea_plugin::mock::MockHost;

const ROOT: &str = "/work";

fn host_with(text: &str, selections: &[(u32, u32, u32, u32)]) -> MockHost {
    let host = MockHost::install().with_capabilities(&["process:node", "project.read", "editor.read", "events"]);
    host.set_project_root(Some(ROOT));
    host.open_editor("/work/a b.txt", "plaintext", text, selections);
    host
}

fn caret() -> Event {
    Event::Other { kind: "caret-moved".into(), data: "{}".into() }
}

/// What the plugin wrote to the helper: the mock process repeats its input.
fn sent(main: &Main) -> Vec<Value> {
    if let Some(failure) = main.failures.get(ROOT) {
        panic!("the helper did not start: {}", failure.message);
    }
    let output = main.helpers[ROOT].child.poll(1 << 20).unwrap().stdout;
    output.lines().filter_map(|line| serde_json::from_str(line.strip_prefix("echo: ")?).ok()).collect()
}

#[test]
fn the_selection_is_sent_once_per_change_and_cleared() {
    let host = host_with("héllo 😀 wörld\nsecond", &[(0, 6, 1, 3)]);
    let mut main = Main::default();
    main.handle_events(&[caret()], &host.invocation());
    let messages = sent(&main);
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["params"]["text"], "😀 wörld\nsec");
    assert_eq!(messages[0]["params"]["fileUrl"], "file:///work/a%20b.txt");
    assert_eq!(messages[0]["params"]["selection"]["end"], json!({ "line": 1, "character": 3 }));

    main.handle_events(&[caret()], &host.invocation());
    assert!(sent(&main).is_empty());

    host.open_editor("/work/a b.txt", "plaintext", "héllo", &[(0, 2, 0, 2)]);
    main.handle_events(&[caret()], &host.invocation());
    let messages = sent(&main);
    assert_eq!(messages[0]["params"]["selection"]["isEmpty"], true);
    assert_eq!(messages[0]["params"]["text"], "");
}

#[test]
fn backward_and_multiple_selections() {
    let host = host_with("abc\ndef", &[(0, 1, 0, 1), (1, 2, 0, 1)]);
    let selection = current_selection(&host.invocation()).unwrap().unwrap();
    assert_eq!(selection["text"], "bc\nde");
    assert_eq!(selection["selection"]["start"], json!({ "line": 0, "character": 1 }));
}

#[test]
fn a_large_selection_is_cut_and_written_in_parts() {
    let host = host_with(&"é".repeat(700_000), &[(0, 0, 0, 700_000)]);
    let mut main = Main::default();
    main.handle_events(&[caret()], &host.invocation());
    let selection = main.helpers[ROOT].selection.as_ref().unwrap();
    assert_eq!(selection["text"].as_str().unwrap().len(), MAX_SELECTION_BYTES);
}

#[test]
fn virtual_documents_are_not_sent() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    host.open_editor("untitled:1", "plaintext", "abc", &[(0, 0, 0, 1)]);
    assert!(current_selection(&host.invocation()).unwrap().is_none());
}

#[test]
fn timers_continue_and_the_scan_starts_helpers() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.scan();
    assert!(main.helpers.contains_key(ROOT));
    assert_eq!(host.timers()[SCAN], SCAN_MS);

    main.handle_events(&[caret()], &host.invocation());
    let id = format!("poll:{}", main.helpers[ROOT].slot);
    assert_eq!(host.timers()[&id], POLL_IDLE_MS);
    main.on_message(ROOT, &json!({ "type": "clients", "count": 1 }), None);
    let fired = host.fire_timer(&id).unwrap();
    main.handle_events(&[fired], &host.invocation());
    assert_eq!(host.timers()[&id], POLL_CONNECTED_MS);
}

#[test]
fn a_closed_project_loses_its_helper() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.handle_events(&[caret()], &host.invocation());
    main.handle_events(&[Event::ProjectClosed(ROOT.into())], &host.invocation());
    assert!(main.helpers.is_empty());
}

#[test]
fn a_refused_permission_is_reported_once() {
    let host = MockHost::install().with_capabilities(&["project.read", "editor.read", "events"]);
    host.set_project_root(Some(ROOT));
    host.open_editor("/work/a.txt", "plaintext", "abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.handle_events(&[caret()], &host.invocation());
    main.failures.get_mut(ROOT).unwrap().at -= RETRY;
    main.handle_events(&[caret()], &host.invocation());
    assert_eq!(host.project_notifications().len(), 1);
}

#[test]
fn a_diff_is_shown_and_answered() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.handle_events(&[caret()], &host.invocation());
    sent(&main);
    let request = |id: &str| json!({ "type": "request", "id": id, "method": "openDiff",
        "params": { "title": "a.txt", "oldText": "a", "newText": "b" } });
    let message = |key: &str, text: &str| ViewEvent::Other {
        kind: "tab-message".into(),
        data: json!({ "key": key, "text": text }).to_string(),
    };
    main.on_message(ROOT, &request("1"), None);
    main.handle(DIFF_TAB, message("1", r#"{"op":"ready"}"#), &host.invocation()).unwrap();
    assert!(host.tab_messages()[0].2.contains("newText"));
    main.handle(DIFF_TAB, message("1", r#"{"op":"accept","text":"c"}"#), &host.invocation()).unwrap();
    assert_eq!(sent(&main), [json!({ "type": "response", "id": "1", "result": { "accept": true, "text": "c" } })]);
    assert_eq!(host.closed_web_tabs(), [(DIFF_TAB.to_owned(), "1".to_owned())]);

    main.on_message(ROOT, &request("2"), None);
    main.on_message(ROOT, &json!({ "type": "request", "id": "2", "method": "closeDiff" }), None);
    assert!(main.diffs.is_empty());
    assert_eq!(host.closed_web_tabs().len(), 2);
}

#[test]
fn a_file_reference_needs_a_connection() {
    let host = host_with("a\nb\nc\n", &[(0, 0, 2, 0)]);
    let mut main = Main::default();
    let error = main.run_command("send-to-claude", &host.invocation(), None).unwrap_err();
    assert!(error.to_string().contains("claude --ide"));
    sent(&main);

    main.on_message(ROOT, &json!({ "type": "clients", "count": 1 }), None);
    main.run_command("send-to-claude", &host.invocation(), None).unwrap();
    let params = json!({ "filePath": "/work/a b.txt", "lineStart": 0, "lineEnd": 1 });
    assert_eq!(sent(&main), [json!({ "type": "mention", "params": params })]);

    host.open_editor("/work/a.txt", "plaintext", "a", &[(0, 0, 0, 0)]);
    assert_eq!(current_mention(&host.invocation()).unwrap(), json!({ "filePath": "/work/a.txt" }));
}

#[test]
fn file_urls() {
    for path in ["/a b/ü%.txt", "C:/x/y.txt"] {
        assert_eq!(file_path(&file_url(path)), path);
    }
    assert_eq!(file_path("/plain/100%"), "/plain/100%");
    assert_eq!(file_path("file:///a%2"), "/a%2");
}

#[test]
fn text_ranges() {
    let text = "one\nfn é() {\n}\n";
    let range = find_range(text, "é", "}").unwrap();
    assert_eq!((range.start, range.end), (Position::new(1, 3), Position::new(2, 1)));
    assert!(find_range(text, "missing", "").is_none());
}

/// The right-click menu takes the focus from the editor, so this condition disables the item.
#[test]
fn send_to_claude_is_enabled_in_the_right_click_menu() {
    let manifest = include_str!("../plugin.toml");
    assert!(manifest.contains("menu = \"editor.context\"\ncommand = \"send-to-claude\""));
    assert!(!manifest.lines().any(|line| line.starts_with("when") && line.contains("editorFocus")));
}

/// After the IDE starts, the first event of the window can be a change of its problems.
#[test]
fn a_change_of_problems_starts_the_timer_of_the_window() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.scan();
    assert!(!main.helpers[ROOT].has_window);
    main.handle_events(&[Event::Other { kind: "problems-changed".into(), data: "{}".into() }], &host.invocation());
    assert!(main.helpers[ROOT].has_window);
    assert!(host.timers().contains_key(&format!("poll:{}", main.helpers[ROOT].slot)));
}

#[test]
fn start_claude_opens_a_terminal_through_the_helper() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.run_command("start-claude", &host.invocation(), None).unwrap();
    assert!(main.helpers.contains_key(ROOT));
    assert!(host.finish_terminal(TERMINAL).is_some());
}

#[test]
fn the_tip_is_shown_once_and_only_without_a_connection() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.handle_events(&[caret()], &host.invocation());
    assert!(host.project_notifications().is_empty()); // too early
    main.helpers.get_mut(ROOT).unwrap().started -= TIP_AFTER;
    main.handle_events(&[caret()], &host.invocation());
    assert_eq!(host.project_notifications().len(), 1);

    let mut later = Main::default(); // the plugin was loaded again
    later.handle_events(&[caret()], &host.invocation());
    later.helpers.get_mut(ROOT).unwrap().started -= TIP_AFTER;
    later.handle_events(&[caret()], &host.invocation());
    assert_eq!(host.project_notifications().len(), 1);
}

#[test]
fn the_status_bar_shows_the_connection() {
    let host = host_with("abc", &[(0, 0, 0, 1)]);
    let mut main = Main::default();
    main.handle_events(&[caret()], &host.invocation());
    let item = host.status_items()[STATUS].clone();
    assert_eq!((item.text.as_str(), item.command.as_deref()), ("Claude: not connected", Some("start-claude")));

    main.on_message(ROOT, &json!({ "type": "clients", "count": 1 }), None);
    main.handle_events(&[caret()], &host.invocation());
    let item = host.status_items()[STATUS].clone();
    assert_eq!((item.text.as_str(), item.command), ("Claude: connected", None));

    main.on_message(ROOT, &json!({ "type": "clients", "count": 0 }), None);
    main.handle_events(&[caret()], &host.invocation());
    assert_eq!(host.status_items()[STATUS].text, "Claude: not connected");
}

#[test]
fn the_status_bar_shows_that_the_helper_cannot_run() {
    let host = MockHost::install().with_capabilities(&["project.read", "editor.read", "events"]);
    host.set_project_root(Some(ROOT));
    host.open_editor("/work/a.txt", "plaintext", "abc", &[(0, 0, 0, 1)]);
    Main::default().handle_events(&[caret()], &host.invocation());
    let item = host.status_items()[STATUS].clone();
    assert_eq!((item.text.as_str(), item.command.as_deref()), ("Claude: not running", Some("open-permissions")));
}

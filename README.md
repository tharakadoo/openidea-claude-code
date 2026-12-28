# Claude Code for OpenIDEA

Select text in the editor, and [Claude Code](https://claude.com/claude-code) in the terminal
shows it immediately (`⧉ 3 lines selected`). No shortcut, no menu, no separate chat panel.

- **Live selection.** Claude Code gets the file, the lines and the text, also for unsaved changes.
- **Diffs.** Claude Code can show a proposed change in an editor tab with **Accept** and
  **Reject**. Click **Edit** to change the proposal before you accept it. The prompt in the terminal
  continues to work, and the tab closes when you answer there.
- **Send to Claude Code.** Press `Cmd+Option+Shift+K` (macOS) or `Ctrl+Alt+Shift+K`, or use the
  right-click menu of the editor, to put a reference such as `@src/lib.rs#L3-9` in the prompt. You
  can add several. Change the shortcut in **Settings › Keymap**.
- **Problems.** Claude Code can read the problems that OpenIDEA shows for a file.

Community plugin; not affiliated with Anthropic or OpenIDEA.

## Requirements

- OpenIDEA 0.1.62 or later
- Claude Code
- Node.js 20 or later, on the `PATH` of your login shell

## Use

1. Install the plugin and allow its permissions.
2. Open a project. The project must be trusted.
3. Click **Start Claude Code** in the toolbar or in the **Tools** menu. It opens in a terminal, already
   connected.

The status bar shows if Claude Code is connected. Click **Claude: not connected** to start it.

You can also start Claude Code yourself, in any terminal in the project folder: run `claude --ide`, or
run `/ide` in an open session and select **OpenIDEA**. To make plain `claude` connect each time, do one
of these once:

- In Claude Code, run `/config` and turn on the automatic connection to the IDE.
- For OpenIDEA's terminal only: add `CLAUDE_CODE_AUTO_CONNECT_IDE=true` in **Settings › Tools ›
  Terminal › Environment variables**, then open a new terminal tab.

## Permissions

| Permission | Why |
| --- | --- |
| `process:node` (high risk) | Claude Code connects to a local WebSocket server. A plugin cannot open a port, so the plugin runs a small helper with Node.js: [`helper/helper.mjs`](helper/helper.mjs). It is one readable file with no dependencies. **Start Claude Code** also uses it, to run `claude --ide` in a terminal. It does this only when you click. |
| `project.read` | To find the open projects, and to read the problems. |
| `editor.read` | To read the selected text. |
| `events` | To notice when the selection changes. |

OpenIDEA records which `node` you approved. After an update of Node.js, approve it again in
**Settings › Plugins**.

## Privacy and security

- The helper listens on `127.0.0.1` only, and refuses a connection without its random token. The
  token is new at each start, unless the helper starts again within 5 minutes. Then it keeps the
  port and token, so that Claude Code reconnects after an update or a restart of the IDE. For this,
  they are also in a file in the plugin's private folder that only you can read.
- The token is in `~/.claude/ide/<port>.lock`, which only you can read. The helper deletes the file
  when it stops.
- The plugin sends the selection only to Claude Code sessions that connected to it on this machine.
  Claude Code can send it to its model provider with your next message.
- The selected text is never written to a log.

## Limits

- Selected text over 1 MiB is cut.
- A change of more than 512 KiB is shown in the terminal, not in a tab.
- OpenIDEA's terminal makes file paths clickable (`src/lib.rs:42`, or hold `Cmd`/`Ctrl` over a
  path). It does not recognize a path inside `Update(src/lib.rs)`, and a plugin cannot change that.
- At most 8 projects at the same time.

## Development

```sh
cargo test --lib                       # the plugin, against the SDK's mock host
node --test helper/helper.test.mjs     # the helper
node --test tests/diff.test.mjs          # the comparison in the diff tab
openidea-plugin build                  # writes dist/plugin.wasm and checks the package
openidea-plugin link                   # loads this folder in OpenIDEA
```

To test the helper without the IDE, run this, then `/ide` in Claude Code in the same folder:

```sh
node helper/helper.mjs --workspace "$PWD" --fake-selection README.md
```

## License

MIT

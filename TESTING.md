# How to test Claude Code for OpenIDEA

| Part | Feature |
| --- | --- |
| 1, 2 | Permission, connection, automatic connection |
| 3 | Live selection |
| 4 | Changes: Accept, Reject, **Edit** |
| 5 | **Send to Claude Code**: shortcut and right-click menu |
| 6 | Problems |
| 7 | Reliability |
| 8 | File paths in the terminal |

Do parts 1 to 3 first. They cover the main function, and the other parts need them.
For each check, compare what you see with **Expect**.

## Before you start

- OpenIDEA 0.1.62 or later, Claude Code, and Node.js 20 or later (`node -v`).
- The `openidea-plugin` tool: `~/.cargo/bin/openidea-plugin --version` prints a version.
- The plugin is built and linked. Do this again only after a change to the code. OpenIDEA then
  loads the new version by itself. In this folder, run:

  ```sh
  mise exec -- ~/.cargo/bin/openidea-plugin build
  ~/.cargo/bin/openidea-plugin link
  ```

  **Expect:** `build` ends with `ok`.

**Do not test in the folder of the plugin.** OpenIDEA loads a linked plugin again when any file in
its folder is saved. Claude Code then loses the connection for some seconds. An installed plugin
does not have this problem. Use a different project.

## 1. Allow the plugin

1. In OpenIDEA, open **Settings › Plugins** and select **Claude Code for OpenIDEA**. If it is not in
   the list, use **Rescan Plugins** in the gear menu.
2. Click **Review Permissions…**, read the list, then click **Allow**. The plugin asks to run
   `node`, which OpenIDEA rates as high risk. The README tells why.
3. Open a trusted project and a file in it.

**Expect (1.1):** the plugin has no **Failed** status, and `ls ~/.claude/ide` shows one `.lock` file for
each open project.

## 2. Connect Claude Code

In a terminal in the project folder, run:

```sh
claude --ide
```

**Expect (2.1):** Claude Code connects to OpenIDEA. If more than one IDE or project is open, run `/ide`
and select **OpenIDEA**.

Then make plain `claude` connect: in Claude Code, run `/config` and turn on the automatic connection
to the IDE. Quit, and start `claude` with no option.

**Expect (2.2):** it connects by itself.

Or, for OpenIDEA's own terminal only: add `CLAUDE_CODE_AUTO_CONNECT_IDE=true` in **Settings › Tools ›
Terminal › Environment variables**, open a new terminal tab, and start `claude`.

## 3. Selection

Look at the Claude Code prompt while you do each action in the editor. Do not press a key in the
terminal.

| # | Action in OpenIDEA | Expect in the terminal |
| --- | --- | --- |
| 3.1 | Select 3 lines with a mouse drag | `⧉ 3 lines selected` in less than about 1 second |
| 3.2 | Extend the selection with Shift+arrows | The number of lines follows |
| 3.3 | Select all | The number of lines of the file |
| 3.4 | Click once, to clear the selection | `lines selected` goes away |
| 3.5 | Select text in a different file | The number for the new selection |
| 3.6 | Type a new line, do not save, select it | `⧉ 1 line selected` |

Then keep the text of 3.6 selected and ask: `What text did I select?`

**Expect (3.7):** Claude answers with the unsaved text.

## 4. Changes with Accept and Reject

Use a file that you can change safely. Start Claude Code in manual mode, because in auto mode it
does not ask before it edits:

```sh
claude --ide --permission-mode default
```

| # | Action | Expect |
| --- | --- | --- |
| 4.1 | Ask for a small edit of the selected line | A tab with the change opens in OpenIDEA. The terminal also asks. |
| 4.2 | Click **Accept** in the tab | The file changes and the tab closes |
| 4.3 | Ask for a different edit, click **Reject** | The file does not change and the tab closes |
| 4.4 | Ask again, answer **Yes** in the terminal | The file changes and the tab closes |
| 4.5 | Ask again, close the tab with its X | Nothing is decided. The terminal still asks. |
| 4.6 | Ask again, click **Edit**, change the text, click **Show Changes**, then **Accept** | **Show Changes** shows your text as the change. After **Accept** the file has your text, not Claude's. |
| 4.7 | Ask again, click **Edit**, change the text, click **Reject** | The file does not change |

## 5. Send to Claude Code

The shortcut is `Cmd+Option+Shift+K` on macOS and `Ctrl+Alt+Shift+K` on Windows and Linux. Claude
Code must be connected.

| # | Action | Expect |
| --- | --- | --- |
| 5.1 | Select lines 2 to 4, press the shortcut | `@file#L2-4` in the prompt |
| 5.2 | Select other lines, right-click, **Send to Claude Code** | A second reference in the prompt |
| 5.3 | Clear the selection, press the shortcut | `@file` with no lines |
| 5.4 | Quit Claude Code, wait 3 seconds, press the shortcut | A message that Claude Code is not connected |

## 6. Problems

1. Open a file in which OpenIDEA shows an error.
2. Ask: `Which problems does the IDE show for this file?`

**Expect (6.1):** Claude names the same error.

## 7. Reliability

| # | Action | Expect |
| --- | --- | --- |
| 7.1 | Do not touch OpenIDEA for 6 minutes, then select text | The terminal shows the selection, with no new connection |
| 7.2 | Open a second project. Run `claude --ide` in each folder | Each terminal shows only the selection of its own project |
| 7.3 | Close one project | Its `.lock` file goes away in about 5 seconds. The other project still works. |
| 7.4 | Quit OpenIDEA, start it again in less than 5 minutes, select text. Do not use `/ide`. | Claude Code reconnects by itself and shows the selection. `~/.claude/ide` has one OpenIDEA file for each open project. |

In 7.3 and 7.4 an old `.lock` file can stay until the plugin starts its next helper. Tell the
developer if it stays longer.

## 8. File paths in the terminal

Use OpenIDEA's own terminal. Ask Claude: `Name one function in this file as path:line`.

**Expect (8.1):** a click on `path:line` opens the file at that line. With `Cmd` held, a path such as
`src/lib.rs` is also a link. A path inside `Update(...)` is not: this is a limit of OpenIDEA.

## If something does not work

| Problem | Try |
| --- | --- |
| No `.lock` file | Check that the project is trusted and the plugin is allowed. Run `node -v` in a new terminal. |
| "Claude Code cannot see this project" | Click **Open Permissions** and approve `node` again. This is necessary after a Node.js update. |
| `/ide` does not list OpenIDEA | Start `claude` in the project folder, not in a different folder. |
| Status **Failed** | Copy the reason from the plugin's details, then click **Restart**. |
| The shortcut does nothing | Click in the editor first. Then look for a conflict in **Settings › Keymap**: search for `Send to Claude Code`. |
| No tab for a change | Check that Claude Code is in manual mode. A change over 512 KiB is shown only in the terminal. |

## Results

Copy this list, and mark each check with `ok` or `failed` and what you saw.

```text
OpenIDEA version:        Claude Code version:        System:
1.1
2.1   2.2
3.1   3.2   3.3   3.4   3.5   3.6   3.7
4.1   4.2   4.3   4.4   4.5   4.6   4.7
5.1   5.2   5.3   5.4
6.1
7.1   7.2   7.3   7.4
8.1
```

To report a problem, give the number of the check, what you saw, and the plugin's lines from
**Help › Show Log in Finder**. The log does not contain the selected text.

## Automated tests

```sh
mise exec -- cargo test --lib
node --test helper/helper.test.mjs
node --test tests/diff.test.mjs
```

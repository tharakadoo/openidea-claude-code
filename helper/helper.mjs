#!/usr/bin/env node
// Bridge between OpenIDEA and the Claude Code CLI.
// One file with no dependencies: OpenIDEA pins the process grant to a file hash.
//
// Usage: node helper.mjs --workspace <dir> [--workspace <dir>...] (--stdio | --fake-selection <file>)
//
// With --stdio the plugin controls the helper, one JSON object per line:
//   stdin   {type:"selection", params}            the selection, as in `selection_changed`
//           {type:"mention", params}              a file reference for the prompt (`at_mentioned`)
//           {type:"response", id, result | error} the answer to a request; for openDiff the
//                                               result is {accept, text}
//   stdout  {type:"request", id, method, params}  openDiff, closeDiff, getDiagnostics, openFile
//           {type:"clients", count}               how many Claude Code sessions are connected
// The helper ends when stdin ends.
//
// With --launch it serves nothing. It runs `claude --ide` in this terminal, connected to the helper of
// the project. The plugin uses it for its Start Claude Code button.
//
// With --state-dir <dir> a helper that starts again within 5 minutes (the plugin was reloaded or
// updated, or the IDE restarted) uses the same port and token. Claude Code then reconnects by itself.

import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const AUTH_HEADER = 'x-claude-code-ide-authorization';
const PROTOCOL_VERSION = '2025-03-26';
const IDE_NAME = 'OpenIDEA';
const STATE_MAX_AGE_MS = 5 * 60_000;
const STATE_REFRESH_MS = 60_000;
const LISTEN_RETRIES = 5;
const LISTEN_RETRY_MS = 200;
const LAUNCH_WAIT_MS = 6_000;
const REQUEST_TIMEOUT_MS = 10_000;
// OpenIDEA keeps only the last 1 MiB of unread output, so a larger line would be cut.
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

// Claude Code 2.1.357 drops a selection that arrives immediately after the handshake,
// and it sends no message when it is ready. So repeat the current selection.
const REPLAY_DELAYS_MS = [250, 1000, 3000];

const OP = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

// Never log selected text or the token.
const log = (message) => process.stderr.write(`[openidea-claude] ${message}\n`);

export function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

/** Server side of one WebSocket connection (RFC 6455, no extensions). */
class Connection {
  #socket;
  #buffer = Buffer.alloc(0);
  #fragments = null;
  #closed = false;

  constructor(socket, onMessage) {
    this.#socket = socket;
    this.onMessage = onMessage;
    socket.on('data', (chunk) => this.#receive(chunk));
  }

  send(message) {
    if (!this.#closed) {
      this.#socket.write(encodeFrame(OP.TEXT, Buffer.from(JSON.stringify(message))));
    }
  }

  close(code) {
    if (this.#closed) return;
    this.#closed = true;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    this.#socket.end(encodeFrame(OP.CLOSE, payload));
  }

  #receive(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (!this.#closed && this.#readFrame());
  }

  /** Handles one complete frame. Returns false when more bytes are necessary. */
  #readFrame() {
    const buffer = this.#buffer;
    if (buffer.length < 2) return false;

    const fin = (buffer[0] & 0x80) !== 0;
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;

    // Client frames must be masked, and no extension is negotiated.
    if (!masked || (buffer[0] & 0x70) !== 0) return this.#fail(1002);
    if (opcode >= 0x8 && (!fin || length > 125)) return this.#fail(1002);

    if (length === 126) {
      if (buffer.length < 4) return false;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return false;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (length > MAX_MESSAGE_BYTES) return this.#fail(1009);
    if (buffer.length < offset + 4 + length) return false;

    const mask = buffer.subarray(offset, offset + 4);
    const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < length; i++) payload[i] ^= mask[i & 3];
    this.#buffer = buffer.subarray(offset + 4 + length);

    this.#handleFrame(fin, opcode, payload);
    return true;
  }

  #handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case OP.TEXT:
        if (this.#fragments) return this.#fail(1002);
        this.#fragments = [payload];
        break;
      case OP.CONTINUATION:
        if (!this.#fragments) return this.#fail(1002);
        this.#fragments.push(payload);
        break;
      case OP.PING:
        this.#socket.write(encodeFrame(OP.PONG, payload));
        return;
      case OP.PONG:
        return;
      case OP.CLOSE:
        this.close(1000);
        return;
      default:
        return this.#fail(1003);
    }
    const size = this.#fragments.reduce((total, part) => total + part.length, 0);
    if (size > MAX_MESSAGE_BYTES) return this.#fail(1009);
    if (!fin) return;

    const text = Buffer.concat(this.#fragments).toString('utf8');
    this.#fragments = null;
    this.onMessage(this, text);
  }

  #fail(code) {
    this.close(code);
    return false;
  }
}

const object = (properties, required = []) => ({ type: 'object', properties, required });
const string = { type: 'string' };

const TOOLS = [
  {
    name: 'openDiff',
    description: 'Show a proposed change in the IDE and wait until the user accepts or rejects it',
    inputSchema: object(
      { old_file_path: string, new_file_path: string, new_file_contents: string, tab_name: string },
      ['old_file_path', 'new_file_path', 'new_file_contents', 'tab_name'],
    ),
  },
  {
    name: 'close_tab',
    description: 'Close a diff tab by name',
    inputSchema: object({ tab_name: string }, ['tab_name']),
  },
  { name: 'closeAllDiffTabs', description: 'Close all diff tabs', inputSchema: object({}) },
  {
    name: 'getDiagnostics',
    description: 'Get the problems that the IDE shows for one file or for all files',
    inputSchema: object({ uri: string }),
  },
  {
    name: 'openFile',
    description: 'Open a file in the editor and optionally select text',
    inputSchema: object({ filePath: string, startText: string, endText: string }, ['filePath']),
  },
];

const textContent = (...texts) => ({ content: texts.map((text) => ({ type: 'text', text })) });

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Removes lock files of earlier helpers that did not stop normally. Other IDEs' files stay. */
export function removeStaleLocks(lockDir) {
  for (const name of readdirSync(lockDir)) {
    if (!/^\d+\.lock$/.test(name)) continue;
    const path = join(lockDir, name);
    try {
      const { ideName, pid } = JSON.parse(readFileSync(path, 'utf8'));
      if (ideName === IDE_NAME && Number.isInteger(pid) && pid > 0 && !isRunning(pid)) unlinkSync(path);
    } catch {
      // Not readable or not ours.
    }
  }
}

function writePrivate(path, text) {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600); // `mode` has no effect on a file that already exists
}

/** The port and token of a helper of the same project that ran a short time ago. */
function readState(path) {
  try {
    if (Date.now() - statSync(path).mtimeMs > STATE_MAX_AGE_MS) return null;
    const { port, authToken } = JSON.parse(readFileSync(path, 'utf8'));
    const valid = Number.isInteger(port) && port > 1023 && port < 65536 && /^[0-9a-f]{32}$/.test(authToken);
    return valid ? { port, authToken } : null;
  } catch {
    return null;
  }
}

const listen = (server, port) =>
  new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      done();
    });
  });

/** Listens on `port` again if possible. The helper before this one can still be ending. */
async function listenAgain(server, port) {
  for (let attempt = 0; attempt < LISTEN_RETRIES; attempt++) {
    try {
      await listen(server, port);
      return true;
    } catch {
      await new Promise((done) => setTimeout(done, LISTEN_RETRY_MS));
    }
  }
  return false;
}

function tokenMatches(received, expected) {
  if (typeof received !== 'string') return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function configDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

/** Starts the server and writes the lock file. */
export async function startHelper({
  workspaceFolders,
  lockDir = join(configDir(), 'ide'),
  replayDelaysMs = REPLAY_DELAYS_MS,
  stateDir = null,
  toPlugin = null, // sends one object to the plugin; without it there are no tools
}) {
  const project = createHash('sha256').update(JSON.stringify(workspaceFolders)).digest('hex').slice(0, 16);
  const statePath = stateDir && join(stateDir, `session-${project}.json`);
  const state = statePath && readState(statePath);
  let authToken = state?.authToken;
  const connections = new Set();
  const ready = new Set(); // connections that completed the MCP handshake
  const pending = new Map(); // request id -> settle(error, result)
  const diffs = new Map(); // request id -> { connection, tabName }
  let selection = null;
  let requests = 0;

  const selectionMessage = () => ({ jsonrpc: '2.0', method: 'selection_changed', params: selection });

  /** Asks the plugin. `done(error, result)` runs once, or never if the request is dropped. */
  function ask(method, params, timeoutMs, done) {
    const id = `${process.pid}-${++requests}`;
    const timer =
      timeoutMs && setTimeout(() => settle(id, 'OpenIDEA did not answer in time'), timeoutMs).unref();
    pending.set(id, (error, result) => {
      clearTimeout(timer);
      done(error, result);
    });
    toPlugin({ type: 'request', id, method, params });
    return id;
  }

  function settle(id, error, result) {
    const done = pending.get(id);
    pending.delete(id);
    done?.(error, result);
  }

  function closeDiffs(matches) {
    let count = 0;
    for (const [id, diff] of diffs) {
      if (!matches(diff)) continue;
      diffs.delete(id);
      pending.delete(id);
      toPlugin({ type: 'request', id, method: 'closeDiff', params: {} });
      count++;
    }
    return count;
  }

  function openDiff(connection, args, reply, fail) {
    const newText = args.new_file_contents;
    if (typeof newText !== 'string' || typeof args.old_file_path !== 'string') return fail('Invalid arguments');
    let oldText = '';
    try {
      oldText = readFileSync(args.old_file_path, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') return fail(`Cannot read the file: ${error.code}`);
    }
    const params = {
      title: basename(args.new_file_path || args.old_file_path),
      path: args.new_file_path || args.old_file_path,
      oldText,
      newText,
    };
    if (Buffer.byteLength(JSON.stringify(params)) > MAX_DIFF_BYTES) return fail('The file is too large to show');

    closeDiffs((diff) => diff.connection === connection && diff.tabName === args.tab_name);
    const id = ask('openDiff', params, 0, (error, result) => {
      diffs.delete(id);
      if (error) fail(error);
      else if (result?.accept) reply(textContent('FILE_SAVED', result.text ?? newText));
      else reply(textContent('DIFF_REJECTED', String(args.tab_name)));
    });
    diffs.set(id, { connection, tabName: args.tab_name });
  }

  function callTool(connection, { name, arguments: args = {} }, reply, fail) {
    switch (toPlugin && name) {
      case 'openDiff':
        return openDiff(connection, args, reply, fail);
      case 'close_tab':
        closeDiffs((diff) => diff.connection === connection && diff.tabName === args.tab_name);
        return reply(textContent('TAB_CLOSED'));
      case 'closeAllDiffTabs': {
        const count = closeDiffs((diff) => diff.connection === connection);
        return reply(textContent(`CLOSED_${count}_DIFF_TABS`));
      }
      case 'getDiagnostics':
      case 'openFile':
        ask(name, args, REQUEST_TIMEOUT_MS, (error, result) =>
          error ? fail(error) : reply(textContent(typeof result === 'string' ? result : JSON.stringify(result))),
        );
        return;
      default:
        return fail(`Unknown tool: ${name}`);
    }
  }

  const reportClients = () => toPlugin?.({ type: 'clients', count: connections.size });

  function onMessage(connection, text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      connection.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const { id, method } = message ?? {};
    if (typeof method !== 'string') return;
    log(`received ${method}`);

    if (id === undefined) {
      if (method === 'notifications/initialized') {
        ready.add(connection);
        for (const delay of replayDelaysMs) {
          setTimeout(() => {
            if (selection && ready.has(connection)) connection.send(selectionMessage());
          }, delay).unref();
        }
      }
      return;
    }

    const reply = (result) => connection.send({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'openidea-claude-code', version: '0.2.0' },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: toPlugin ? TOOLS : [] });
      case 'tools/call':
        return callTool(connection, message.params ?? {}, reply, (reason) =>
          connection.send({ jsonrpc: '2.0', id, error: { code: -32000, message: reason } }),
        );
      default:
        connection.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Not supported: ${method}` },
        });
    }
  }

  const server = createServer((_request, response) => response.writeHead(426).end());

  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);

    if (!tokenMatches(request.headers[AUTH_HEADER], authToken)) {
      log('refused a connection: wrong or missing token');
      return refuse('401 Unauthorized');
    }
    const key = request.headers['sec-websocket-key'];
    if (!key || request.headers['sec-websocket-version'] !== '13') return refuse('400 Bad Request');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${createHash('sha1').update(key + WS_GUID).digest('base64')}`,
    ];
    // A client that offers a subprotocol fails the handshake if none is selected.
    const offered = (request.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim());
    if (offered.includes('mcp')) headers.push('Sec-WebSocket-Protocol: mcp');
    socket.write(headers.join('\r\n') + '\r\n\r\n');

    const connection = new Connection(socket, onMessage);
    connections.add(connection);
    log('client connected');
    reportClients();
    socket.on('close', () => {
      connections.delete(connection);
      ready.delete(connection);
      closeDiffs((diff) => diff.connection === connection);
      reportClients();
      log('client disconnected');
    });
    if (head.length) socket.unshift(head);
  });

  if (!state || !(await listenAgain(server, state.port))) {
    authToken = randomBytes(16).toString('hex');
    await listen(server, 0);
  }
  const { port } = server.address();
  if (statePath) {
    writePrivate(statePath, JSON.stringify({ port, authToken }));
    const refresh = () => {
      try {
        utimesSync(statePath, new Date(), new Date());
      } catch {
        // Without the file the next helper takes a new port.
      }
    };
    setInterval(refresh, STATE_REFRESH_MS).unref();
  }

  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  removeStaleLocks(lockDir);
  const lockPath = join(lockDir, `${port}.lock`);
  // The port is ours, so an existing file with this name is stale.
  writePrivate(
    lockPath,
    JSON.stringify({ pid: process.pid, workspaceFolders, ideName: IDE_NAME, transport: 'ws', authToken }),
  );
  log(`listening on 127.0.0.1:${port}`);

  let stopped = false;
  return {
    port,
    authToken,
    lockPath,
    /** `next` is the `params` object of `selection_changed`. */
    setSelection(next) {
      selection = next;
      for (const connection of ready) connection.send(selectionMessage());
    },
    /** Handles one object from the plugin. */
    fromPlugin(message) {
      if (message.type === 'selection') this.setSelection(message.params);
      else if (message.type === 'mention') {
        for (const connection of ready) {
          connection.send({ jsonrpc: '2.0', method: 'at_mentioned', params: message.params });
        }
      } else if (message.type === 'response') settle(message.id, message.error, message.result);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        unlinkSync(lockPath);
      } catch (error) {
        if (error.code !== 'ENOENT') log(`could not remove the lock file: ${error.code}`);
      }
      for (const connection of connections) connection.close(1001);
      server.close();
    },
  };
}

/** Selects the first three lines of a file, to test the helper without the IDE. */
export function fakeSelection(file) {
  const filePath = resolve(file);
  const lines = readFileSync(filePath, 'utf8').split('\n').slice(0, 3);
  return {
    text: lines.join('\n'),
    filePath,
    fileUrl: pathToFileURL(filePath).href,
    selection: {
      start: { line: 0, character: 0 },
      end: { line: lines.length - 1, character: lines.at(-1).length },
      isEmpty: false,
    },
  };
}

/** The port of the running helper of `workspace`, or null. */
export function findPort(lockDir, workspace) {
  let names = [];
  try {
    names = readdirSync(lockDir);
  } catch {
    // No IDE made the folder yet.
  }
  for (const name of names) {
    const port = /^(\d+)\.lock$/.exec(name)?.[1];
    if (!port) continue;
    try {
      const { ideName, pid, workspaceFolders } = JSON.parse(readFileSync(join(lockDir, name), 'utf8'));
      if (ideName === IDE_NAME && workspaceFolders.includes(workspace) && isRunning(pid)) return port;
    } catch {
      // Not readable or not ours.
    }
  }
  return null;
}

/** Runs Claude Code in this terminal, and ends with its exit code. */
async function launch(workspace) {
  const lockDir = join(configDir(), 'ide');
  const deadline = Date.now() + LAUNCH_WAIT_MS;
  let port = findPort(lockDir, workspace);
  while (!port && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 200));
    port = findPort(lockDir, workspace);
  }
  const env = { ...process.env };
  if (port) env.CLAUDE_CODE_SSE_PORT = port; // the right window, if more than one IDE is open
  // The native installer's folder, in case the IDE's PATH does not have it.
  env.PATH = [env.PATH, join(homedir(), '.local', 'bin')].filter(Boolean).join(delimiter);
  // On Windows `claude` can be a .cmd file, which only a shell can run. The command is constant.
  const child = spawn('claude', ['--ide'], { cwd: workspace, env, stdio: 'inherit', shell: process.platform === 'win32' });
  process.on('SIGINT', () => {}); // Ctrl+C is for Claude Code
  for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('error', () => {
    process.stderr.write('Claude Code was not found. Install it from https://claude.com/claude-code, then try again.\n');
    process.exitCode = 127;
  });
  child.on('exit', (code) => (process.exitCode = code ?? 1));
}

async function main() {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string', multiple: true },
      'fake-selection': { type: 'string' },
      'state-dir': { type: 'string' },
      launch: { type: 'boolean', default: false },
      stdio: { type: 'boolean', default: false },
    },
  });
  if (!values.workspace) {
    log('usage: helper.mjs --workspace <dir> (--stdio | --launch | --fake-selection <file>)');
    process.exit(2);
  }
  if (values.launch) return launch(resolve(values.workspace[0]));
  const fake = values['fake-selection'] && fakeSelection(values['fake-selection']);
  // Before the start, so that a signal immediately after it also removes the lock file.
  let helper = null;
  process.on('exit', () => helper?.stop());
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(0));
  }
  helper = await startHelper({
    workspaceFolders: values.workspace.map((dir) => resolve(dir)),
    stateDir: values['state-dir'] ?? null,
    toPlugin: values.stdio ? (message) => process.stdout.write(`${JSON.stringify(message)}\n`) : null,
  });
  if (fake) helper.setSelection(fake);
  if (values.stdio) {
    process.stdout.on('error', () => process.exit(0));
    createInterface({ input: process.stdin })
      .on('line', (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return log('ignored a line that is not JSON');
        }
        helper.fromPlugin(message);
      })
      .on('close', () => process.exit(0));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

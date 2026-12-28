import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findPort, startHelper } from './helper.mjs';

const HELPER = fileURLToPath(new URL('./helper.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'openidea-claude-'));
after(() => rmSync(root, { recursive: true, force: true }));

async function start(t, replayDelaysMs = [], toPlugin = null) {
  const helper = await startHelper({ workspaceFolders: ['/work'], lockDir: join(root, 'ide'), replayDelaysMs, toPlugin });
  t.after(() => helper.stop());
  return helper;
}

/** Node's own WebSocket client, with a queue of received messages. */
async function open(helper, token = helper.authToken) {
  const ws = new WebSocket(`ws://127.0.0.1:${helper.port}`, {
    protocols: ['mcp'],
    headers: { 'x-claude-code-ide-authorization': token },
  });
  const received = [];
  const waiting = [];
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    waiting.length ? waiting.shift()(message) : received.push(message);
  });
  await new Promise((done, fail) => {
    ws.addEventListener('open', done);
    ws.addEventListener('error', () => fail(new Error('refused')));
  });
  return {
    ws,
    send: (message) => ws.send(JSON.stringify({ jsonrpc: '2.0', ...message })),
    next: () => (received.length ? received.shift() : new Promise((done) => waiting.push(done))),
  };
}

const select = (text) => ({
  text,
  filePath: '/work/a.txt',
  fileUrl: 'file:///work/a.txt',
  selection: { start: { line: 0, character: 0 }, end: { line: 0, character: text.length }, isEmpty: !text },
});

test('the lock file is complete, private, and removed on stop', async (t) => {
  const helper = await start(t);
  const lock = JSON.parse(readFileSync(helper.lockPath, 'utf8'));
  assert.deepEqual(lock, {
    pid: process.pid,
    workspaceFolders: ['/work'],
    ideName: 'OpenIDEA',
    transport: 'ws',
    authToken: helper.authToken,
  });
  assert.equal(statSync(helper.lockPath).mode & 0o777, 0o600);
  helper.stop();
  assert.equal(existsSync(helper.lockPath), false);
});

test('a wrong token is refused', async (t) => {
  const helper = await start(t);
  await assert.rejects(open(helper, 'wrong'), /refused/);
  await assert.rejects(open(helper, 'x'.repeat(32)), /refused/);
});

test('MCP handshake, then the current and later selections', async (t) => {
  const helper = await start(t, [0]);
  helper.setSelection(select('first'));
  const client = await open(helper);
  assert.equal(client.ws.protocol, 'mcp');

  client.send({ id: 0, method: 'initialize', params: {} });
  const init = await client.next();
  assert.equal(init.id, 0);
  assert.equal(init.result.protocolVersion, '2025-03-26');

  client.send({ method: 'notifications/initialized' });
  const first = await client.next();
  assert.equal(first.method, 'selection_changed');
  assert.equal(first.params.text, 'first');

  client.send({ id: 1, method: 'tools/list' });
  assert.deepEqual((await client.next()).result, { tools: [] });

  client.send({ id: 2, method: 'tools/call', params: { name: 'openDiff' } });
  assert.equal((await client.next()).error.code, -32000);

  helper.setSelection(select(''));
  assert.equal((await client.next()).params.selection.isEmpty, true);
  client.ws.close();
});

test('16-bit and 64-bit frame lengths work in both directions', async (t) => {
  const helper = await start(t);
  const client = await open(helper);
  client.send({ method: 'notifications/initialized' });
  for (const size of [125, 126, 65535, 65536, 300_000]) {
    client.send({ id: size, method: 'ping', params: { pad: 'é'.repeat(size) } });
    assert.equal((await client.next()).id, size);
    helper.setSelection(select('é'.repeat(size)));
    assert.equal((await client.next()).params.text.length, size);
  }
  client.ws.close();
});

test('fragmented messages and frames split across packets work', async (t) => {
  const helper = await start(t);
  const socket = connect(helper.port, '127.0.0.1');
  t.after(() => socket.destroy());
  socket.write(
    'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
      `x-claude-code-ide-authorization: ${helper.authToken}\r\n\r\n`,
  );
  const [head] = await once(socket, 'data');
  assert.match(head.toString(), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);

  const frame = (first, text) =>
    Buffer.concat([Buffer.from([first, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);
  const bytes = Buffer.concat([
    frame(0x01, '{"jsonrpc":"2.0","id":7,'),
    frame(0x80, '"method":"ping"}'),
  ]);
  const answer = once(socket, 'data');
  socket.setNoDelay(true);
  for (const byte of bytes) {
    socket.write(Buffer.from([byte]));
    await new Promise(setImmediate);
  }
  const [data] = await answer;
  assert.equal(JSON.parse(data.subarray(2).toString()).id, 7);
});

test('SIGTERM removes the lock file, and the log has no selected text or token', async () => {
  const config = join(root, 'config');
  const child = spawn(process.execPath, [HELPER, '--workspace', root, '--fake-selection', HELPER], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: config },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', (chunk) => (output += chunk));
  while (!output.includes('listening')) await once(child.stderr, 'data');

  const [name] = readdirSync(join(config, 'ide'));
  const { authToken, pid } = JSON.parse(readFileSync(join(config, 'ide', name), 'utf8'));
  assert.equal(pid, child.pid);
  child.kill('SIGTERM');
  await once(child, 'exit');
  assert.deepEqual(readdirSync(join(config, 'ide')), []);
  assert.equal(output.includes(authToken), false);
  assert.equal(output.includes('#!/usr/bin/env'), false);
});

/** A helper whose plugin side is a queue of requests. */
async function startWithPlugin(t) {
  const sent = [];
  const waiting = [];
  const helper = await start(t, [], (message) => {
    if (message.type !== 'request') return;
    waiting.length ? waiting.shift()(message) : sent.push(message);
  });
  const client = await open(helper);
  t.after(() => client.ws.close());
  const request = () => (sent.length ? sent.shift() : new Promise((done) => waiting.push(done)));
  const call = (id, name, args) => client.send({ id, method: 'tools/call', params: { name, arguments: args } });
  return { helper, client, request, call };
}

const texts = (message) => message.result.content.map((part) => part.text);

test('a diff can be accepted, rejected, and closed by Claude', async (t) => {
  const { helper, client, request, call } = await startWithPlugin(t);
  const file = join(root, 'diff.txt');
  writeFileSync(file, 'old\n');
  const diff = (tab_name) => ({ old_file_path: file, new_file_path: file, new_file_contents: 'new\n', tab_name });

  call(1, 'openDiff', diff('a'));
  const first = await request();
  assert.deepEqual(first.params, { title: 'diff.txt', path: file, oldText: 'old\n', newText: 'new\n' });
  helper.fromPlugin({ type: 'response', id: first.id, result: { accept: true } });
  assert.deepEqual(texts(await client.next()), ['FILE_SAVED', 'new\n']);

  call(6, 'openDiff', diff('edited'));
  helper.fromPlugin({ type: 'response', id: (await request()).id, result: { accept: true, text: '' } });
  assert.deepEqual(texts(await client.next()), ['FILE_SAVED', '']);

  call(2, 'openDiff', diff('b'));
  helper.fromPlugin({ type: 'response', id: (await request()).id, result: { accept: false } });
  assert.equal(texts(await client.next())[0], 'DIFF_REJECTED');

  call(3, 'openDiff', diff('c'));
  const third = await request();
  call(4, 'close_tab', { tab_name: 'c' });
  assert.deepEqual(await request(), { type: 'request', id: third.id, method: 'closeDiff', params: {} });
  assert.deepEqual(texts(await client.next()), ['TAB_CLOSED']);
  helper.fromPlugin({ type: 'response', id: third.id, result: { accept: true } }); // too late: no effect
  client.send({ id: 5, method: 'ping' });
  assert.equal((await client.next()).id, 5);
});

test('a new file has an empty old side, and a very large diff is refused', async (t) => {
  const { client, request, call } = await startWithPlugin(t);
  const path = join(root, 'missing.txt');
  call(1, 'openDiff', { old_file_path: path, new_file_path: path, new_file_contents: 'x', tab_name: 'n' });
  assert.equal((await request()).params.oldText, '');
  const large = 'x'.repeat(600_000);
  call(2, 'openDiff', { old_file_path: path, new_file_path: path, new_file_contents: large, tab_name: 'l' });
  assert.match((await client.next()).error.message, /too large/);
});

test('diffs are closed when Claude disconnects', async (t) => {
  const { client, request, call } = await startWithPlugin(t);
  const path = join(root, 'missing.txt');
  call(1, 'openDiff', { old_file_path: path, new_file_path: path, new_file_contents: 'x', tab_name: 'n' });
  const { id } = await request();
  client.ws.close();
  assert.deepEqual(await request(), { type: 'request', id, method: 'closeDiff', params: {} });
});

test('a file reference is sent to Claude', async (t) => {
  const { helper, client } = await startWithPlugin(t);
  client.send({ method: 'notifications/initialized' });
  client.send({ id: 1, method: 'ping' });
  await client.next();
  const params = { filePath: '/work/a.txt', lineStart: 1, lineEnd: 3 };
  helper.fromPlugin({ type: 'mention', params });
  assert.deepEqual(await client.next(), { jsonrpc: '2.0', method: 'at_mentioned', params });
});

test('diagnostics and errors from the plugin reach Claude', async (t) => {
  const { helper, client, request, call } = await startWithPlugin(t);
  call(1, 'getDiagnostics', { uri: 'file:///a' });
  helper.fromPlugin({ type: 'response', id: (await request()).id, result: [] });
  assert.deepEqual(texts(await client.next()), ['[]']);
  call(2, 'openFile', { filePath: '/a' });
  helper.fromPlugin({ type: 'response', id: (await request()).id, error: 'no such file' });
  assert.equal((await client.next()).error.message, 'no such file');
});

test('only stale OpenIDEA lock files are removed', async (t) => {
  const dir = join(root, 'ide');
  mkdirSync(dir, { recursive: true });
  const ended = spawn(process.execPath, ['-e', '']);
  await once(ended, 'exit');
  const write = (name, ideName, pid) => writeFileSync(join(dir, name), JSON.stringify({ ideName, pid }));
  write('1.lock', 'OpenIDEA', ended.pid);
  write('2.lock', 'PhpStorm', ended.pid);
  write('3.lock', 'OpenIDEA', process.pid);
  await start(t);
  const names = readdirSync(dir);
  assert.equal(names.includes('1.lock'), false);
  assert.equal(names.includes('2.lock'), true);
  assert.equal(names.includes('3.lock'), true);
});

test('with --stdio the helper takes selections and ends with its input', async () => {
  const config = join(root, 'stdio');
  const child = spawn(process.execPath, [HELPER, '--workspace', root, '--stdio'], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: config },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let log = '';
  child.stderr.on('data', (chunk) => (log += chunk));
  while (!log.includes('listening')) await once(child.stderr, 'data');
  const [name] = readdirSync(join(config, 'ide'));
  const { authToken } = JSON.parse(readFileSync(join(config, 'ide', name), 'utf8'));
  const clients = once(child.stdout, 'data');
  const client = await open({ port: parseInt(name), authToken });
  assert.deepEqual(JSON.parse((await clients)[0]), { type: 'clients', count: 1 });

  client.send({ method: 'notifications/initialized' });
  client.send({ id: 1, method: 'ping' });
  await client.next();
  child.stdin.write(`not json\n${JSON.stringify({ type: 'selection', params: select('héllo') })}\n`);
  assert.equal((await client.next()).params.text, 'héllo');
  child.stdin.end();
  await once(child, 'exit');
  assert.deepEqual(readdirSync(join(config, 'ide')), []);
});

test('a helper that starts again soon keeps its port and token', async (t) => {
  const stateDir = join(root, 'state');
  mkdirSync(stateDir);
  const run = async (folder) => {
    const helper = await startHelper({ workspaceFolders: [folder], lockDir: join(root, 'ide'), stateDir });
    t.after(() => helper.stop());
    return helper;
  };
  const same = (a, b) => a.port === b.port && a.authToken === b.authToken;
  const first = await run('/one');
  const [state] = readdirSync(stateDir);
  assert.equal(statSync(join(stateDir, state)).mode & 0o777, 0o600);
  first.stop();
  const second = await run('/one');
  assert.ok(same(first, second));
  assert.ok(existsSync(second.lockPath));

  const other = await run('/two');
  assert.ok(!same(first, other));

  const busy = await run('/one'); // the port is in use
  assert.notEqual(busy.port, second.port);
  assert.notEqual(busy.authToken, second.authToken);
  busy.stop();

  const old = new Date(Date.now() - 6 * 60_000);
  utimesSync(join(stateDir, state), old, old);
  const late = await run('/one');
  assert.notEqual(late.authToken, busy.authToken);
});

test('--launch runs claude in the project, connected to its helper', { skip: process.platform === 'win32' }, async (t) => {
  const config = join(root, 'launch-config');
  const bin = join(root, 'bin');
  const project = join(root, 'project');
  for (const dir of [bin, project]) mkdirSync(dir);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "$@|$CLAUDE_CODE_SSE_PORT|$PWD"\nexit 3\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const helper = await startHelper({ workspaceFolders: [project], lockDir: join(config, 'ide') });
  t.after(() => helper.stop());
  assert.equal(findPort(join(config, 'ide'), '/other'), null);

  const child = spawn(process.execPath, [HELPER, '--launch', '--workspace', project], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, PATH: `${bin}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const [code] = await once(child, 'close');
  assert.equal(code, 3);
  const [args, port, cwd] = output.trim().split('|');
  assert.deepEqual([args, port], ['--ide', String(helper.port)]);
  assert.ok(cwd.endsWith('/project'));
});

// Integration tests: Linux host mode (fake Xvfb / x11vnc / Freebuff on PATH).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {
  api,
  openSse,
  waitUntil,
  pidAlive,
  pidsFor,
  allFakePids,
  wsClientFrame,
  parseServerFrames,
  createTestApp,
  makeTempRoot,
  installTools,
  SHIM_TOOLS,
  FAKE_DEB
} from './helpers.js';
import { sleep } from '../src/util.js';

// ---------- small WebSocket/RFB test client ----------

class WsReader {
  constructor(ws) {
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    ws.addEventListener('message', (event) => {
      this.buf = Buffer.concat([this.buf, Buffer.from(event.data)]);
      const waiters = this.waiters;
      this.waiters = [];
      for (const wake of waiters) wake();
    });
  }

  async read(n, timeoutMs = 5000) {
    const start = Date.now();
    while (this.buf.length < n) {
      const left = timeoutMs - (Date.now() - start);
      if (left <= 0) throw new Error(`WS read timeout: have ${this.buf.length}, need ${n}`);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`WS read timeout: have ${this.buf.length}, need ${n}`)), left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }
}

async function wsOpen(url) {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')), { once: true });
  });
  return ws;
}

async function rfbConnect(ws) {
  const reader = new WsReader(ws);
  const version = await reader.read(12);
  assert.equal(version.toString(), 'RFB 003.008\n');
  ws.send(Buffer.from('RFB 003.008\n'));
  const count = (await reader.read(1))[0];
  const types = await reader.read(count);
  assert.deepEqual([...types], [1]);
  ws.send(Buffer.from([1]));
  const securityResult = await reader.read(4);
  assert.deepEqual([...securityResult], [0, 0, 0, 0]);
  ws.send(Buffer.from([1])); // ClientInit: shared
  const init = await reader.read(24);
  const width = init.readUInt16BE(0);
  const height = init.readUInt16BE(2);
  const nameLen = init.readUInt32BE(20);
  const name = (await reader.read(nameLen)).toString();
  return { reader, width, height, name };
}

function rawUpgrade(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers
      }
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, upgraded: true });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode, upgraded: false });
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitHostPhase(app, phase, timeout = 9000) {
  return waitUntil(() => app.app.snapshot().host.phase === phase, { timeout, label: `host phase ${phase}` });
}

function entriesFor(app, cmdId) {
  return app.logbus.entries.filter((e) => e.cmdId === cmdId);
}

async function waitCommand(app, sse, cmdId, timeout = 5000) {
  return sse.waitFor((ev) => ev.event === 'log' && ev.data.cmdId === cmdId && ev.data.kind === 'exit', timeout, `exit of ${cmdId}`);
}

// ---------- tests ----------

test('panel, static files, state API and origin check', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());

  const home = await api(ctx.port, 'GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(home.text, /Freebuff <span>Host<\/span>/);
  assert.match(home.text, /Console/);
  assert.match(home.text, /VNC server/);

  assert.equal((await api(ctx.port, 'GET', '/styles.css')).status, 200);
  assert.match((await api(ctx.port, 'GET', '/app.js')).headers.get('content-type'), /javascript/);
  assert.match((await api(ctx.port, 'GET', '/vnc')).text, /Freebuff VNC/);
  assert.equal((await api(ctx.port, 'GET', '/vnc.js')).status, 200);
  assert.equal((await api(ctx.port, 'GET', '/favicon.svg')).status, 200);
  assert.equal((await api(ctx.port, 'GET', '/does-not-exist.js')).status, 404);
  assert.equal((await api(ctx.port, 'GET', '/package.json')).status, 404);
  assert.equal((await api(ctx.port, 'GET', '/../package.json')).status, 404);
  assert.equal((await api(ctx.port, 'GET', '/..%2fpackage.json')).status, 404);

  const state = await api(ctx.port, 'GET', '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.platform.isAndroid, false);
  assert.equal(state.json.platform.containerMode, 'host');
  assert.equal(state.json.host.phase, 'off');
  assert.equal(state.json.host.vncEnabled, true);
  assert.equal(state.json.dataDir, fs.realpathSync(ctx.dataDir));
  assert.equal(state.json.dataDirWarning, null);
  assert.equal(state.json.setup.ready, null);
  assert.equal(state.json.setup.checkedAt, null);
  assert.deepEqual(state.json.setup.steps.map((s) => s.id), ['deps', 'app']);
  assert.deepEqual(state.json.app.freebuffVersion, '0.0.212');

  assert.equal((await api(ctx.port, 'GET', '/api/nope')).status, 404);
  assert.equal((await api(ctx.port, 'POST', '/api/command', { command: '' })).status, 400);

  // Cross-origin browser requests are blocked; same-origin and non-browser clients work.
  const evil = await api(ctx.port, 'POST', '/api/command', { command: 'echo evil' }, { Origin: 'http://evil.example' });
  assert.equal(evil.status, 403);
  const good = await api(ctx.port, 'POST', '/api/command', { command: 'echo origin-ok' }, { Origin: `http://127.0.0.1:${ctx.port}` });
  assert.equal(good.status, 202);
  await waitUntil(() => ctx.app.logbus.entries.some((e) => e.text === 'origin-ok'), { label: 'origin-ok output' });

  // Behind a reverse proxy / tunnel that rewrites Host, same-origin requests still work.
  const proxied = await api(
    ctx.port,
    'POST',
    '/api/command',
    { command: 'echo proxied-ok' },
    { Origin: 'https://panel.example', 'X-Forwarded-Host': 'panel.example' }
  );
  assert.equal(proxied.status, 202);
  await waitUntil(() => ctx.app.logbus.entries.some((e) => e.text === 'proxied-ok'), { label: 'proxied-ok output' });
  const sameOriginTunnel = await api(
    ctx.port,
    'POST',
    '/api/command',
    { command: 'echo tunnel-ok' },
    { Origin: 'https://tunnel.example', 'Sec-Fetch-Site': 'same-origin' }
  );
  assert.equal(sameOriginTunnel.status, 202);
  await waitUntil(() => ctx.app.logbus.entries.some((e) => e.text === 'tunnel-ok'), { label: 'tunnel-ok output' });
  // Cross-site browser requests stay blocked even with a forwarded host header.
  const crossSite = await api(
    ctx.port,
    'POST',
    '/api/command',
    { command: 'echo cross-site-evil' },
    { Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site', 'X-Forwarded-Host': 'panel.example' }
  );
  assert.equal(crossSite.status, 403);

  // The fake log must never show the blocked command.
  assert.ok(!ctx.fakeLog().includes('evil'));
});

test('setup check + host on/off with VNC, real VNC handshake through the proxy', async (t) => {
  const ctx = await createTestApp();
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });

  const hello = await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  assert.equal(hello.data.state.host.phase, 'off');
  assert.ok(hello.data.entries.length >= 3);
  assert.ok(hello.data.entries.some((e) => /Freebuff Host v/.test(e.text)));
  assert.ok(hello.data.entries.some((e) => /Data folder:/.test(e.text)));

  const check = await api(ctx.port, 'POST', '/api/setup/check', {});
  assert.equal(check.status, 200);
  assert.equal(check.json.state.setup.ready, true);
  assert.equal(check.json.state.setup.error, null);
  const steps = check.json.state.setup.steps;
  assert.deepEqual(steps.map((s) => s.id), ['deps', 'app']);
  assert.ok(steps.every((s) => s.ok === true));

  // Turn the host on.
  const on = await api(ctx.port, 'POST', '/api/host/on', {});
  assert.equal(on.status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on');
  const snap = ctx.app.snapshot().host;
  assert.equal(snap.phase, 'on');
  assert.equal(snap.freebuffRunning, true);
  assert.equal(snap.displayRunning, true);
  assert.equal(snap.vncRunning, true);
  assert.ok(snap.vncPort >= 5900);
  assert.equal(snap.vncError, null);
  assert.equal(snap.lastError, null);

  const log = ctx.fakeLog();
  const lines = log.trim().split('\n');
  assert.ok(lines.some((l) => l.startsWith('Xvfb pid=')));
  assert.ok(lines.some((l) => l.startsWith('freebuff pid=')));
  assert.ok(lines.some((l) => l.startsWith('x11vnc pid=')));

  const idxX = lines.findIndex((l) => l.startsWith('Xvfb pid='));
  const idxF = lines.findIndex((l) => l.startsWith('freebuff pid='));
  const idxV = lines.findIndex((l) => l.startsWith('x11vnc pid='));
  assert.ok(idxX < idxF && idxF < idxV, 'services start in order: display, Freebuff, VNC');

  const xvfbLine = lines[idxX];
  assert.match(xvfbLine, /"-screen","0","1280x800x24","-nolisten","tcp"/);
  const displayMatch = /^Xvfb pid=\d+ args=\[":(\d+)"/.exec(xvfbLine);
  assert.ok(displayMatch, 'Xvfb display arg present');
  const display = `:${displayMatch[1]}`;

  const dataReal = fs.realpathSync(ctx.dataDir);
  const freebuffLine = lines[idxF];
  assert.match(freebuffLine, /args=\["--no-sandbox","--disable-gpu","--disable-dev-shm-usage"\]/);
  assert.ok(freebuffLine.includes(`HOME=${dataReal}/home`), 'HOME is in the data folder');
  assert.ok(freebuffLine.includes(`XDG_CONFIG_HOME=${dataReal}/home/.config`), 'config is in the data folder');
  assert.ok(freebuffLine.includes(`XDG_CACHE_HOME=${dataReal}/home/.cache`), 'cache is in the data folder');
  assert.ok(freebuffLine.includes(`DISPLAY=${display}`));
  assert.ok(fs.statSync(path.join(ctx.dataDir, 'home', '.config')).isDirectory());
  assert.equal(fs.statSync(path.join(ctx.dataDir, 'run', 'xdg')).mode & 0o777, 0o700);

  const vncLine = lines[idxV];
  assert.ok(
    vncLine.includes(
      `["-display","${display}","-localhost","-forever","-shared","-rfbport","${snap.vncPort}","-noshm","-nopw"]`
    ),
    `unexpected x11vnc args: ${vncLine}`
  );

  // Console entries from the host services.
  const texts = ctx.app.logbus.entries.map((e) => e.text);
  assert.ok(texts.some((x) => x.startsWith(`Virtual display ${display} is ready`)));
  assert.ok(texts.includes('Freebuff is running.'));
  assert.ok(texts.includes('Host is on.'));
  assert.ok(texts.some((x) => x === `VNC server is listening on 127.0.0.1:${snap.vncPort}.`));
  await sleep(50);
  const logFile = fs.readFileSync(path.join(ctx.dataDir, 'logs', 'host.log'), 'utf8');
  assert.match(logFile, /\[app\] Freebuff is running\./);
  assert.match(logFile, /\[vnc\] VNC server is listening/);

  // Real RFB session through the built-in WebSocket proxy.
  const ws = await wsOpen(`ws://127.0.0.1:${ctx.port}/websockify`);
  const rfb = await rfbConnect(ws);
  assert.equal(rfb.width, 320);
  assert.equal(rfb.height, 200);
  assert.equal(rfb.name, 'fake-x11vnc');

  // SetEncodings: Raw, CopyRect, DesktopSize.
  const enc = Buffer.alloc(16);
  enc[0] = 2;
  enc.writeUInt16BE(3, 2);
  enc.writeInt32BE(0, 4);
  enc.writeInt32BE(1, 8);
  enc.writeInt32BE(-223, 12);
  ws.send(enc);

  // Non-incremental update request -> one full Raw frame (256 KB; big WebSocket frames).
  const reqBuf = Buffer.alloc(10);
  reqBuf[0] = 3;
  reqBuf[1] = 0;
  reqBuf.writeUInt16BE(0, 2);
  reqBuf.writeUInt16BE(0, 4);
  reqBuf.writeUInt16BE(rfb.width, 6);
  reqBuf.writeUInt16BE(rfb.height, 8);
  ws.send(reqBuf);
  const header = await rfb.reader.read(4);
  assert.equal(header[0], 0);
  assert.equal(header.readUInt16BE(2), 1);
  const rect = await rfb.reader.read(12);
  assert.equal(rect.readUInt16BE(0), 0);
  assert.equal(rect.readUInt16BE(2), 0);
  assert.equal(rect.readUInt16BE(4), 320);
  assert.equal(rect.readUInt16BE(6), 200);
  assert.equal(rect.readInt32BE(8), 0);
  const pixels = await rfb.reader.read(320 * 200 * 4, 8000);
  assert.deepEqual([...pixels.subarray(0, 4)], [0x80, 0, 0, 0]); // blue, green 0, red 0
  assert.deepEqual([...pixels.subarray(pixels.length - 4)], [0x80, 255, 255, 0]); // blue, green 255, red 255

  // Keyboard + pointer events are forwarded to x11vnc.
  const key = Buffer.alloc(8);
  key[0] = 4;
  key[1] = 1;
  key.writeUInt32BE(0x61, 4); // 'a' down
  ws.send(key);
  key[1] = 0;
  ws.send(key);
  const ptr = Buffer.alloc(6);
  ptr[0] = 5;
  ptr[1] = 1;
  ptr.writeUInt16BE(5, 2);
  ptr.writeUInt16BE(6, 4);
  ws.send(ptr);
  ptr[1] = 0;
  ws.send(ptr);

  await waitUntil(() => /x11vnc key pid=\d+ down=1 keysym=97/.test(ctx.fakeLog()), { label: 'key event logged' });
  await waitUntil(() => /x11vnc pointer pid=\d+ mask=1 x=5 y=6/.test(ctx.fakeLog()), { label: 'pointer event logged' });
  await waitUntil(() => ctx.app.logbus.entries.some((e) => e.source === 'vnc' && e.text === 'VNC viewer connected.'), { label: 'viewer connect log' });

  // ---- VNC off while the host is on ----
  const oldVncPid = pidsFor(ctx.fakeLog(), 'x11vnc').at(-1);
  const vncOff = await api(ctx.port, 'POST', '/api/vnc', { enabled: false });
  assert.equal(vncOff.status, 200);
  assert.equal(vncOff.json.state.host.vncRunning, false);
  assert.equal(vncOff.json.state.host.vncEnabled, false);
  assert.equal(vncOff.json.state.host.on, true);
  await waitUntil(() => !pidAlive(oldVncPid), { label: 'x11vnc stopped' });
  await new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.addEventListener('close', resolve, { once: true });
    setTimeout(resolve, 3000);
  });
  assert.equal(ws.readyState, WebSocket.CLOSED, 'viewer connection closes when VNC stops');
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'settings.json'), 'utf8')).vnc, false);
  assert.equal((await rawUpgrade(ctx.port, '/websockify')).status, 503);

  // ---- VNC back on ----
  const vncOn = await api(ctx.port, 'POST', '/api/vnc', { enabled: true });
  assert.equal(vncOn.status, 200);
  assert.equal(vncOn.json.state.host.vncRunning, true);
  const newPort = vncOn.json.state.host.vncPort;
  assert.ok(newPort >= 5900);
  assert.ok(pidsFor(ctx.fakeLog(), 'x11vnc').length >= 2);
  const ws2 = await wsOpen(`ws://127.0.0.1:${ctx.port}/websockify`);
  const rfb2 = await rfbConnect(ws2);
  assert.equal(rfb2.name, 'fake-x11vnc');
  assert.equal((await rawUpgrade(ctx.port, '/websockify', { Origin: 'http://evil.example' })).status, 403);
  // An origin listed in FBH_EXTRA_ORIGINS (for tunnels that rewrite Host) may connect.
  assert.equal((await rawUpgrade(ctx.port, '/websockify', { Origin: 'https://panel.example' })).status, 101);
  assert.equal((await rawUpgrade(ctx.port, '/wrong')).status, 404);
  assert.equal((await rawUpgrade(ctx.port, '/websockify')).status, 101);
  ws2.close();

  // ---- Host off kills every process ----
  const off = await api(ctx.port, 'POST', '/api/host/off', {});
  assert.equal(off.status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off');
  const pids = allFakePids(ctx.fakeLog()).map((p) => p.pid);
  assert.ok(pids.length >= 4);
  await waitUntil(() => pids.every((pid) => !pidAlive(pid)), { timeout: 5000, label: 'all fake processes stopped' });
  assert.equal(fs.existsSync(`/tmp/.X${displayMatch[1]}-lock`), false);
  assert.equal(fs.existsSync(`/tmp/.X11-unix/X${displayMatch[1]}`), false);
  const final = ctx.app.snapshot().host;
  assert.equal(final.phase, 'off');
  assert.equal(final.freebuffRunning, false);
  assert.equal(final.vncRunning, false);
  assert.equal(final.vncPort, null);
  assert.ok(ctx.app.logbus.entries.some((e) => e.text === 'Freebuff stopped.'));
  assert.ok(ctx.app.logbus.entries.some((e) => e.text === 'VNC server stopped.'));
  assert.ok(ctx.app.logbus.entries.some((e) => e.text === 'Host is off.'));

  // Turning off twice is harmless; VNC preference while off is remembered.
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 200);
  const prefOff = await api(ctx.port, 'POST', '/api/vnc', { enabled: false });
  assert.equal(prefOff.status, 200);
  assert.equal(prefOff.json.state.host.vncRunning, false);
  assert.equal(prefOff.json.state.host.vncEnabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'settings.json'), 'utf8')).vnc, false);

  // Next start with VNC preference off: no x11vnc.
  const vncCountBefore = pidsFor(ctx.fakeLog(), 'x11vnc').length;
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on without vnc');
  const host2 = ctx.app.snapshot().host;
  assert.equal(host2.vncRunning, false);
  assert.equal(host2.freebuffRunning, true);
  assert.equal(pidsFor(ctx.fakeLog(), 'x11vnc').length, vncCountBefore);
  assert.equal((await rawUpgrade(ctx.port, '/websockify')).status, 503);
  // Turning VNC on while running starts it.
  const startedVnc = await api(ctx.port, 'POST', '/api/vnc', { enabled: true });
  assert.equal(startedVnc.json.state.host.vncRunning, true);
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off 2');
});

test('console runs commands in Linux, streams output and reports exit codes', async (t) => {
  const ctx = await createTestApp();
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');

  // Echo and quoting.
  const r1 = await api(ctx.port, 'POST', '/api/command', { command: `printf '%s\\n' "a b" 'c d'` });
  assert.equal(r1.status, 202);
  assert.equal(r1.json.target, 'linux');
  await waitCommand(ctx, sse, r1.json.id);
  const e1 = entriesFor(ctx.app, r1.json.id);
  assert.equal(e1[0].kind, 'cmd');
  assert.equal(e1[0].source, 'linux');
  assert.equal(e1[0].text, `printf '%s\\n' "a b" 'c d'`);
  assert.deepEqual(e1.filter((e) => e.kind === 'out').map((e) => e.text), ['a b', 'c d']);
  const exit1 = e1.find((e) => e.kind === 'exit');
  assert.equal(exit1.exitCode, 0);
  assert.match(exit1.text, /^exit 0 · /);

  // Default working directory is the data folder.
  const r2 = await api(ctx.port, 'POST', '/api/command', { command: 'pwd' });
  await waitCommand(ctx, sse, r2.json.id);
  const out2 = entriesFor(ctx.app, r2.json.id).filter((e) => e.kind === 'out').map((e) => e.text);
  assert.deepEqual(out2, [fs.realpathSync(ctx.dataDir)]);

  // Explicit linux prefix still works.
  const r3 = await api(ctx.port, 'POST', '/api/command', { command: 'linux echo routed-linux' });
  await waitCommand(ctx, sse, r3.json.id);
  assert.equal(entriesFor(ctx.app, r3.json.id).find((e) => e.kind === 'out').text, 'routed-linux');

  // Multi-line commands.
  const r4 = await api(ctx.port, 'POST', '/api/command', { command: 'echo one\necho two' });
  await waitCommand(ctx, sse, r4.json.id);
  assert.deepEqual(entriesFor(ctx.app, r4.json.id).filter((e) => e.kind === 'out').map((e) => e.text), ['one', 'two']);

  // Unknown command -> stderr + non-zero exit.
  const r5 = await api(ctx.port, 'POST', '/api/command', { command: 'definitely-not-a-real-command-xyz' });
  assert.equal(r5.status, 202);
  await waitCommand(ctx, sse, r5.json.id);
  const e5 = entriesFor(ctx.app, r5.json.id);
  const exit5 = e5.find((e) => e.kind === 'exit');
  assert.notEqual(exit5.exitCode, 0);
  assert.ok(e5.some((e) => e.kind === 'err'));
  assert.match(exit5.text, /^exit [1-9]/);

  // android prefix on a Linux host is rejected cleanly.
  const bad = await api(ctx.port, 'POST', '/api/command', { command: 'android whoami' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /android target is only available/i);
  assert.equal((await api(ctx.port, 'POST', '/api/command', { command: '   ' })).status, 400);

  // Large output (250 lines) arrives completely and in order.
  const r6 = await api(ctx.port, 'POST', '/api/command', { command: 'seq 1 250' });
  await waitCommand(ctx, sse, r6.json.id, 8000);
  const outs = entriesFor(ctx.app, r6.json.id).filter((e) => e.kind === 'out').map((e) => e.text);
  assert.equal(outs.length, 250);
  assert.equal(outs[0], '1');
  assert.equal(outs[249], '250');

  // Concurrent commands both finish, and the quick one is not blocked by the slow one.
  const slow = await api(ctx.port, 'POST', '/api/command', { command: 'sleep 0.3 && echo slow-done' });
  const fast = await api(ctx.port, 'POST', '/api/command', { command: 'echo fast-done' });
  await waitCommand(ctx, sse, fast.json.id);
  await waitCommand(ctx, sse, slow.json.id);
  const order = ctx.app.logbus.entries.filter((e) => e.cmdId === slow.json.id || e.cmdId === fast.json.id);
  const fastExit = order.findIndex((e) => e.cmdId === fast.json.id && e.kind === 'exit');
  const slowExit = order.findIndex((e) => e.cmdId === slow.json.id && e.kind === 'exit');
  assert.ok(fastExit >= 0 && slowExit >= 0 && fastExit < slowExit, 'quick command finishes first');

  // A command that backgrounds a child still reports its exit promptly.
  const bg = await api(ctx.port, 'POST', '/api/command', { command: 'sleep 0.6 & echo bg-started' });
  const bgStart = Date.now();
  const bgExit = await waitCommand(ctx, sse, bg.json.id, 3000);
  assert.ok(Date.now() - bgStart < 900, 'exit reported without waiting for the background child');
  assert.match(bgExit.data.text, /^exit 0/);
  assert.ok(entriesFor(ctx.app, bg.json.id).some((e) => e.text === 'bg-started'));

  // Stored in the data folder log file.
  await sleep(80);
  const logFile = fs.readFileSync(path.join(ctx.dataDir, 'logs', 'host.log'), 'utf8');
  assert.match(logFile, /\[linux\] echo one/);
  assert.match(logFile, /\[linux\] 250/);
  assert.ok(ctx.app.logbus.entries.some((e) => e.kind === 'cmd' && e.text === 'seq 1 250'));
});

test('Freebuff crash at startup and later are handled and cleaned up', async (t) => {
  const a = await createTestApp({ env: { FAKE_FREEBUFF_EXIT_NOW: '1' } });
  t.after(() => a.close());
  const ra = await api(a.port, 'POST', '/api/host/on', {});
  assert.equal(ra.status, 202);
  await waitUntil(() => a.app.snapshot().host.phase === 'off' && a.app.snapshot().host.lastError, { timeout: 9000, label: 'startup failure' });
  assert.match(a.app.snapshot().host.lastError, /stopped during startup/i);
  await waitUntil(() => allFakePids(a.fakeLog()).every((p) => !pidAlive(p.pid)), { timeout: 5000, label: 'startup crash cleanup' });
  assert.equal(a.app.snapshot().host.freebuffRunning, false);

  const b = await createTestApp({ env: { FAKE_FREEBUFF_CRASH_AFTER_MS: '600' } });
  t.after(() => b.close());
  const sseB = openSse(b.port);
  t.after(() => sseB.close());
  await sseB.waitFor((ev) => ev.event === 'hello', 4000, 'hello b');
  assert.equal((await api(b.port, 'POST', '/api/host/on', {})).status, 202);
  await sseB.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on b');
  await sseB.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'crash turns host off');
  const hb = b.app.snapshot().host;
  assert.match(hb.lastError, /Freebuff stopped unexpectedly \(exit code 4\)/);
  await waitUntil(() => allFakePids(b.fakeLog()).every((p) => !pidAlive(p.pid)), { timeout: 5000, label: 'crash cleanup' });
  assert.ok(b.app.logbus.entries.some((e) => e.text === 'Host is off.'));
  assert.equal((await api(b.port, 'POST', '/api/host/off', {})).status, 200);
});

test('VNC failure keeps the host on and shows the error', async (t) => {
  const ctx = await createTestApp({ env: { FAKE_X11VNC_FAIL: '1' } });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on');
  const h = ctx.app.snapshot().host;
  assert.equal(h.freebuffRunning, true);
  assert.equal(h.vncRunning, false);
  assert.equal(h.vncPort, null);
  assert.match(h.vncError, /x11vnc/);
  assert.equal(h.lastError, null);
  assert.ok(ctx.app.logbus.entries.some((e) => e.source === 'vnc' && /VNC failed to start/.test(e.text)));
  assert.equal((await rawUpgrade(ctx.port, '/websockify')).status, 503);
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off');
});

test('stopping escalates to SIGKILL when Freebuff ignores SIGTERM', async (t) => {
  const ctx = await createTestApp({ env: { FAKE_FREEBUFF_IGNORE_TERM: '1', FBH_STOP_TIMEOUT_MS: '500' } });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on');
  const fbPid = pidsFor(ctx.fakeLog(), 'freebuff').at(-1);
  assert.ok(pidAlive(fbPid));
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off');
  await waitUntil(() => !pidAlive(fbPid), { timeout: 4000, label: 'freebuff force-killed' });
  assert.ok(ctx.app.logbus.entries.some((e) => /ignoring SIGTERM/.test(e.text)));
});

test('setup install flow on a Linux host (missing tools + app), then host starts', async (t) => {
  const ctx = await createTestApp({ tools: SHIM_TOOLS, installFreebuff: false });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');

  const check = await api(ctx.port, 'POST', '/api/setup/check', {});
  assert.equal(check.status, 200);
  assert.equal(check.json.state.setup.ready, false);
  assert.equal(check.json.state.setup.error, null);
  const before = check.json.state.setup.steps;
  assert.equal(before.find((s) => s.id === 'deps').ok, false);
  assert.match(before.find((s) => s.id === 'deps').detail, /Missing: Xvfb, x11vnc, dbus-launch/);
  assert.equal(before.find((s) => s.id === 'app').ok, false);

  const run = await api(ctx.port, 'POST', '/api/setup/run', {});
  assert.equal(run.status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === true, 4000, 'setup running');
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === false && ev.data.setup.ready === true, 15000, 'setup ready');

  const after = ctx.app.snapshot().setup;
  assert.equal(after.error, null);
  assert.ok(after.steps.every((s) => s.ok === true));

  assert.ok(fs.existsSync(path.join(ctx.fakebin, 'Xvfb')));
  assert.ok(fs.existsSync(path.join(ctx.fakebin, 'x11vnc')));
  assert.ok(fs.existsSync(path.join(ctx.fakebin, 'dbus-launch')));
  assert.ok(fs.existsSync(ctx.freebuffDest));
  const debPath = path.join(ctx.dataDir, 'downloads', 'Freebuff-0.0.212-linux-amd64.deb');
  assert.equal(fs.readFileSync(debPath, 'utf8'), fs.readFileSync(FAKE_DEB, 'utf8'));

  const log = ctx.fakeLog();
  assert.match(log, /sudo pid=\d+ args=\["-n","env","DEBIAN_FRONTEND=noninteractive","apt-get","update"\]/);
  assert.match(log, /"apt-get","install","-y","wget","ca-certificates","xvfb","x11vnc","dbus-x11","libgbm1","libnss3"/);
  assert.match(log, /"apt-get","install","-y","libasound2t64"/);
  assert.match(log, /wget pid=\d+ args=\["-q","--tries=3","--timeout=60","-O",".*Freebuff-0\.0\.212-linux-amd64\.deb\.part","https:\/\/github\.com\/CodebuffAI\/codebuff-community\/releases\/download\/freebuff-desktop-v0\.0\.212\/Freebuff-0\.0\.212-linux-amd64\.deb"\]/);
  assert.match(log, /"apt-get","install","-y","[^"]*Freebuff-0\.0\.212-linux-amd64\.deb"/);
  assert.ok(ctx.app.logbus.entries.some((e) => e.source === 'setup' && e.text === 'Setup is ready.'));

  // Running setup again when everything is ready does nothing heavy.
  const aptCallsBefore = (log.match(/^apt-get pid=/gm) || []).length;
  const wgetCallsBefore = (log.match(/^wget pid=/gm) || []).length;
  const run2 = await api(ctx.port, 'POST', '/api/setup/run', {});
  assert.equal(run2.status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === false && ev.data.setup.checkedAt !== after.checkedAt, 6000, 'second setup check');
  const log2 = ctx.fakeLog();
  assert.equal((log2.match(/^apt-get pid=/gm) || []).length, aptCallsBefore);
  assert.equal((log2.match(/^wget pid=/gm) || []).length, wgetCallsBefore);

  // Host starts with the freshly installed tools.
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on after setup');
  assert.equal(ctx.app.snapshot().host.vncRunning, true);
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off after setup');
});

test('setup failure is reported and keeps the host off', async (t) => {
  const ctx = await createTestApp({ tools: SHIM_TOOLS, installFreebuff: false, env: { FAKE_WGET_FAIL: '1' } });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  assert.equal((await api(ctx.port, 'POST', '/api/setup/run', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === true, 4000, 'setup running');
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === false && ev.data.setup.error, 12000, 'setup error');
  const s = ctx.app.snapshot().setup;
  assert.equal(s.ready, false);
  assert.match(s.error, /exit code 1|Download failed/i);
  assert.equal(s.steps.find((x) => x.id === 'app').ok, false);
  assert.ok(ctx.app.logbus.entries.some((e) => e.text.includes('Download failed')));
  assert.ok(ctx.app.logbus.entries.some((e) => e.source === 'setup' && /Setup failed:/.test(e.text)));
  // The partial download must be removed.
  assert.equal(fs.existsSync(path.join(ctx.dataDir, 'downloads', 'Freebuff-0.0.212-linux-amd64.deb.part')), false);

  // Turning the host on retries setup and still ends off with a clear error.
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off' && ev.data.host.lastError, 15000, 'host on fails');
  assert.ok(ctx.app.snapshot().host.lastError.length > 0);
});

test('data folder picker, switching, host-off guard and Freebuff HOME follows the folder', async (t) => {
  const ctx = await createTestApp();
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');

  // Folder listing
  fs.mkdirSync(path.join(ctx.home, 'Alpha'));
  fs.mkdirSync(path.join(ctx.home, 'beta'));
  fs.mkdirSync(path.join(ctx.home, '.hidden'));
  const list = await api(ctx.port, 'GET', `/api/fs/list?path=${encodeURIComponent(ctx.home)}`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.dirs.map((d) => d.name), ['Alpha', 'beta']);
  assert.equal(list.json.parent, path.dirname(fs.realpathSync(ctx.home)));
  assert.equal(list.json.home, ctx.home);
  assert.equal((await api(ctx.port, 'GET', '/api/fs/list?path=%2Fnope-nope-nope')).status, 400);
  const def = await api(ctx.port, 'GET', '/api/fs/list');
  assert.equal(def.json.path, fs.realpathSync(ctx.dataDir));

  // Create a folder through the API and use it as the data folder.
  const mk = await api(ctx.port, 'POST', '/api/fs/mkdir', { path: ctx.home, name: 'MyData' });
  assert.equal(mk.status, 200);
  assert.equal(mk.json.created, path.join(fs.realpathSync(ctx.home), 'MyData'));
  assert.equal((await api(ctx.port, 'POST', '/api/fs/mkdir', { path: ctx.home, name: 'MyData' })).status, 400);
  assert.equal((await api(ctx.port, 'POST', '/api/fs/mkdir', { path: ctx.home, name: '../escape' })).status, 400);
  assert.equal((await api(ctx.port, 'POST', '/api/fs/mkdir', { path: ctx.home, name: '' })).status, 400);

  const newDir = mk.json.created;
  const oldLog = path.join(ctx.dataDir, 'logs', 'host.log');
  const before = fs.readFileSync(oldLog, 'utf8');
  const sw = await api(ctx.port, 'POST', '/api/data-dir', { path: newDir });
  assert.equal(sw.status, 200);
  assert.equal(sw.json.state.dataDir, fs.realpathSync(newDir));
  assert.equal(sw.json.state.dataDirDisplay, '~/MyData');
  assert.equal(ctx.app.snapshot().dataDir, fs.realpathSync(newDir));
  for (const sub of ['logs', 'downloads', 'home', 'run']) {
    assert.ok(fs.existsSync(path.join(newDir, sub)), `${sub} exists in the new data folder`);
  }
  assert.equal(fs.readFileSync(path.join(newDir, 'settings.json'), 'utf8').includes('"vnc": true'), true);
  await sse.waitFor((ev) => ev.event === 'log' && /Data folder changed to/.test(ev.data.text), 4000, 'data folder log');
  assert.equal(fs.readFileSync(oldLog, 'utf8'), before, 'old log is left untouched');
  assert.ok(fs.existsSync(path.join(newDir, 'logs', 'host.log')));

  // Invalid choices.
  const filePath = path.join(ctx.root, 'plain.txt');
  fs.writeFileSync(filePath, 'x');
  assert.equal((await api(ctx.port, 'POST', '/api/data-dir', { path: filePath })).status, 400);
  assert.equal((await api(ctx.port, 'POST', '/api/data-dir', { path: '' })).status, 400);

  // Turning the host off guards the data folder.
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on');
  const fbLine = ctx.fakeLog().trim().split('\n').filter((l) => l.startsWith('freebuff pid=')).at(-1);
  assert.ok(fbLine.includes(`HOME=${fs.realpathSync(newDir)}/home`), 'Freebuff uses the new data folder');
  assert.ok(fbLine.includes(`XDG_CONFIG_HOME=${fs.realpathSync(newDir)}/home/.config`));
  const blocked = await api(ctx.port, 'POST', '/api/data-dir', { path: ctx.dataDir });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /Turn the host off/);
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off');

  // Switching back works and keeps the folder setting.
  const back = await api(ctx.port, 'POST', '/api/data-dir', { path: ctx.dataDir });
  assert.equal(back.status, 200);
  assert.equal(back.json.state.dataDir, fs.realpathSync(ctx.dataDir));
});

test('shutdown API calls the shutdown hook and stops services', async (t) => {
  let ref = null;
  let resolveShutdown;
  const shutdownPromise = new Promise((resolve) => {
    resolveShutdown = resolve;
  });
  ref = await createTestApp({
    onShutdown: async () => {
      await ref.app.close();
      resolveShutdown();
    }
  });
  t.after(async () => {
    await ref.close();
  });
  const sse = openSse(ref.port);
  t.after(() => sse.close());
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  assert.equal((await api(ref.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 9000, 'host on');
  const res = await api(ref.port, 'POST', '/api/shutdown', {});
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  await Promise.race([
    shutdownPromise,
    sleep(6000).then(() => {
      throw new Error('shutdown hook was not called');
    })
  ]);
  assert.equal(ref.app.closing, true);
  await waitUntil(() => allFakePids(ref.fakeLog()).every((p) => !pidAlive(p.pid)), { timeout: 5000, label: 'shutdown cleanup' });
  assert.equal(ref.app.snapshot().host.phase, 'off');
  // Closing again is safe.
  await ref.app.close();
});

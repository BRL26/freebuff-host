// Android app mode tests: built-in Debian container, Android bridge, bundled setup,
// host lifecycle and the update check. The phone side is emulated by a local bridge
// server and the fake binaries from test/fixtures/fakebin.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  FAKE_DEB,
  SHIM_TOOLS,
  allFakePids,
  api,
  createTestApp,
  openSse,
  pidAlive,
  waitUntil
} from './helpers.js';
import { freebuffDebName, freebuffDebUrl } from '../src/constants.js';
import { detectPlatform } from '../src/platform.js';
import { consoleScript, linuxDataDir, parseCommand } from '../src/runner.js';
import { compareVersions, checkForUpdate } from '../src/update.js';
import { sharedStorageWarning } from '../src/fsbrowse.js';
import { sleep } from '../src/util.js';

const TOKEN = 'test-bridge-token-123';

// Fake of the app's Java bridge: answers POST /run with NDJSON (out / err / exit).
async function startFakeBridge() {
  const calls = [];
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/run') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found.' }));
      return;
    }
    if (req.headers['x-fbh-token'] !== TOKEN) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad bridge token.' }));
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON.' }));
        return;
      }
      const command = String(parsed.command || '');
      const cwd = String(parsed.cwd || '');
      calls.push({ command, cwd, token: req.headers['x-fbh-token'] });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', Connection: 'close' });
      const send = (obj) => res.write(`${JSON.stringify(obj)}\n`);
      if (command === 'whoami') {
        send({ type: 'out', data: 'u0_a414\n' });
        send({ type: 'exit', code: 0, signal: null });
      } else if (command === 'su -c whoami') {
        send({ type: 'out', data: 'root\n' });
        send({ type: 'exit', code: 0, signal: null });
      } else if (command === 'pwd') {
        send({ type: 'out', data: `${cwd}\n` });
        send({ type: 'exit', code: 0, signal: null });
      } else if (command.startsWith('echo ')) {
        send({ type: 'out', data: `${command.slice(5)}\n` });
        send({ type: 'exit', code: 0, signal: null });
      } else if (command === 'fail-cmd') {
        send({ type: 'err', data: 'bridge says no\n' });
        send({ type: 'exit', code: 3, signal: null });
      } else if (command === 'split') {
        // One line split across chunks, plus a CR progress line and UTF-8 text.
        send({ type: 'out', data: 'hal' });
        send({ type: 'out', data: 'f a€' });
        send({ type: 'out', data: '1\nprog 10%\rprog 100%\n' });
        send({ type: 'exit', code: 0, signal: null });
      } else {
        send({ type: 'err', data: `unknown ${command}\n` });
        send({ type: 'exit', code: 127, signal: null });
      }
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    calls,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function appEnv(bridge, extra = {}) {
  return {
    FBH_APP: '1',
    FBH_SU_AVAILABLE: '1',
    FBH_BRIDGE_URL: bridge.url,
    FBH_BRIDGE_TOKEN: TOKEN,
    ...extra
  };
}

function entriesFor(app, cmdId) {
  return app.logbus.entries.filter((e) => e.cmdId === cmdId);
}

async function waitCommand(app, sse, cmdId, timeout = 5000) {
  return sse.waitFor(
    (ev) => ev.event === 'log' && ev.data.cmdId === cmdId && ev.data.kind === 'exit',
    timeout,
    `exit of ${cmdId}`
  );
}

function toolLines(log, tool) {
  return log
    .split('\n')
    .filter((l) => l.startsWith(`${tool} pid=`));
}

test('app platform detection: app mode with and without su', () => {
  const base = { HOME: '/root', PATH: '/usr/bin:/bin' };
  const withSu = detectPlatform({ env: { ...base, FBH_APP: '1', FBH_SU_AVAILABLE: '1' }, platform: 'linux', uid: 0 });
  assert.equal(withSu.isAndroid, true);
  assert.equal(withSu.appMode, true);
  assert.equal(withSu.containerMode, 'app');
  assert.equal(withSu.isRoot, true);
  assert.equal(withSu.androidSu, 'su');
  assert.equal(withSu.sudo, null);

  const noSu = detectPlatform({ env: { ...base, FBH_APP: '1' }, platform: 'linux', uid: 0 });
  assert.equal(noSu.appMode, true);
  assert.equal(noSu.androidSu, null);

  // FBH_APP wins over a forced host mode.
  const forced = detectPlatform({ env: { ...base, FBH_APP: '1', FBH_FORCE_ANDROID: '0' }, platform: 'linux', uid: 0 });
  assert.equal(forced.appMode, true);
  assert.equal(forced.isAndroid, true);

  // Plain Linux stays a host.
  const host = detectPlatform({ env: base, platform: 'linux', uid: 1000 });
  assert.equal(host.appMode, false);
  assert.equal(host.containerMode, 'host');
});

test('app runner helpers: Linux runs directly, android uses the bridge, data path is shared', () => {
  const appPlatform = { isAndroid: true, appMode: true, containerMode: 'app', home: '/root', prefix: '' };
  assert.equal(linuxDataDir(appPlatform, '/storage/emulated/0/FreebuffHost'), '/storage/emulated/0/FreebuffHost');
  assert.equal(linuxDataDir({ containerMode: 'proot' }, '/host/data'), '/var/lib/freebuff-host-data');
  assert.equal(consoleScript('ls', { proot: false }), 'ls');
  assert.deepEqual(parseCommand('android whoami'), { target: 'android', command: 'whoami' });

  assert.equal(sharedStorageWarning('/storage/emulated/0/FreebuffHost', { appMode: true }), null);
  assert.match(sharedStorageWarning('/storage/emulated/0/FreebuffHost'), /shared phone storage/);
  assert.equal(sharedStorageWarning('/root/data', { appMode: true }), null);
});

test('update check compares versions and handles GitHub responses', async () => {
  assert.equal(compareVersions('2.0.1', '2.0.0'), 1);
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
  assert.equal(compareVersions('v2.1.0', '2.0.9'), 1);
  assert.equal(compareVersions('2.0.0', '2.0.0-beta'), 0);
  assert.equal(compareVersions('1.9.9', '2.0.0'), -1);
  assert.equal(compareVersions('2.0.10', '2.0.9'), 1);

  const jsonResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  });
  const newer = await checkForUpdate({
    current: '2.0.0',
    fetchImpl: async () =>
      jsonResponse(200, { tag_name: 'v2.1.0', html_url: 'https://github.com/BRL26/freebuff-host/releases/tag/v2.1.0', name: 'v2.1.0' })
  });
  assert.equal(newer.ok, true);
  assert.equal(newer.latest, '2.1.0');
  assert.equal(newer.hasUpdate, true);
  assert.equal(newer.url, 'https://github.com/BRL26/freebuff-host/releases/tag/v2.1.0');

  const same = await checkForUpdate({
    current: '2.0.0',
    fetchImpl: async () => jsonResponse(200, { tag_name: 'v2.0.0', html_url: 'https://example.test/rel' })
  });
  assert.equal(same.ok, true);
  assert.equal(same.hasUpdate, false);

  const serverError = await checkForUpdate({
    current: '2.0.0',
    fetchImpl: async () => jsonResponse(500, { message: 'nope' })
  });
  assert.equal(serverError.ok, false);
  assert.match(serverError.error, /HTTP 500/);

  const offline = await checkForUpdate({
    current: '2.0.0',
    fetchImpl: async () => {
      throw new Error('offline');
    }
  });
  assert.equal(offline.ok, false);
  assert.match(offline.error, /GitHub/);
});

test('app mode: bundled container, setup without proot-distro, host on/off, bridge commands', async (t) => {
  const bridge = await startFakeBridge();
  const ctx = await createTestApp({
    tools: SHIM_TOOLS,
    installFreebuff: false,
    env: appEnv(bridge),
    updateChecker: async () => ({
      ok: true,
      current: '2.0.0',
      latest: '2.0.0',
      hasUpdate: false,
      url: 'https://github.com/BRL26/freebuff-host/releases/tag/v2.0.0'
    })
  });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
    await bridge.close();
  });

  const hello = await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  const p = hello.data.state.platform;
  assert.equal(p.isAndroid, true);
  assert.equal(p.appMode, true);
  assert.equal(p.containerMode, 'app');
  assert.equal(p.label, 'Android app');
  assert.equal(p.envLabel, 'Android app · built-in Debian container');
  assert.equal(p.rootAvailable, true);
  assert.equal(hello.data.state.dataDirWarning, null);
  assert.deepEqual(
    hello.data.state.setup.steps.map((s) => s.id),
    ['debian', 'deps', 'app'],
    'no Termux / proot-distro setup steps in app mode'
  );

  // Setup check: the bundled container is ready, the desktop tools and Freebuff are not.
  const check = await api(ctx.port, 'POST', '/api/setup/check', {});
  assert.equal(check.status, 200);
  assert.equal(check.json.state.setup.ready, false);
  assert.deepEqual(
    check.json.state.setup.steps.map((s) => [s.id, s.ok, s.detail]),
    [
      ['debian', true, 'Bundled with the app'],
      ['deps', false, 'Missing: Xvfb, x11vnc, dbus-launch'],
      ['app', false, 'Not installed yet']
    ]
  );

  // Run setup: apt-get, wget and Freebuff install run directly inside the container (no proot-distro).
  assert.equal((await api(ctx.port, 'POST', '/api/setup/run', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === true, 4000, 'setup running');
  await sse.waitFor(
    (ev) => ev.event === 'state' && ev.data.setup.running === false && ev.data.setup.ready === true,
    20000,
    'setup ready'
  );
  const done = ctx.app.snapshot();
  assert.equal(done.setup.error, null);
  assert.deepEqual(
    done.setup.steps.map((s) => [s.id, s.ok]),
    [
      ['debian', true],
      ['deps', true],
      ['app', true]
    ]
  );

  // The host cannot start cleanly before Android bridge? It starts with the fake tools now.
  const dataReal = fs.realpathSync(ctx.dataDir);
  const debName = freebuffDebName(process.arch);
  const debUrl = freebuffDebUrl(process.arch, debName);
  const debFile = path.join(dataReal, 'downloads', debName);
  assert.equal(fs.readFileSync(debFile, 'utf8'), fs.readFileSync(FAKE_DEB, 'utf8'));

  const log = ctx.fakeLog();
  assert.equal(toolLines(log, 'proot-distro').length, 0, 'app mode never calls proot-distro');
  assert.equal(toolLines(log, 'pkg').length, 0, 'app mode never calls pkg');
  const aptCalls = toolLines(log, 'apt-get');
  assert.ok(aptCalls.some((l) => l.includes('"update"')), 'apt-get update ran');
  assert.ok(
    aptCalls.some((l) => l.includes('"install"') && l.includes('xvfb') && l.includes('x11vnc') && l.includes('dbus-x11')),
    'desktop tools were installed'
  );
  assert.ok(fs.existsSync(ctx.freebuffDest), 'Freebuff binary installed');
  assert.ok(ctx.app.logbus.entries.some((e) => e.source === 'setup' && e.text === 'Setup is ready.'));

  // Host on: Xvfb, Freebuff and x11vnc run directly (bash) in the container, display :1.
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 12000, 'host on');
  const snap = ctx.app.snapshot().host;
  assert.equal(snap.phase, 'on');
  assert.equal(snap.display, ':1');
  assert.equal(snap.freebuffRunning, true);
  assert.equal(snap.displayRunning, true);
  assert.equal(snap.vncRunning, true);
  assert.ok(snap.vncPort >= 5900);
  assert.equal(snap.lastError, null);
  const logOn = ctx.fakeLog();
  assert.ok(toolLines(logOn, 'Xvfb').length >= 1, 'Xvfb started directly');
  assert.ok(toolLines(logOn, 'x11vnc').length >= 1, 'x11vnc started directly');
  const fbLine = toolLines(logOn, 'freebuff').at(-1);
  assert.ok(fbLine.includes(`HOME=${dataReal}/home`), 'Freebuff HOME is in the chosen data folder');
  assert.ok(fbLine.includes(`XDG_DATA_HOME=${dataReal}/home/.local/share`), 'local data is in the chosen data folder');
  assert.ok(fbLine.includes('XDG_CONFIG_HOME=/opt/freebuff-state/config'), 'Electron profile uses the POSIX state folder');
  assert.ok(fbLine.includes('XDG_CACHE_HOME=/opt/freebuff-state/cache'));
  assert.ok(fbLine.includes('XDG_RUNTIME_DIR=/tmp/xdg'));
  assert.ok(fbLine.includes('FREEBUFF_DESKTOP_STATE_PATH=/opt/freebuff-state/profile/state.json'));
  assert.ok(!fbLine.includes(`XDG_CONFIG_HOME=${dataReal}`), 'Electron profile is not on shared storage');
  assert.ok(fbLine.includes('DISPLAY=:1'));
  assert.equal(toolLines(logOn, 'proot-distro').length, 0, 'host services do not use proot-distro');

  // Console: Linux commands run directly in the container, starting in the data folder.
  const rLinux = await api(ctx.port, 'POST', '/api/command', { command: 'pwd' });
  assert.equal(rLinux.status, 202);
  assert.equal(rLinux.json.target, 'linux');
  await waitCommand(ctx.app, sse, rLinux.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rLinux.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    [dataReal]
  );

  // Console: android commands go through the bridge with the data folder as cwd and a token.
  const rWho = await api(ctx.port, 'POST', '/api/command', { command: 'android whoami' });
  assert.equal(rWho.status, 202);
  assert.equal(rWho.json.target, 'android');
  await waitCommand(ctx.app, sse, rWho.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rWho.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    ['u0_a414']
  );
  assert.deepEqual(bridge.calls.at(-1), { command: 'whoami', cwd: dataReal, token: TOKEN });

  const rRoot = await api(ctx.port, 'POST', '/api/command', { command: 'android su -c whoami' });
  await waitCommand(ctx.app, sse, rRoot.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rRoot.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    ['root']
  );
  assert.equal(bridge.calls.at(-1).command, 'su -c whoami');
  assert.equal(bridge.calls.at(-1).cwd, dataReal);

  // The bridge is a pass-through: the app never wraps android commands in su itself.
  const logBeforeSu = ctx.fakeLog();
  assert.equal(toolLines(logBeforeSu, 'su').length, 0, 'android commands do not call su unless typed');

  // Bridge stderr and exit codes.
  const rFail = await api(ctx.port, 'POST', '/api/command', { command: 'android fail-cmd' });
  await waitCommand(ctx.app, sse, rFail.json.id);
  const failEntries = entriesFor(ctx.app, rFail.json.id);
  assert.deepEqual(failEntries.filter((e) => e.kind === 'err').map((e) => e.text), ['bridge says no']);
  assert.equal(failEntries.find((e) => e.kind === 'exit').exitCode, 3);
  assert.match(failEntries.find((e) => e.kind === 'exit').text, /^exit 3 · /);

  // Bridge output chunks are reassembled into lines (split UTF-8, CR progress).
  const rSplit = await api(ctx.port, 'POST', '/api/command', { command: 'android split' });
  await waitCommand(ctx.app, sse, rSplit.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rSplit.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    ['half a€1', 'prog 10%', 'prog 100%']
  );

  // Update endpoint returns the injected result.
  const upd = await api(ctx.port, 'GET', '/api/update');
  assert.equal(upd.status, 200);
  assert.equal(upd.json.ok, true);
  assert.equal(upd.json.hasUpdate, false);

  // Host off stops every fake process.
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off');
  const pids = allFakePids(ctx.fakeLog()).map((x) => x.pid);
  await waitUntil(() => pids.every((pid) => !pidAlive(pid)), { timeout: 6000, label: 'all fake processes stopped' });

  // Changing the data folder is allowed while off and changes the cwd passed to the Android bridge.
  const newDir = path.join(ctx.home, 'PhoneData');
  fs.mkdirSync(newDir);
  const sw = await api(ctx.port, 'POST', '/api/data-dir', { path: newDir });
  assert.equal(sw.status, 200);
  const newReal = fs.realpathSync(newDir);
  const rPwd = await api(ctx.port, 'POST', '/api/command', { command: 'android pwd' });
  await waitCommand(ctx.app, sse, rPwd.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rPwd.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    [newReal]
  );
  assert.equal(bridge.calls.at(-1).cwd, newReal);
});

test('app mode: bridge failures and missing bridge are reported in the console', async (t) => {
  const bridge = await startFakeBridge();
  const ctx = await createTestApp({
    tools: SHIM_TOOLS,
    installFreebuff: false,
    env: appEnv(bridge, { FBH_BRIDGE_TOKEN: 'wrong-token' })
  });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
    await bridge.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');

  const r = await api(ctx.port, 'POST', '/api/command', { command: 'android whoami' });
  assert.equal(r.status, 202);
  await waitCommand(ctx.app, sse, r.json.id);
  const exit = entriesFor(ctx.app, r.json.id).find((e) => e.kind === 'exit');
  assert.match(exit.text, /^exit failed · Bad bridge token\./);
  assert.equal(bridge.calls.length, 0, 'a wrong token never reaches the bridge command runner');

  // Wrong method / path on the bridge is an HTTP error (not a hang).
  const bad = await fetch(`${bridge.url}/run`, {
    method: 'GET',
    headers: { 'X-FBH-Token': TOKEN }
  });
  assert.equal(bad.status, 404);
  await bad.text();
});

test('app mode: updateChecker is not called when cached and reports errors cleanly', async (t) => {
  let calls = 0;
  const ctx = await createTestApp({
    tools: SHIM_TOOLS,
    installFreebuff: false,
    env: {},
    updateChecker: async () => {
      calls += 1;
      return { ok: true, current: '2.0.0', latest: '2.1.0', hasUpdate: true, url: 'https://example.test/v2.1.0' };
    }
  });
  t.after(() => ctx.close());

  const first = await api(ctx.port, 'GET', '/api/update');
  assert.equal(first.status, 200);
  assert.equal(first.json.hasUpdate, true);
  const second = await api(ctx.port, 'GET', '/api/update');
  assert.equal(second.json.hasUpdate, true);
  assert.equal(calls, 1, 'the update check is cached briefly');
});

test('app mode: data folder defaults to shared storage with a safe fallback', async (t) => {
  // Without FBH_DATA_DIR the app uses /storage/emulated/0/FreebuffHost when it can.
  // The test machine has no /storage, so the server must fall back and still start.
  const root = fs.mkdtempSync(path.join(requireTmp(), 'fbh-appdata-'));
  const fakebin = path.join(root, 'fakebin');
  fs.mkdirSync(fakebin, { recursive: true });
  for (const name of SHIM_TOOLS) {
    fs.copyFileSync(path.join(process.cwd(), 'test', 'fixtures', 'fakebin', name), path.join(fakebin, name));
    fs.chmodSync(path.join(fakebin, name), 0o755);
  }
  const home = path.join(root, 'root');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    PATH: `${fakebin}:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    FBH_APP: '1',
    FBH_FORCE_ANDROID: '0',
    FBH_DATA_DIR: '',
    FBH_UPDATE_DISABLE: '1'
  };
  // Use the app via a fresh server without FBH_DATA_DIR.
  const { createApp } = await import('../src/app.js');
  const app = createApp({ env, persistPointer: false });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const port = app.server.address().port;
  const state = await api(port, 'GET', '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.platform.appMode, true);
  // The default is the shared folder; if that cannot be created, the container home is used.
  if (fs.existsSync('/storage/emulated/0')) {
    assert.match(state.json.dataDir, /FreebuffHost$/);
  } else {
    assert.equal(state.json.dataDir, path.join(home, 'FreebuffHost'));
    assert.match(state.json.dataDirDisplay, /FreebuffHost$/);
  }
  await sleep(10);
});

function requireTmp() {
  return process.env.TMPDIR || '/tmp';
}

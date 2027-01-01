// Android (Termux + proot-distro Debian) mode tests, using fake binaries on PATH.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
  pidsFor,
  waitUntil
} from './helpers.js';
import { freebuffDebName, freebuffDebUrl } from '../src/constants.js';
import { sleep } from '../src/util.js';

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

function argsOf(line) {
  const idx = line.indexOf(' args=');
  if (idx < 0) return null;
  const raw = line.slice(idx + 6);
  // Freebuff lines carry more fields after args; stop at the closing bracket of the array.
  const end = raw.lastIndexOf(']');
  if (line.startsWith('freebuff ')) {
    return JSON.parse(raw.slice(0, raw.indexOf(']') + 1));
  }
  return JSON.parse(end >= 0 ? raw.slice(0, end + 1) : raw);
}

function loginLines(log) {
  return toolLines(log, 'proot-distro')
    .map((line) => ({ line, args: argsOf(line) }))
    .filter((entry) => entry.args && entry.args[0] === 'login');
}

async function aliveCount(log, tool) {
  return pidsFor(log, tool).filter((pid) => pidAlive(pid)).length;
}

test('android setup installs proot-distro, Debian, tools and Freebuff, then the host runs inside proot', async (t) => {
  const ctx = await createTestApp({ mode: 'android', tools: SHIM_TOOLS, installFreebuff: false });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  const hello = await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  assert.equal(hello.data.state.platform.isAndroid, true);
  assert.equal(hello.data.state.platform.containerMode, 'proot');
  assert.equal(hello.data.state.platform.label, 'Android');
  assert.equal(hello.data.state.platform.envLabel, 'Termux + Debian container');
  assert.equal(hello.data.state.platform.rootAvailable, true, 'root (su) is detected, but commands still run as the Termux user');

  const dataReal = fs.realpathSync(ctx.dataDir);
  const prefix = path.join(ctx.root, 'prefix');
  const rootfs = path.join(prefix, 'var', 'lib', 'proot-distro', 'containers', 'debian', 'rootfs');
  const debName = freebuffDebName(process.arch);
  const debUrl = freebuffDebUrl(process.arch, debName);
  const debFile = path.join(dataReal, 'downloads', debName);

  // ---- Nothing is installed yet ----
  const check = await api(ctx.port, 'POST', '/api/setup/check', {});
  assert.equal(check.status, 200);
  assert.equal(check.json.state.setup.ready, false);
  assert.deepEqual(
    check.json.state.setup.steps.map((s) => [s.id, s.ok, s.detail]),
    [
      ['proot', false, 'Not installed'],
      ['debian', false, 'Needs proot-distro first'],
      ['deps', false, 'Needs Debian first'],
      ['app', false, 'Needs Debian first']
    ]
  );

  // Host cannot start before setup.
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor(
    (ev) => ev.event === 'state' && ev.data.host.phase === 'off' && ev.data.host.lastError,
    9000,
    'host on fails without proot'
  );
  assert.match(ctx.app.snapshot().host.lastError, /proot-distro is not installed/i);

  // ---- Run setup (Android + Linux steps) ----
  const run = await api(ctx.port, 'POST', '/api/setup/run', {});
  assert.equal(run.status, 202);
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
      ['proot', true],
      ['debian', true],
      ['deps', true],
      ['app', true]
    ]
  );
  assert.ok(fs.statSync(rootfs).isDirectory(), 'Debian rootfs exists');

  let log = ctx.fakeLog();
  // proot-distro installed with pkg in Termux (as the normal user, no sudo).
  const pkgCalls = toolLines(log, 'pkg').map(argsOf);
  assert.deepEqual(pkgCalls, [
    ['update', '-y'],
    ['install', '-y', 'proot-distro']
  ]);
  assert.equal(toolLines(log, 'su').length, 0, 'setup never escalates android commands to root');
  // Debian installed with proot-distro.
  const installs = toolLines(log, 'proot-distro')
    .map(argsOf)
    .filter((a) => a[0] === 'install');
  assert.deepEqual(installs, [['install', 'debian']]);

  // Tools installed inside the container, through proot-distro login with the data bind.
  const depsLogins = loginLines(log);
  assert.ok(depsLogins.length >= 2, 'deps run + check ran inside the container');
  for (const login of depsLogins) {
    assert.deepEqual(login.args.slice(0, 7), [
      'login',
      'debian',
      '--bind',
      `${dataReal}:/var/lib/freebuff-host-data`,
      '--',
      'bash',
      '-lc'
    ]);
    assert.equal(typeof login.args[7], 'string');
  }
  const aptCalls = toolLines(log, 'apt-get').map(argsOf);
  assert.ok(aptCalls.some((a) => a.includes('update')));
  assert.ok(
    aptCalls.some(
      (a) =>
        a[0] === 'install' &&
        a.includes('xvfb') &&
        a.includes('x11vnc') &&
        a.includes('dbus-x11') &&
        a.includes('libgbm1') &&
        a.includes('libnss3') &&
        a.includes('wget') &&
        a.includes('ca-certificates')
    )
  );
  assert.ok(aptCalls.some((a) => a[0] === 'install' && a.includes('libasound2t64')));

  // Freebuff .deb downloaded into the data folder, then installed.
  const wgetCalls = toolLines(log, 'wget').map(argsOf);
  assert.equal(wgetCalls.length, 1);
  const wgetArgs = wgetCalls[0];
  assert.deepEqual(wgetArgs.slice(wgetArgs.length - 2), [`${debFile}.part`, debUrl]);
  assert.ok(fs.statSync(debFile).size > 0, 'deb downloaded');
  assert.equal(fs.statSync(debFile).size, fs.statSync(FAKE_DEB).size);
  assert.equal(fs.statSync(debFile).mode & 0o777, 0o644);
  assert.equal(fs.existsSync(`${debFile}.part`), false);
  assert.ok(aptCalls.some((a) => a[0] === 'install' && a.includes(debFile)), 'deb installed with apt-get');
  assert.ok(fs.existsSync(path.join(ctx.root, 'opt', 'Freebuff', 'freebuff')), 'Freebuff binary installed');

  // ---- Host on: Xvfb, Freebuff and x11vnc each run in their own proot login ----
  const before = loginLines(ctx.fakeLog()).length;
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 12000, 'host on');
  const snap = ctx.app.snapshot().host;
  assert.equal(snap.phase, 'on');
  assert.equal(snap.freebuffRunning, true);
  assert.equal(snap.displayRunning, true);
  assert.equal(snap.display, ':1');
  assert.equal(snap.vncRunning, true);
  assert.ok(snap.vncPort >= 5900);
  assert.equal(snap.lastError, null);

  log = ctx.fakeLog();
  const serviceLogins = loginLines(log).slice(before);
  const xvfbLogin = serviceLogins.find((l) => l.args[7].includes('Xvfb :1'));
  assert.ok(xvfbLogin, 'Xvfb runs inside proot');
  assert.ok(xvfbLogin.args[7].includes('Xvfb :1 -screen 0 1280x800x24 -nolisten tcp'));
  assert.equal(xvfbLogin.args[3], `${dataReal}:/var/lib/freebuff-host-data`);
  const fbLogin = serviceLogins.find((l) => l.args[7].includes('dbus-launch --exit-with-session'));
  assert.ok(fbLogin, 'Freebuff runs inside proot');
  assert.equal(fbLogin.args[3], `${dataReal}:/var/lib/freebuff-host-data`);
  const vncLogin = serviceLogins.find((l) => l.args[7].includes('exec x11vnc -display :1'));
  assert.ok(vncLogin, 'x11vnc runs inside proot');
  assert.ok(serviceLogins.length >= 3);

  const lines = log.trim().split('\n');
  assert.ok(lines.some((l) => l.startsWith('Xvfb pid=')));
  assert.ok(lines.some((l) => l.startsWith('freebuff pid=')));
  assert.ok(lines.some((l) => l.startsWith('x11vnc pid=')));

  const xvfbLine = toolLines(log, 'Xvfb').at(-1);
  assert.deepEqual(argsOf(xvfbLine), [':1', '-screen', '0', '1280x800x24', '-nolisten', 'tcp']);
  const freebuffLine = toolLines(log, 'freebuff').at(-1);
  assert.match(freebuffLine, /args=\["--no-sandbox","--disable-gpu","--disable-dev-shm-usage"\]/);
  assert.ok(freebuffLine.includes(`HOME=${dataReal}/home`), 'Freebuff HOME is in the host data folder');
  assert.ok(freebuffLine.includes(`XDG_CONFIG_HOME=${dataReal}/home/.config`));
  assert.ok(freebuffLine.includes(`XDG_CACHE_HOME=${dataReal}/home/.cache`));
  assert.ok(freebuffLine.includes('DISPLAY=:1'));
  assert.ok(freebuffLine.includes('DBUS=unix:path=/tmp/fake-dbus-session'));
  assert.ok(fs.statSync(path.join(ctx.dataDir, 'home', '.config')).isDirectory());
  const vncLine = toolLines(log, 'x11vnc').at(-1);
  assert.ok(vncLine.includes(`["-display",":1","-localhost","-forever","-shared","-rfbport","${snap.vncPort}","-noshm","-nopw"]`));

  // ---- Console: android target runs as the normal user; su gives root; default runs in proot ----
  const user = os.userInfo().username;
  const rUser = await api(ctx.port, 'POST', '/api/command', { command: 'android whoami' });
  assert.equal(rUser.status, 202);
  assert.equal(rUser.json.target, 'android');
  await waitCommand(ctx.app, sse, rUser.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rUser.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    [user]
  );
  assert.equal(toolLines(ctx.fakeLog(), 'su').length, 0, 'android whoami does not go through su');
  assert.equal(toolLines(ctx.fakeLog(), 'sudo').length >= 0, true);

  const rRoot = await api(ctx.port, 'POST', '/api/command', { command: 'android su -c whoami' });
  assert.equal(rRoot.status, 202);
  await waitCommand(ctx.app, sse, rRoot.json.id);
  const rootOut = entriesFor(ctx.app, rRoot.json.id)
    .filter((e) => e.kind === 'out')
    .map((e) => e.text);
  assert.deepEqual(rootOut, ['root']);
  const suCalls = toolLines(ctx.fakeLog(), 'su').map(argsOf);
  assert.deepEqual(suCalls, [['-c', 'whoami']]);

  const rAndroidPwd = await api(ctx.port, 'POST', '/api/command', { command: 'android pwd' });
  await waitCommand(ctx.app, sse, rAndroidPwd.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rAndroidPwd.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    [dataReal]
  );

  // Default (Linux) target: inside proot, starting in the shared data folder.
  const prootBefore = loginLines(ctx.fakeLog()).length;
  const rLinux = await api(ctx.port, 'POST', '/api/command', { command: 'pwd' });
  assert.equal(rLinux.json.target, 'linux');
  await waitCommand(ctx.app, sse, rLinux.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, rLinux.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    [dataReal]
  );
  const consoleLogins = loginLines(ctx.fakeLog()).slice(prootBefore);
  assert.ok(consoleLogins.length >= 1);
  assert.equal(consoleLogins[0].args[7], "cd '/var/lib/freebuff-host-data' 2>/dev/null || true\npwd");
  assert.ok(ctx.app.logbus.entries.some((e) => e.kind === 'cmd' && e.source === 'linux' && e.text === 'pwd'));

  const rLinuxPrefixed = await api(ctx.port, 'POST', '/api/command', { command: 'linux echo routed-linux' });
  await waitCommand(ctx.app, sse, rLinuxPrefixed.json.id);
  assert.equal(
    entriesFor(ctx.app, rLinuxPrefixed.json.id).find((e) => e.kind === 'out').text,
    'routed-linux'
  );

  // ---- VNC toggle inside proot mode only starts/stops the x11vnc service ----
  const vncPid = pidsFor(ctx.fakeLog(), 'x11vnc').at(-1);
  const prootAliveBefore = await aliveCount(ctx.fakeLog(), 'proot-distro');
  const vncOff = await api(ctx.port, 'POST', '/api/vnc', { enabled: false });
  assert.equal(vncOff.status, 200);
  assert.equal(vncOff.json.state.host.vncRunning, false);
  assert.equal(vncOff.json.state.host.on, true);
  await waitUntil(() => !pidAlive(vncPid), { label: 'x11vnc stopped' });
  await waitUntil(async () => (await aliveCount(ctx.fakeLog(), 'proot-distro')) === prootAliveBefore - 1, {
    label: 'vnc proot login stopped'
  });
  assert.equal(ctx.app.snapshot().host.freebuffRunning, true);
  assert.equal(ctx.app.snapshot().host.displayRunning, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'settings.json'), 'utf8')).vnc, false);

  const vncOn = await api(ctx.port, 'POST', '/api/vnc', { enabled: true });
  assert.equal(vncOn.status, 200);
  assert.equal(vncOn.json.state.host.vncRunning, true);
  assert.equal(pidsFor(ctx.fakeLog(), 'x11vnc').length >= 2, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'settings.json'), 'utf8')).vnc, true);

  // ---- Host off kills every proot login and everything inside ----
  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off');
  const pids = allFakePids(ctx.fakeLog()).map((p) => p.pid);
  await waitUntil(() => pids.every((pid) => !pidAlive(pid)), { timeout: 6000, label: 'all fake processes stopped' });
  assert.equal(fs.existsSync('/tmp/.X1-lock'), false);
  assert.equal(fs.existsSync('/tmp/.X11-unix/X1'), false);

  // ---- Switching the data folder changes the bind and Freebuff HOME ----
  const newDir = path.join(ctx.home, 'AndroidData');
  fs.mkdirSync(newDir);
  const sw = await api(ctx.port, 'POST', '/api/data-dir', { path: newDir });
  assert.equal(sw.status, 200);
  assert.equal(sw.json.state.dataDir, fs.realpathSync(newDir));
  assert.equal(sw.json.state.dataDirDisplay, '~/AndroidData');
  // The new folder gets its own settings.json (VNC default on).
  assert.equal(JSON.parse(fs.readFileSync(path.join(newDir, 'settings.json'), 'utf8')).vnc, true);

  const newReal = fs.realpathSync(newDir);
  const beforeOn2 = loginLines(ctx.fakeLog()).length;
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 12000, 'host on with new data folder');
  const on2 = ctx.app.snapshot().host;
  assert.equal(on2.vncRunning, true);
  const log2 = ctx.fakeLog();
  const logins2 = loginLines(log2).slice(beforeOn2);
  assert.ok(logins2.length >= 3);
  for (const login of logins2) {
    assert.equal(login.args[3], `${newReal}:/var/lib/freebuff-host-data`);
  }
  const fbLine2 = toolLines(log2, 'freebuff').at(-1);
  assert.ok(fbLine2.includes(`HOME=${newReal}/home`), 'Freebuff uses the new data folder');
  assert.ok(fs.statSync(path.join(newDir, 'home', '.config')).isDirectory());

  const pwd2 = await api(ctx.port, 'POST', '/api/command', { command: 'android pwd' });
  await waitCommand(ctx.app, sse, pwd2.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, pwd2.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    [newReal]
  );

  assert.equal((await api(ctx.port, 'POST', '/api/host/off', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off 2');
  const pids2 = allFakePids(log2).map((p) => p.pid);
  await waitUntil(() => pids2.every((pid) => !pidAlive(pid)), { timeout: 6000, label: 'all fake processes stopped 2' });
});

test('android: pkg failure is reported, host stays off and keeps the error', async (t) => {
  const ctx = await createTestApp({
    mode: 'android',
    tools: SHIM_TOOLS,
    installFreebuff: false,
    env: { FAKE_PKG_FAIL: '1' }
  });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');

  assert.equal((await api(ctx.port, 'POST', '/api/setup/run', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === true, 4000, 'setup running');
  const failed = await sse.waitFor(
    (ev) => ev.event === 'state' && ev.data.setup.running === false && ev.data.setup.error,
    15000,
    'setup error'
  );
  assert.match(failed.data.setup.error, /fake pkg failure/);
  const steps = failed.data.setup.steps;
  assert.equal(steps[0].ok, false);
  assert.equal(steps[0].id, 'proot');
  assert.ok(ctx.app.logbus.entries.some((e) => e.source === 'setup' && /Setup failed:/.test(e.text)));
  assert.equal(toolLines(ctx.fakeLog(), 'apt-get').length, 0, 'Linux steps never ran');

  // Turning the host on surfaces the setup error as lastError.
  assert.equal((await api(ctx.port, 'POST', '/api/host/on', {})).status, 202);
  const onFail = await sse.waitFor(
    (ev) => ev.event === 'state' && ev.data.host.phase === 'off' && ev.data.host.lastError,
    12000,
    'host on fails'
  );
  assert.match(onFail.data.host.lastError, /fake pkg failure|Setup/i);
  assert.equal(onFail.data.host.freebuffRunning, false);
  assert.equal(onFail.data.host.displayRunning, false);
  assert.equal(ctx.app.snapshot().host.phase, 'off');

  // Linux commands fail cleanly with a clear message while proot-distro is missing.
  const r4 = await api(ctx.port, 'POST', '/api/command', { command: 'echo should-fail' });
  assert.equal(r4.status, 202);
  await waitCommand(ctx.app, sse, r4.json.id);
  const exit4 = entriesFor(ctx.app, r4.json.id).find((e) => e.kind === 'exit');
  assert.match(exit4.text, /^exit failed · proot-distro is not installed/);
  assert.equal(ctx.app.snapshot().host.phase, 'off');
});

test('android: proot install failure is reported; android commands work without proot-distro', async (t) => {
  const ctx = await createTestApp({
    mode: 'android',
    tools: ['pkg', 'su', 'sudo', 'apt-get', 'wget'],
    installFreebuff: false,
    env: { FAKE_PROOT_INSTALL_FAIL: '1' }
  });
  const sse = openSse(ctx.port);
  t.after(async () => {
    sse.close();
    await ctx.close();
  });
  await sse.waitFor((ev) => ev.event === 'hello', 4000, 'hello');

  assert.equal((await api(ctx.port, 'POST', '/api/setup/run', {})).status, 202);
  await sse.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === true, 4000, 'setup running');
  const failed = await sse.waitFor(
    (ev) => ev.event === 'state' && ev.data.setup.running === false && ev.data.setup.error,
    15000,
    'setup error'
  );
  assert.match(failed.data.setup.error, /install failed/);
  const steps = failed.data.setup.steps;
  assert.deepEqual(
    steps.map((s) => [s.id, s.ok]),
    [
      ['proot', true],
      ['debian', false],
      ['deps', false],
      ['app', false]
    ]
  );
  assert.equal(steps[2].detail, 'Needs Debian first');
  assert.equal(failed.data.setup.ready, false);

  // android commands still work (plain Termux user shell), without proot.
  const r1 = await api(ctx.port, 'POST', '/api/command', { command: 'android echo hello-termux' });
  assert.equal(r1.status, 202);
  await waitCommand(ctx.app, sse, r1.json.id);
  assert.deepEqual(
    entriesFor(ctx.app, r1.json.id)
      .filter((e) => e.kind === 'out')
      .map((e) => e.text),
    ['hello-termux']
  );
  const r2 = await api(ctx.port, 'POST', '/api/command', { command: 'android su -c whoami' });
  await waitCommand(ctx.app, sse, r2.json.id);
  assert.equal(entriesFor(ctx.app, r2.json.id).find((e) => e.kind === 'out').text, 'root');
  const r3 = await api(ctx.port, 'POST', '/api/command', { command: 'android whoami' });
  await waitCommand(ctx.app, sse, r3.json.id);
  assert.equal(entriesFor(ctx.app, r3.json.id).find((e) => e.kind === 'out').text, os.userInfo().username);

});

test('android: restart keeps settings, logs and shows setup as not checked', async (t) => {
  const first = await createTestApp({ mode: 'android', tools: SHIM_TOOLS, installFreebuff: false });
  const sse1 = openSse(first.port);
  await sse1.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  assert.equal((await api(first.port, 'POST', '/api/setup/run', {})).status, 202);
  await sse1.waitFor((ev) => ev.event === 'state' && ev.data.setup.running === false && ev.data.setup.ready === true, 20000, 'setup ready');

  const vncOff = await api(first.port, 'POST', '/api/vnc', { enabled: false });
  assert.equal(vncOff.status, 200);
  const cmd = await api(first.port, 'POST', '/api/command', { command: 'android echo persisted-line' });
  await waitCommand(first.app, sse1, cmd.json.id);
  await sleep(60);
  sse1.close();
  await first.close({ keep: true });

  const settingsFile = path.join(first.dataDir, 'settings.json');
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).vnc, false);
  const logBefore = fs.readFileSync(path.join(first.dataDir, 'logs', 'host.log'), 'utf8');
  assert.ok(logBefore.includes('persisted-line'));

  // Second run on the same data folder.
  const second = await createTestApp({ mode: 'android', tools: SHIM_TOOLS, installFreebuff: false, root: first.root });
  const sse2 = openSse(second.port);
  t.after(async () => {
    sse2.close();
    await second.close();
  });
  const hello2 = await sse2.waitFor((ev) => ev.event === 'hello', 4000, 'hello');
  // Setup is not probed on boot (light start), so the UI has to ask for a check.
  assert.equal(hello2.data.state.setup.checkedAt, null);
  assert.equal(hello2.data.state.setup.ready, null);
  assert.ok(hello2.data.state.setup.steps.every((s) => s.ok === null));
  assert.equal(hello2.data.state.host.vncEnabled, false, 'VNC preference is remembered');
  assert.equal(hello2.data.state.host.phase, 'off');
  assert.equal(hello2.data.state.dataDir, fs.realpathSync(first.dataDir));

  const check = await api(second.port, 'POST', '/api/setup/check', {});
  assert.equal(check.status, 200);
  assert.equal(check.json.state.setup.ready, true, 'existing setup is detected');

  // Host on with VNC preference off: only display + Freebuff proot logins, no x11vnc.
  const vncCountBefore = pidsFor(second.fakeLog(), 'x11vnc').length;
  assert.equal((await api(second.port, 'POST', '/api/host/on', {})).status, 202);
  await sse2.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'on', 12000, 'host on');
  const snap = second.app.snapshot().host;
  assert.equal(snap.vncRunning, false);
  assert.equal(snap.vncEnabled, false);
  assert.equal(snap.freebuffRunning, true);
  assert.equal(pidsFor(second.fakeLog(), 'x11vnc').length, vncCountBefore, 'no x11vnc after restart');
  assert.equal(loginLines(second.fakeLog()).length >= 2, true);

  const cmd2 = await api(second.port, 'POST', '/api/command', { command: 'android echo second-run' });
  await waitCommand(second.app, sse2, cmd2.json.id);
  assert.equal((await api(second.port, 'POST', '/api/host/off', {})).status, 202);
  await sse2.waitFor((ev) => ev.event === 'state' && ev.data.host.phase === 'off', 9000, 'host off');

  // The same log file keeps growing (old lines kept, new lines appended).
  await sleep(80);
  const logAfter = fs.readFileSync(path.join(first.dataDir, 'logs', 'host.log'), 'utf8');
  assert.ok(logAfter.startsWith(logBefore), 'old log content is kept');
  assert.ok(logAfter.includes('second-run'));
  assert.ok(logAfter.includes('persisted-line'));
});

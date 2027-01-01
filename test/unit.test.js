// Unit tests for Freebuff Host building blocks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { parseCommand, containerLoginArgs, consoleScript, linuxDataDir } from '../src/runner.js';
import {
  freebuffScript,
  xvfbScript,
  x11vncScript
} from '../src/host.js';
import { Setup } from '../src/setup.js';
import { detectPlatform, findSu } from '../src/platform.js';
import {
  LineSplitter,
  findFreeTcpPort,
  formatDuration,
  isPortOpen,
  shq,
  whichSync
} from '../src/util.js';
import { LogBus } from '../src/logbus.js';
import { WsFrameParser, encodeWsFrame, wsAcceptKey } from '../src/vncproxy.js';
import { listDirs, makeDir, sharedStorageWarning } from '../src/fsbrowse.js';
import { freebuffDebName, freebuffDebUrl, CONTAINER_DATA_PATH } from '../src/constants.js';
import { wsClientFrame, parseServerFrames, makeTempRoot, installTools, FAKE_SRC } from './helpers.js';

test('parseCommand routes Linux by default and Android with the prefix', () => {
  assert.deepEqual(parseCommand('apt update'), { target: 'linux', command: 'apt update' });
  assert.deepEqual(parseCommand('  ls -la  '), { target: 'linux', command: 'ls -la' });
  assert.deepEqual(parseCommand('android whoami'), { target: 'android', command: 'whoami' });
  assert.deepEqual(parseCommand('ANDROID   su -c whoami'), { target: 'android', command: 'su -c whoami' });
  assert.deepEqual(parseCommand('Android pm list packages'), { target: 'android', command: 'pm list packages' });
  assert.deepEqual(parseCommand('linux apt update'), { target: 'linux', command: 'apt update' });
  assert.deepEqual(parseCommand('LINUX echo hi'), { target: 'linux', command: 'echo hi' });
  // No space after the word -> it is just a normal Linux command.
  assert.deepEqual(parseCommand('android-stuff --x'), { target: 'linux', command: 'android-stuff --x' });
  assert.deepEqual(parseCommand('echo android is fun'), { target: 'linux', command: 'echo android is fun' });
  // Multi-line commands keep their content.
  assert.deepEqual(parseCommand('android echo a\necho b'), { target: 'android', command: 'echo a\necho b' });
  assert.match(parseCommand('').error, /Type a command/);
  assert.match(parseCommand('   ').error, /Type a command/);
  assert.match(parseCommand('android').error, /Usage: android/);
  assert.match(parseCommand('linux').error, /Usage: linux/);
});

test('containerLoginArgs uses proot-distro login with the data folder bind', () => {
  const args = containerLoginArgs('echo hi', '/data/data/com.termux/files/home/My Data');
  assert.deepEqual(args, [
    'login',
    'debian',
    '--bind',
    `/data/data/com.termux/files/home/My Data:${CONTAINER_DATA_PATH}`,
    '--',
    'bash',
    '-lc',
    'echo hi'
  ]);
});

test('consoleScript starts proot commands in the shared data folder only in container mode', () => {
  assert.equal(consoleScript('ls', { proot: false }), 'ls');
  assert.equal(consoleScript('ls', { proot: true }), `cd '${CONTAINER_DATA_PATH}' 2>/dev/null || true\nls`);
  assert.equal(linuxDataDir({ containerMode: 'proot' }, '/host/data'), CONTAINER_DATA_PATH);
  assert.equal(linuxDataDir({ containerMode: 'host' }, '/host/data'), '/host/data');
});

test('shq quotes safely for bash', () => {
  for (const value of ["a b", "it's", 'a"b$c`d', 'line1\nline2', '']) {
    const out = spawnSync('bash', ['-c', `printf %s ${shq(value)}`], { encoding: 'utf8' });
    assert.equal(out.status, 0);
    assert.equal(out.stdout, value);
  }
});

test('freebuffScript points all Freebuff data into the data folder', () => {
  const script = freebuffScript({
    display: 3,
    dataDir: '/mnt/my data',
    freebuffBin: '/opt/Freebuff/freebuff',
    freebuffDesktop: '/usr/share/applications/freebuff.desktop'
  });
  assert.match(script, /export DISPLAY=:3/);
  assert.match(script, /export ELECTRON_DISABLE_SANDBOX=1/);
  assert.match(script, /export HOME='\/mnt\/my data\/home'/);
  assert.match(script, /export XDG_CONFIG_HOME='\/mnt\/my data\/home\/\.config'/);
  assert.match(script, /export XDG_CACHE_HOME='\/mnt\/my data\/home\/\.cache'/);
  assert.match(script, /export XDG_DATA_HOME='\/mnt\/my data\/home\/\.local\/share'/);
  assert.match(script, /export XDG_RUNTIME_DIR='\/mnt\/my data\/run\/xdg'/);
  assert.match(script, /unset DBUS_SESSION_BUS_ADDRESS/);
  assert.match(script, /sed -n 's\/\^Exec=\/\/p'/);
  assert.match(script, /dbus-launch --exit-with-session \$APP --no-sandbox --disable-gpu --disable-dev-shm-usage/);
  // The script must be valid bash.
  const check = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});

test('xvfbScript and x11vncScript are valid and use the tutorial flags', () => {
  const xvfb = xvfbScript(2);
  assert.match(xvfb, /Xvfb :2 -screen 0 1280x800x24 -nolisten tcp/);
  assert.match(xvfb, /FBH_READY display :2/);
  assert.match(xvfb, /if \[ -S \/tmp\/\.X11-unix\/X2 \]; then ready=1/);
  assert.equal(spawnSync('bash', ['-n'], { input: xvfb, encoding: 'utf8' }).status, 0);
  const vnc = x11vncScript(2, 5911);
  assert.match(vnc, /x11vnc -display :2 -localhost -forever -shared -rfbport 5911 -noshm -nopw/);
});

test('freebuff deb names follow the architecture', () => {
  assert.equal(freebuffDebName('x64'), 'Freebuff-0.0.212-linux-amd64.deb');
  assert.equal(freebuffDebName('arm64'), 'Freebuff-0.0.212-linux-arm64.deb');
  assert.equal(freebuffDebName('ia32'), 'Freebuff-0.0.212-linux-arm64.deb');
  assert.equal(
    freebuffDebUrl('arm64'),
    'https://github.com/CodebuffAI/codebuff-community/releases/download/freebuff-desktop-v0.0.212/Freebuff-0.0.212-linux-arm64.deb'
  );
});

test('setup scripts: host mode uses sudo when needed and arm64/amd64 deb', () => {
  const platform = { isAndroid: false, containerMode: 'host', arch: 'x64', home: '/home/u', prefix: '' };
  const setup = new Setup({
    platform,
    runner: { getDataDir: () => '/home/u/FreebuffHost', capture: async () => ({ lines: [] }) },
    env: { FBH_FREEBUFF_BIN: '/opt/Freebuff/freebuff' },
    logbus: null
  });
  const deps = setup._depsScript();
  assert.match(deps, /apt-get update/);
  assert.match(deps, /apt-get install -y wget ca-certificates xvfb x11vnc dbus-x11 libgbm1 libnss3/);
  assert.match(deps, /apt-get install -y libasound2t64 \|\| \$RUN apt-get install -y libasound2/);
  assert.match(deps, /sudo -n env DEBIAN_FRONTEND=noninteractive/);
  assert.equal(spawnSync('bash', ['-n'], { input: deps, encoding: 'utf8' }).status, 0);

  const app = setup._appScript();
  for (const script of [deps, app]) {
    assert.match(script, /^if \[ "\$\{FBH_APP:-\}" = "1" \] && \[ "\$\(id -u\)" = "0" \]; then$/m);
    assert.match(script, /echo 'messagebus:x:101:' >> \/etc\/group/);
    assert.match(script, /echo 'messagebus:x:101:101:System Message Bus:\/nonexistent:\/usr\/sbin\/nologin' >> \/etc\/passwd/);
    assert.match(script, /rm -f \/etc\/group\.lock /);
    assert.match(script, /^  dpkg --configure -a$/m);
  }
  assert.equal(setup.debName, 'Freebuff-0.0.212-linux-amd64.deb');
  assert.match(app, /Freebuff-0\.0\.212-linux-amd64\.deb/);
  assert.match(app, /'\/home\/u\/FreebuffHost\/downloads\/Freebuff-0\.0\.212-linux-amd64\.deb'/);
  assert.match(app, /apt-get install -y "\$F"/);
  assert.match(app, /chmod 644 "\$F"/);
  assert.equal(spawnSync('bash', ['-n'], { input: app, encoding: 'utf8' }).status, 0);
});

test('setup scripts: proot mode uses the container data path and arm64 deb', () => {
  const platform = { isAndroid: true, containerMode: 'proot', arch: 'arm64', home: '/data/data/com.termux/files/home', prefix: '/data/data/com.termux/files/usr' };
  const setup = new Setup({
    platform,
    runner: { getDataDir: () => '/somewhere/else', capture: async () => ({ lines: [] }) },
    env: {}
  });
  assert.equal(setup.debName, 'Freebuff-0.0.212-linux-arm64.deb');
  const app = setup._appScript();
  assert.match(app, new RegExp(`'${CONTAINER_DATA_PATH}/downloads/Freebuff-0\\.0\\.212-linux-arm64\\.deb'`));
  assert.equal(spawnSync('bash', ['-n'], { input: app, encoding: 'utf8' }).status, 0);
});

test('LineSplitter handles split chunks, CR progress and split UTF-8', () => {
  const lines = [];
  const splitter = new LineSplitter((line) => lines.push(line));
  const euro = Buffer.from('price €5', 'utf8');
  splitter.push(Buffer.concat([Buffer.from('hello '), euro.subarray(0, 8)]));
  splitter.push(Buffer.concat([euro.subarray(8), Buffer.from('\r\nsecond\rprog 10%\rprog 100%\ntail')]));
  splitter.flush();
  assert.deepEqual(lines, ['hello price €5', 'second', 'prog 10%', 'prog 100%', 'tail']);
});

test('LogBus keeps a ring, forwards entries and writes the log file', async () => {
  const dir = makeTempRoot();
  const file = path.join(dir, 'logs', 'host.log');
  const bus = new LogBus({ file, maxEntries: 4 });
  const seen = [];
  bus.on('entry', (entry) => seen.push(entry));
  bus.log('system', 'one');
  bus.log('linux', 'two\nthree', { kind: 'out' });
  const added = bus.log('android', 'four', { kind: 'cmd' });
  assert.equal(added.length, 1);
  assert.equal(added[0].kind, 'cmd');
  assert.equal(bus.entries.length, 4);
  assert.deepEqual(bus.entries.map((e) => e.text), ['one', 'two', 'three', 'four']);
  assert.equal(seen.length, 4);
  assert.ok(bus.entries[3].id > bus.entries[0].id);
  bus.log('system', 'five');
  assert.deepEqual(bus.entries.map((e) => e.text), ['two', 'three', 'four', 'five']);
  await new Promise((resolve) => setTimeout(resolve, 80));
  bus.close();
  const content = fs.readFileSync(file, 'utf8');
  assert.match(content, /\[system\] one/);
  assert.match(content, /\[linux\] two/);
  assert.match(content, /\[android\] four/);
  assert.ok(bus.recent(2).map((e) => e.text).join() === 'four,five');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('WebSocket framing helpers', () => {
  assert.equal(wsAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');

  // encodeWsFrame -> our test client parser
  for (const size of [0, 5, 125, 126, 300, 65535, 65536, 70000]) {
    const payload = Buffer.alloc(size, 0xab);
    const frame = encodeWsFrame(0x2, payload);
    const { frames, rest } = parseServerFrames(frame);
    assert.equal(rest.length, 0);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].opcode, 0x2);
    assert.ok(frames[0].payload.equals(payload));
  }

  // masked client frames parsed across arbitrary chunk boundaries
  const parser = new WsFrameParser();
  const payload = Buffer.from(Array.from({ length: 70000 }, (_, i) => i & 0xff));
  const big = wsClientFrame(0x2, payload);
  const out = [];
  for (let i = 0; i < big.length; i += 137) {
    out.push(...parser.push(big.subarray(i, i + 137)));
  }
  assert.equal(out.length, 1);
  assert.ok(out[0].payload.equals(payload));
  assert.equal(out[0].opcode, 0x2);

  // multiple frames in one chunk, including small lengths
  const two = Buffer.concat([wsClientFrame(0x9, Buffer.from('hi')), wsClientFrame(0x2, Buffer.from([1, 2, 3]))]);
  const parsed = parser.push(two);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].opcode, 0x9);
  assert.equal(parsed[0].payload.toString(), 'hi');
  assert.deepEqual(Array.from(parsed[1].payload), [1, 2, 3]);

  // oversized frame rejected
  const evil = Buffer.alloc(10);
  evil[0] = 0x82;
  evil[1] = 0x80 | 127;
  evil.writeBigUInt64BE(BigInt(200 * 1024 * 1024), 2);
  assert.throws(() => parser.push(evil), /too large/);
});

test('network helpers pick a free port and detect listeners', async () => {
  const port = await findFreeTcpPort(35000);
  assert.equal(await isPortOpen(port), false);
  const net = await import('node:net');
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(port, '127.0.0.1', resolve));
  assert.equal(await isPortOpen(port), true);
  const next = await findFreeTcpPort(port);
  assert.notEqual(next, port);
  await new Promise((resolve) => srv.close(resolve));
  assert.equal(formatDuration(250), '250ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(65000), '1m 05s');
});

test('fsbrowse lists folders, hides dotfiles, creates folders and warns about phone storage', () => {
  const root = makeTempRoot();
  fs.mkdirSync(path.join(root, 'beta'));
  fs.mkdirSync(path.join(root, 'Alpha'));
  fs.mkdirSync(path.join(root, '.hidden'));
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  fs.symlinkSync(path.join(root, 'beta'), path.join(root, 'link-dir'));
  const listing = listDirs(root, { home: root });
  assert.equal(listing.path, fs.realpathSync(root));
  assert.deepEqual(listing.dirs.map((d) => d.name), ['Alpha', 'beta', 'link-dir']);
  assert.equal(listing.writable, true);
  assert.equal(listing.parent, path.dirname(fs.realpathSync(root)));
  assert.equal(listing.warning, null);
  assert.match(listDirs(path.join(root, 'missing'), { home: root }).error, /Folder not found/);
  assert.match(listDirs(path.join(root, 'file.txt'), { home: root }).error, /Not a folder/);

  assert.ok(makeDir(root, 'New Folder', { home: root }).path.endsWith('New Folder'));
  assert.match(makeDir(root, 'New Folder', { home: root }).error, /already exists/);
  assert.match(makeDir(root, '../escape', { home: root }).error, /without slashes/);
  assert.match(makeDir(root, '..', { home: root }).error, /without slashes/);

  assert.match(sharedStorageWarning('/storage/emulated/0/FreebuffHost'), /shared phone storage/);
  assert.match(sharedStorageWarning('/sdcard/Freebuff'), /shared phone storage/);
  assert.equal(sharedStorageWarning('/data/data/com.termux/files/home/FreebuffHost'), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('platform detection: host, forced Android, su lookup', () => {
  const root = makeTempRoot();
  const bin = path.join(root, 'bin');
  installTools(bin, ['su']);
  const env = { HOME: root, PATH: bin, PREFIX: path.join(root, 'prefix') };

  const host = detectPlatform({ env, platform: 'linux', uid: 1000 });
  assert.equal(host.isAndroid, false);
  assert.equal(host.containerMode, 'host');
  assert.equal(host.androidSu, null);

  const fakeAndroid = detectPlatform({ env: { ...env, FBH_FORCE_ANDROID: '1' }, platform: 'linux', uid: 1000 });
  assert.equal(fakeAndroid.isAndroid, true);
  assert.equal(fakeAndroid.containerMode, 'proot');
  assert.equal(fakeAndroid.androidSu, path.join(bin, 'su'));
  assert.equal(findSu(env), path.join(bin, 'su'));

  const termux = detectPlatform({
    env: { HOME: '/data/data/com.termux/files/home', PATH: '/usr/bin:/bin', PREFIX: '/data/data/com.termux/files/usr', TERMUX_VERSION: '0.118' },
    platform: 'linux',
    uid: 10123
  });
  assert.equal(termux.isAndroid, true);
  assert.equal(whichSync('definitely-not-a-real-binary-xyz', env), null);
  fs.rmSync(root, { recursive: true, force: true });
});

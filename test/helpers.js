// Shared helpers for Freebuff Host tests.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { sleep } from '../src/util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.join(__dirname, 'fixtures');
export const FAKE_SRC = path.join(FIXTURES, 'fakebin');
export const FAKE_DEB = path.join(FIXTURES, 'fake.deb');

export const ALL_TOOLS = ['Xvfb', 'x11vnc', 'dbus-launch', 'freebuff', 'apt-get', 'wget', 'sudo', 'pkg', 'proot-distro', 'su'];
// Shims only: no X11 tools, no VNC, no Freebuff, no proot-distro (setup must install them).
export const SHIM_TOOLS = ['apt-get', 'wget', 'sudo', 'pkg', 'su'];

export function makeTempRoot(prefix = 'fbh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function installTools(dir, names) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const dest = path.join(dir, name);
    fs.copyFileSync(path.join(FAKE_SRC, name), dest);
    fs.chmodSync(dest, 0o755);
  }
}

export async function createTestApp({
  mode = 'host',
  tools = ALL_TOOLS,
  env: extraEnv = {},
  installFreebuff = true,
  root: existingRoot = null,
  onShutdown = undefined,
  updateChecker = undefined
} = {}) {
  const root = existingRoot || makeTempRoot();
  const fakebin = path.join(root, 'fakebin');
  installTools(fakebin, tools);
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const freebuffDest = path.join(root, 'opt', 'Freebuff', 'freebuff');
  if (installFreebuff) {
    fs.mkdirSync(path.dirname(freebuffDest), { recursive: true });
    fs.copyFileSync(path.join(FAKE_SRC, 'freebuff'), freebuffDest);
    fs.chmodSync(freebuffDest, 0o755);
  }
  const PATH = [...new Set([
    fakebin,
    path.dirname(process.execPath),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ])].join(':');

  const env = {
    ...process.env,
    PATH,
    HOME: home,
    FBH_DATA_DIR: dataDir,
    FBH_FORCE_ANDROID: mode === 'android' ? '1' : '0',
    PREFIX: path.join(root, 'prefix'),
    FBH_FREEBUFF_BIN: freebuffDest,
    FBH_FREEBUFF_DESKTOP: path.join(root, 'no-such.desktop'),
    FBH_APP_GRACE_MS: '220',
    FBH_STOP_TIMEOUT_MS: '1200',
    FBH_START_TIMEOUT_MS: '8000',
    FBH_VNC_TIMEOUT_MS: '5000',
    FBH_EXTRA_ORIGINS: 'https://panel.example',
    FAKE_LOG: path.join(root, 'fake.log'),
    FAKE_TOOLS_SRC: FAKE_SRC,
    FAKE_FREEBUFF_SRC: path.join(FAKE_SRC, 'freebuff'),
    FAKE_FREEBUFF_DEST: freebuffDest,
    FAKE_DEB_SRC: FAKE_DEB,
    FAKE_INSTALL_DIR: fakebin,
    FAKE_PROOT_DEST: fakebin,
    FAKE_PROOT_FIXTURE: path.join(FAKE_SRC, 'proot-distro'),
    ...extraEnv
  };

  const app = createApp({ env, dataDir, persistPointer: false, onShutdown, updateChecker });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const port = app.server.address().port;

  return {
    root,
    fakebin,
    dataDir,
    home,
    freebuffDest,
    env,
    app,
    port,
    fakeLog() {
      try {
        return fs.readFileSync(env.FAKE_LOG, 'utf8');
      } catch {
        return '';
      }
    },
    async close({ keep = false } = {}) {
      await app.close();
      if (!keep) {
        try {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // ignore cleanup errors
        }
      }
    }
  };
}

export async function api(port, method, pathname, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

export function openSse(port) {
  const events = [];
  const listeners = new Set();
  let connected = false;
  let cursor = 0;
  const req = http.get(
    { host: '127.0.0.1', port, path: '/api/events', headers: { Accept: 'text/event-stream' } },
    (res) => {
      connected = true;
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          let data;
          try {
            data = JSON.parse(dataLines.join('\n'));
          } catch {
            continue;
          }
          const ev = { event, data };
          events.push(ev);
          for (const listener of [...listeners]) listener(ev);
        }
      });
    }
  );
  req.on('error', () => {});

  return {
    events,
    get connected() {
      return connected;
    },
    // Each call only looks at events that arrived after the previous match.
    waitFor(predicate, timeoutMs = 8000, label = 'event') {
      return new Promise((resolve, reject) => {
        const finish = (ev) => {
          clearTimeout(timer);
          listeners.delete(listener);
          cursor = Math.max(cursor, events.lastIndexOf(ev) + 1);
          resolve(ev);
        };
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(new Error(`Timed out waiting for ${label}. Saw: ${events.map((e) => e.event).join(',')}`));
        }, timeoutMs);
        const listener = (ev) => {
          if (predicate(ev)) finish(ev);
        };
        for (let i = cursor; i < events.length; i++) {
          if (predicate(events[i])) {
            finish(events[i]);
            return;
          }
        }
        listeners.add(listener);
      });
    },
    close() {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
  };
}

export async function waitUntil(fn, { timeout = 8000, interval = 40, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${label}`);
    await sleep(interval);
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function pidsFor(log, tool) {
  const re = new RegExp(`^${tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} pid=(\\d+)`, 'gm');
  const pids = [];
  let m;
  while ((m = re.exec(log)) !== null) pids.push(Number(m[1]));
  return pids;
}

export function allFakePids(log) {
  const re = /^(\S+) pid=(\d+)/gm;
  const out = [];
  let m;
  while ((m = re.exec(log)) !== null) out.push({ tool: m[1], pid: Number(m[2]) });
  return out;
}

// Minimal WebSocket client helpers (receive raw frames / send masked frames) for proxy tests.
export function wsClientFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

export function parseServerFrames(buf) {
  const frames = [];
  let rest = buf;
  for (;;) {
    if (rest.length < 2) break;
    const b0 = rest[0];
    const b1 = rest[1];
    const opcode = b0 & 0x0f;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (rest.length < 4) break;
      len = rest.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (rest.length < 10) break;
      len = Number(rest.readBigUInt64BE(2));
      off = 10;
    }
    if (rest.length < off + len) break;
    frames.push({ opcode, payload: Buffer.from(rest.subarray(off, off + len)) });
    rest = rest.subarray(off + len);
  }
  return { frames, rest };
}

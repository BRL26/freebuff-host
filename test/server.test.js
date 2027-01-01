// Tests for the real server entry point: args, banner, shutdown API, signals, port fallback.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'server.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// A port that is currently held by a blocker, with the next port free.
async function blockedPortWithFreeNext() {
  for (let i = 0; i < 40; i++) {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const port = blocker.address().port;
    const nextFree = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port + 1, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (nextFree) return { blocker, port };
    await new Promise((resolve) => blocker.close(resolve));
  }
  throw new Error('Could not find a port pair');
}

function startServer(args, env = {}) {
  const child = spawn(process.execPath, [SERVER, ...args], {
    cwd: ROOT,
    env: { ...process.env, FBH_FORCE_ANDROID: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    exited,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    async waitOutput(regex, timeoutMs = 8000) {
      const start = Date.now();
      for (;;) {
        if (regex.test(stdout)) return stdout;
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Timed out waiting for ${regex}. stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  };
}

test('server --help prints usage and exits 0', async () => {
  const srv = startServer(['--help']);
  const res = await srv.exited;
  assert.equal(res.code, 0);
  assert.match(srv.stdout, /Usage: node server\.js/);
  assert.match(srv.stdout, /--port/);
  assert.match(srv.stdout, /--data-dir/);
  assert.match(srv.stdout, /FBH_FORCE_ANDROID/);
});

test('server starts with --port/--data-dir, serves state, and /api/shutdown exits 0', async (t) => {
  const dataDir = makeTempDir('fbh-srv-data-');
  const port = await freePort();
  const pointerFile = path.join(ROOT, '.data-dir.json');
  const hadPointer = fs.existsSync(pointerFile);
  const srv = startServer(['--port', String(port), '--host', '127.0.0.1', '--data-dir', dataDir]);
  t.after(async () => {
    if (srv.child.exitCode === null) srv.child.kill('SIGKILL');
    if (!hadPointer) fs.rmSync(pointerFile, { force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const out = await srv.waitOutput(new RegExp(`Panel: http://127\\.0\\.0\\.1:${port}/`));
  assert.match(out, /Freebuff Host v/);
  assert.ok(out.includes(`Data:  ${fs.realpathSync(dataDir)}`), `banner shows data folder: ${out}`);
  assert.equal(fs.existsSync(pointerFile), hadPointer, '--data-dir does not write the pointer file in the app folder');

  const state = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json());
  assert.equal(state.dataDir, fs.realpathSync(dataDir));
  assert.equal(state.host.phase, 'off');
  assert.equal(state.platform.isAndroid, false);
  assert.equal(state.setup.checkedAt, null);

  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Freebuff <span>Host<\/span>/);

  const shut = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
  assert.equal(shut.status, 200);
  assert.deepEqual(await shut.json(), { ok: true });

  const res = await Promise.race([
    srv.exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit after shutdown API')), 6000))
  ]);
  assert.equal(res.code, 0);
  assert.equal(res.signal, null);
});

test('server exits 0 on SIGTERM and SIGINT', async (t) => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const dataDir = makeTempDir('fbh-srv-sig-');
    const port = await freePort();
    const srv = startServer(['--port', String(port), '--host', '127.0.0.1', '--data-dir', dataDir]);
    t.after(() => {
      if (srv.child.exitCode === null) srv.child.kill('SIGKILL');
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await srv.waitOutput(new RegExp(`Panel: http://127\\.0\\.0\\.1:${port}/`));
    srv.child.kill(signal);
    const res = await Promise.race([
      srv.exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`server did not exit on ${signal}`)), 6000))
    ]);
    assert.equal(res.code, 0, `exit code after ${signal}`);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server picks the next port when PORT is already in use', async (t) => {
  const dataDir = makeTempDir('fbh-srv-fallback-');
  const { blocker, port } = await blockedPortWithFreeNext();
  const srv = startServer(['--host', '127.0.0.1', '--data-dir', dataDir], { PORT: String(port) });
  t.after(async () => {
    if (srv.child.exitCode === null) srv.child.kill('SIGKILL');
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const out = await srv.waitOutput(new RegExp(`Panel: http://127\\.0\\.0\\.1:${port + 1}/`));
  assert.ok(out.includes(`:${port + 1}/`));
  const state = await fetch(`http://127.0.0.1:${port + 1}/api/state`).then((r) => r.json());
  assert.equal(state.host.phase, 'off');

  srv.child.kill('SIGTERM');
  const res = await srv.exited;
  assert.equal(res.code, 0);
});

test('server prints an error and exits 1 when the port cannot be bound', async (t) => {
  const dataDir = makeTempDir('fbh-srv-bad-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // Explicit --port disables the fallback, so binding a busy port must fail.
  const port = await freePort();
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const srv = startServer(['--port', String(port), '--host', '127.0.0.1', '--data-dir', dataDir]);
  const res = await Promise.race([
    srv.exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit on busy port')), 6000))
  ]);
  assert.equal(res.code, 1);
  assert.match(srv.stderr, /Could not start Freebuff Host/);
});

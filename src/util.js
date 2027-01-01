// Small helpers with no external dependencies.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function whichSync(cmd, env = process.env) {
  if (!cmd) return null;
  if (cmd.includes('/')) return isExecutable(cmd) ? cmd : null;
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, cmd);
    if (isExecutable(full)) return full;
  }
  return null;
}

export function resolveUserPath(input, home) {
  let s = String(input ?? '').trim();
  if (!s) return s;
  if (s === '~') s = home || s;
  else if (s.startsWith('~/')) s = path.join(home || '', s.slice(2));
  return path.resolve(s);
}

export function shortenHome(p, home) {
  if (home && (p === home || p.startsWith(home + path.sep))) return '~' + p.slice(home.length);
  return p;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeFileAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function writeJsonAtomic(file, obj) {
  writeFileAtomic(file, JSON.stringify(obj, null, 2) + '\n');
}

// Quote one word for a POSIX shell script.
export function shq(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

// Split a byte stream into lines. Handles \n, \r\n and \r (progress output).
export class LineSplitter {
  constructor(onLine) {
    this.onLine = onLine;
    this.buf = '';
    this.decoder = new StringDecoder('utf8');
  }

  push(chunk) {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this._drain();
  }

  _drain() {
    let m;
    while ((m = /\r\n|\n|\r/.exec(this.buf)) !== null) {
      const line = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      if (line.length > 0) this.onLine(line);
    }
  }

  flush() {
    this.buf += this.decoder.end();
    if (this.buf.length > 0) {
      this.onLine(this.buf);
      this.buf = '';
    }
  }
}

export function isPortOpen(port, host = '127.0.0.1', timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(value);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

export async function findFreeTcpPort(start, { host = '127.0.0.1', tries = 60 } = {}) {
  for (let port = start; port < start + tries; port++) {
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, host, () => srv.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`No free TCP port found near ${start}.`);
}

// Stop a detached child together with everything in its process group.
export function killGroup(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    try {
      child.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
}

export function errorMessage(err) {
  if (!err) return 'Unknown error';
  return err.message ? err.message : String(err);
}

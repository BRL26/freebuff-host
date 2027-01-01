// Runs commands in the Linux environment (default) or on the Android host.
//
// Linux target:
//   Android/Termux -> inside the Debian proot container via `proot-distro login`
//   Linux host     -> directly with bash
// Android target:
//   Termux user shell (so `android su -c ...` works for root commands)

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { CONTAINER_DATA_PATH, CONTAINER_NAME } from './constants.js';
import {
  LineSplitter,
  errorMessage,
  formatDuration,
  killGroup,
  shq,
  whichSync
} from './util.js';

// "android <command>" and "linux <command>" pick a target. Everything else is Linux.
export function parseCommand(raw) {
  const input = String(raw ?? '').trim();
  if (!input) return { error: 'Type a command first.' };
  const match = input.match(/^(android|linux)\s+([\s\S]+)$/i);
  if (match) {
    const target = match[1].toLowerCase();
    const command = match[2].trim();
    if (!command) return { error: `"${match[1]}" needs a command after it.` };
    return { target, command };
  }
  if (/^android$/i.test(input)) {
    return { error: 'Usage: android <command> — runs the command on the Android host.' };
  }
  if (/^linux$/i.test(input)) {
    return { error: 'Usage: linux <command> — runs the command in Linux (the default target).' };
  }
  return { target: 'linux', command: input };
}

export function containerLoginArgs(command, dataDir) {
  return [
    'login',
    CONTAINER_NAME,
    '--bind',
    `${dataDir}:${CONTAINER_DATA_PATH}`,
    '--',
    'bash',
    '-lc',
    command
  ];
}

export function linuxDataDir(platform, hostDataDir) {
  return platform.containerMode === 'proot' ? CONTAINER_DATA_PATH : hostDataDir;
}

// In the container, start console commands in the shared data folder (as in host mode).
export function consoleScript(command, { proot }) {
  if (!proot) return command;
  return `cd ${shq(CONTAINER_DATA_PATH)} 2>/dev/null || true\n${command}`;
}

export class Runner {
  constructor({ platform, logbus, getDataDir, env = process.env }) {
    this.platform = platform;
    this.logbus = logbus;
    this.getDataDir = getDataDir;
    this.env = env;
    this.running = new Map();
    this._seq = 0;
  }

  _prootBinary() {
    const bin = whichSync('proot-distro', this.env);
    if (!bin) throw new Error('proot-distro is not installed. Run setup first.');
    return bin;
  }

  prootAvailable() {
    return Boolean(whichSync('proot-distro', this.env));
  }

  // Spec for the Linux target.
  resolveLinuxSpec(command, { dataDir, cwd } = {}) {
    const dir = dataDir || this.getDataDir();
    const options = { cwd: cwd || dir, env: this.env };
    if (this.platform.containerMode === 'proot') {
      return { bin: this._prootBinary(), args: containerLoginArgs(command, dir), options };
    }
    return { bin: 'bash', args: ['-lc', command], options };
  }

  // Spec for the Android target (Termux user shell).
  resolveAndroidSpec(command, { dataDir } = {}) {
    if (!this.platform.isAndroid) {
      throw new Error('The android target is only available when Freebuff Host runs on Android (Termux).');
    }
    const dir = dataDir || this.getDataDir();
    return { bin: 'bash', args: ['-lc', command], options: { cwd: dir, env: this.env } };
  }

  // Start a long running service (Xvfb, x11vnc, Freebuff) in the Linux target.
  spawnService({ name, source, script }) {
    const spec = this.resolveLinuxSpec(script);
    const handle = this._spawnStream(spec, { source, meta: { service: name } });
    handle.name = name;
    return handle;
  }

  // Run a blocking setup step and wait for it. Returns the result plus the last output lines.
  runStep({ target = 'linux', command, source = 'setup' }) {
    const spec = target === 'android' ? this.resolveAndroidSpec(command) : this.resolveLinuxSpec(command);
    const lines = [];
    const handle = this._spawnStream(spec, {
      source,
      onLine: (line) => {
        if (!String(line).trim()) return;
        lines.push(String(line).trim());
        if (lines.length > 30) lines.shift();
      }
    });
    return handle.done.then((result) => ({ ...result, lines }));
  }

  // Run a command without logging it (used by setup checks).
  capture({ target = 'linux', command }) {
    const spec = target === 'android' ? this.resolveAndroidSpec(command) : this.resolveLinuxSpec(command);
    const lines = [];
    const handle = this._spawnStream(spec, {
      source: target,
      silent: true,
      onLine: (line) => lines.push(line)
    });
    return handle.done.then((result) => ({ ...result, lines }));
  }

  // Console command: returns at once and streams output into the console.
  runUserCommand({ target, command }) {
    const id = `c${++this._seq}`;
    const startedAt = Date.now();
    this.logbus.log(target, command, { kind: 'cmd', cmdId: id, target });
    let spec;
    try {
      if (target === 'android') {
        spec = this.resolveAndroidSpec(command);
      } else {
        const script = consoleScript(command, { proot: this.platform.containerMode === 'proot' });
        spec = this.resolveLinuxSpec(script);
      }
    } catch (err) {
      this._finishCommand(id, target, startedAt, { code: null, signal: null, error: err });
      return { id, target, command };
    }
    const handle = this._spawnStream(spec, {
      source: target,
      meta: { cmdId: id, target },
      kindFor: (stream) => (stream === 'stderr' ? 'err' : 'out'),
      onExit: (result) => this._finishCommand(id, target, startedAt, result)
    });
    this.running.set(id, handle);
    return { id, target, command };
  }

  _finishCommand(id, target, startedAt, result) {
    this.running.delete(id);
    const durationMs = Date.now() - startedAt;
    let text;
    if (result.error) text = `exit failed · ${errorMessage(result.error)}`;
    else if (result.signal) text = `exit ${result.signal} · ${formatDuration(durationMs)}`;
    else text = `exit ${result.code} · ${formatDuration(durationMs)}`;
    this.logbus.log(target, text, {
      kind: 'exit',
      cmdId: id,
      target,
      exitCode: result.code,
      signal: result.signal,
      durationMs
    });
  }

  _spawnStream(spec, { source, meta = {}, onLine = null, onExit = null, kindFor = null, silent = false }) {
    let exited = false;
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const events = new EventEmitter();
    const handle = {
      name: null,
      child: null,
      pid: null,
      exited: false,
      code: null,
      signal: null,
      error: null,
      intentional: false,
      lastLines: [],
      events,
      done,
      kill(signal = 'SIGTERM') {
        if (exited) return false;
        return killGroup(child, signal);
      },
      killHard() {
        return handle.kill('SIGKILL');
      }
    };

    const emitLine = (line, stream) => {
      handle.lastLines.push(line);
      if (handle.lastLines.length > 60) handle.lastLines.shift();
      if (!silent) this.logbus.log(source, line, { ...meta, kind: kindFor ? kindFor(stream) : 'out' });
      events.emit('line', line, stream);
      if (onLine) {
        try {
          onLine(line, stream);
        } catch {
          // Listener errors must not break the stream.
        }
      }
    };

    const outSplit = new LineSplitter((line) => emitLine(line, 'stdout'));
    const errSplit = new LineSplitter((line) => emitLine(line, 'stderr'));

    const finalize = (result) => {
      if (exited) return;
      exited = true;
      handle.exited = true;
      handle.code = result.code ?? null;
      handle.signal = result.signal ?? null;
      handle.error = result.error || null;
      try {
        outSplit.flush();
      } catch {
        // ignore
      }
      try {
        errSplit.flush();
      } catch {
        // ignore
      }
      resolveDone({ code: handle.code, signal: handle.signal, error: handle.error });
      if (onExit) {
        try {
          onExit({ code: handle.code, signal: handle.signal, error: handle.error });
        } catch {
          // ignore
        }
      }
    };

    let child;
    try {
      child = spawn(spec.bin, spec.args, {
        ...spec.options,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      finalize({ code: null, signal: null, error: err });
      return handle;
    }
    handle.child = child;
    handle.pid = child.pid;
    child.stdout.on('data', (chunk) => outSplit.push(chunk));
    child.stderr.on('data', (chunk) => errSplit.push(chunk));

    let exitInfo = null;
    let exitTimer = null;
    child.once('error', (err) => finalize({ code: null, signal: null, error: err }));
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      // Normally 'close' follows at once and flushes stdio. A background child can keep
      // the pipes open, so finalize anyway shortly after exit.
      exitTimer = setTimeout(() => finalize(exitInfo), 100);
    });
    child.once('close', (code, signal) => {
      if (exitTimer) clearTimeout(exitTimer);
      finalize(exitInfo || { code, signal });
    });
    return handle;
  }

  stopAll() {
    for (const handle of this.running.values()) {
      handle.kill('SIGTERM');
      const t = setTimeout(() => {
        if (!handle.exited) handle.killHard();
      }, 800);
      t.unref?.();
    }
    this.running.clear();
  }

  snapshotCommands() {
    return [...this.running.values()].map((h) => ({ pid: h.pid }));
  }
}

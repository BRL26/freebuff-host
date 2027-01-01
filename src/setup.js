// Setup checks and install steps (Termux + proot-distro + Debian + desktop tools + Freebuff).

import fs from 'node:fs';
import path from 'node:path';
import {
  CONTAINER_NAME,
  FREEBUFF_BIN,
  FREEBUFF_DESKTOP,
  freebuffDebName,
  freebuffDebUrl
} from './constants.js';
import { errorMessage, shq, whichSync } from './util.js';
import { linuxDataDir } from './runner.js';

const STEP_LABELS = {
  proot: 'proot-distro (Termux)',
  debian: 'Debian container',
  deps: 'Display & VNC tools',
  app: 'Freebuff desktop app'
};

const REQUIRED_TOOLS = ['Xvfb', 'x11vnc', 'dbus-launch', 'wget'];

export class Setup {
  constructor({ platform, runner, env = process.env, logbus = null, config = {}, onChange = () => {} }) {
    this.platform = platform;
    this.runner = runner;
    this.env = env;
    this.logbus = logbus;
    this.onChange = onChange;
    this.config = config;
    this.freebuffBin = config.freebuffBin || env.FBH_FREEBUFF_BIN || FREEBUFF_BIN;
    this.freebuffDesktop = config.freebuffDesktop || env.FBH_FREEBUFF_DESKTOP || FREEBUFF_DESKTOP;
    this.debName = config.debName || freebuffDebName(platform.arch);
    this.debUrl = config.debUrl || freebuffDebUrl(platform.arch, this.debName);
    this.running = false;
    this.error = null;
    this.checkedAt = null;
    this.ready = null;
    this.steps = this._initialSteps();
    this._chain = Promise.resolve();
  }

  _stepIds() {
    const ids = [];
    if (this.platform.appMode) ids.push('debian');
    else if (this.platform.isAndroid) ids.push('proot', 'debian');
    ids.push('deps', 'app');
    return ids;
  }

  _initialSteps() {
    return this._stepIds().map((id) => ({
      id,
      label: STEP_LABELS[id],
      ok: null,
      detail: 'Not checked yet'
    }));
  }

  snapshot() {
    return {
      running: this.running,
      error: this.error,
      checkedAt: this.checkedAt,
      ready: this.ready,
      steps: this.steps.map((step) => ({ ...step }))
    };
  }

  _log(text) {
    if (this.logbus) this.logbus.log('setup', text);
  }

  _emit() {
    try {
      this.onChange(this.snapshot());
    } catch {
      // ignore listener errors
    }
  }

  _runtimeDir() {
    const prefix = this.platform.prefix || '/data/data/com.termux/files/usr';
    return path.join(prefix, 'var', 'lib', 'proot-distro');
  }

  _containerInstalled() {
    const runtime = this._runtimeDir();
    const candidates = [
      path.join(runtime, 'containers', CONTAINER_NAME, 'rootfs'),
      path.join(runtime, 'installed-rootfs', CONTAINER_NAME)
    ];
    return candidates.some((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
  }

  // Run all checks silently and update this.steps.
  async _refresh() {
    const results = {};
    if (this.platform.appMode) {
      // The app ships its own Debian rootfs, so the container is always present.
      results.debian = { ok: true, detail: 'Bundled with the app' };
    } else if (this.platform.isAndroid) {
      const proot = whichSync('proot-distro', this.env);
      results.proot = proot
        ? { ok: true, detail: 'Installed' }
        : { ok: false, detail: 'Not installed' };
      const installed = this._containerInstalled();
      results.debian = installed
        ? { ok: true, detail: 'Debian is installed' }
        : { ok: false, detail: results.proot.ok ? 'Not installed yet' : 'Needs proot-distro first' };
    }

    const containerReady = this.platform.appMode || !this.platform.isAndroid || results.debian.ok;
    if (containerReady) {
      const script = [
        ...REQUIRED_TOOLS.map(
          (bin) =>
            `if command -v ${bin} >/dev/null 2>&1; then echo "FBH_DEP ok ${bin}"; else echo "FBH_DEP missing ${bin}"; fi`
        ),
        `if [ -x ${shq(this.freebuffBin)} ]; then echo "FBH_APP ok"; else echo "FBH_APP missing"; fi`
      ].join('; ');

      let lines = [];
      let result = { code: null, lines: [] };
      try {
        result = await this.runner.capture({ target: 'linux', command: script });
        lines = result.lines;
      } catch {
        lines = [];
      }
      const missing = REQUIRED_TOOLS.filter((bin) => !lines.includes(`FBH_DEP ok ${bin}`));
      const sawDeps = lines.some((line) => line.startsWith('FBH_DEP '));
      if (missing.length === 0 && sawDeps) {
        results.deps = { ok: true, detail: 'All tools are present' };
      } else if (!sawDeps) {
        results.deps = {
          ok: false,
          detail: result.error
            ? errorMessage(result.error)
            : lines[0] || 'Could not check the Linux environment'
        };
      } else {
        results.deps = { ok: false, detail: `Missing: ${missing.join(', ')}` };
      }
      if (lines.includes('FBH_APP ok')) {
        results.app = { ok: true, detail: 'Installed' };
      } else if (!sawDeps) {
        results.app = { ok: false, detail: 'Could not check the Linux environment' };
      } else {
        results.app = { ok: false, detail: 'Not installed yet' };
      }
    } else {
      results.deps = { ok: false, detail: 'Needs Debian first' };
      results.app = { ok: false, detail: 'Needs Debian first' };
    }

    this.steps = this._stepIds().map((id) => {
      const res = results[id] || { ok: false, detail: 'Unknown' };
      return { id, label: STEP_LABELS[id], ok: Boolean(res.ok), detail: res.detail };
    });
    this.checkedAt = Date.now();
    this.ready = this.steps.every((step) => step.ok);
    return this.snapshot();
  }

  // Public check (logs a short summary).
  async check() {
    const snapshot = await this._refresh();
    if (!this.running) {
      const missing = snapshot.steps.filter((step) => !step.ok).map((step) => step.label);
      this._log(
        missing.length
          ? `Setup check: not ready. Missing: ${missing.join(', ')}.`
          : 'Setup check: everything is ready.'
      );
      this._emit();
    }
    return snapshot;
  }

  // Make sure everything is installed. Runs only the missing steps. Safe to call repeatedly.
  ensure() {
    const run = this._chain.then(() => this._ensure(), () => this._ensure());
    this._chain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  async _ensure() {
    this.running = true;
    this.error = null;
    this._emit();
    try {
      this._log('Checking setup…');
      await this._refresh();
      let guard = 0;
      while (guard++ < 8) {
        const next = this.steps.find((step) => !step.ok);
        if (!next) break;
        await this._install(next.id);
        await this._refresh();
        const after = this.steps.find((step) => step.id === next.id);
        if (after && !after.ok) {
          throw new Error(`${after.label}: ${after.detail}`);
        }
      }
      if (!this.steps.every((step) => step.ok)) {
        throw new Error('Setup is not complete.');
      }
      this.error = null;
      this._log('Setup is ready.');
    } catch (err) {
      this.error = errorMessage(err);
      this.ready = false;
      this._log(`Setup failed: ${this.error}`);
    } finally {
      this.running = false;
      this._emit();
    }
    return this.snapshot();
  }

  async _run(target, command) {
    const result = await this.runner.runStep({ target, command, source: 'setup' });
    if (result.code !== 0) {
      if (result.error) throw new Error(errorMessage(result.error));
      if (result.signal) throw new Error(`The command stopped (${result.signal}).`);
      const tail = (result.lines || []).slice(-3).join(' | ');
      throw new Error(`The command failed with exit code ${result.code}${tail ? `: ${tail}` : '.'}`);
    }
    return result;
  }

  async _install(id) {
    if (id === 'proot') {
      this._log('Installing proot-distro in Termux (pkg)…');
      await this._run('android', 'pkg update -y && pkg install -y proot-distro');
      if (!whichSync('proot-distro', this.env)) {
        throw new Error('proot-distro is still missing after pkg install.');
      }
      return;
    }
    if (id === 'debian') {
      this._log('Installing Debian with proot-distro. This downloads the root filesystem…');
      await this._run('android', `proot-distro install ${CONTAINER_NAME}`);
      if (!this._containerInstalled()) {
        throw new Error('The Debian container is still missing after install.');
      }
      return;
    }
    if (id === 'deps') {
      this._log('Installing desktop tools (Xvfb, x11vnc, dbus and libraries)…');
      await this._run('linux', this._depsScript());
      return;
    }
    if (id === 'app') {
      this._log(`Installing Freebuff desktop (${this.debName})…`);
      await this._run('linux', this._appScript());
      return;
    }
    throw new Error(`Unknown setup step: ${id}`);
  }

  _privPrefixBlock() {
    // On a Linux host, system package installs need root (directly or through sudo -n).
    // Inside the proot container the user is already root.
    return `RUN=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    RUN="sudo -n env DEBIAN_FRONTEND=noninteractive"
  else
    echo "FBH_ERROR root or sudo is required to install system packages on this Linux host."
    exit 1
  fi
fi`;
  }

  _dbusUserBlock() {
    // The bundled container runs proot with --link2symlink. Shadow's
    // groupadd/useradd use hard-link lock files that can fail there.
    // The D-Bus package postinst creates the "messagebus" user through
    // adduser. Create that system user directly first: adduser then sees
    // an existing system user and exits 0 without calling groupadd/useradd.
    return `if [ "\${FBH_APP:-}" = "1" ] && [ "$(id -u)" = "0" ]; then
  rm -f /etc/group.lock /etc/gshadow.lock /etc/passwd.lock /etc/shadow.lock /etc/subuid.lock /etc/subgid.lock /etc/group.[0-9]* /etc/gshadow.[0-9]* /etc/passwd.[0-9]* /etc/shadow.[0-9]*
  if ! grep -q '^messagebus:' /etc/group 2>/dev/null; then
    echo 'messagebus:x:101:' >> /etc/group
  fi
  if ! grep -q '^messagebus:' /etc/gshadow 2>/dev/null; then
    echo 'messagebus:!::' >> /etc/gshadow
  fi
  if ! grep -q '^messagebus:' /etc/passwd 2>/dev/null; then
    echo 'messagebus:x:101:101:System Message Bus:/nonexistent:/usr/sbin/nologin' >> /etc/passwd
  fi
  if ! grep -q '^messagebus:' /etc/shadow 2>/dev/null; then
    echo 'messagebus:!::0:99999:7:::' >> /etc/shadow
  fi
  dpkg --configure -a
fi`;
  }

  _depsScript() {
    return `set -e
export DEBIAN_FRONTEND=noninteractive
${this._privPrefixBlock()}
${this._dbusUserBlock()}
$RUN apt-get update
$RUN apt-get install -y wget ca-certificates xvfb x11vnc dbus-x11 libgbm1 libnss3
$RUN apt-get install -y libasound2t64 || $RUN apt-get install -y libasound2
# D-Bus needs a machine id inside the container.
$RUN mkdir -p /var/lib/dbus 2>/dev/null || true
$RUN sh -c 'if [ ! -s /etc/machine-id ] && command -v dbus-uuidgen >/dev/null 2>&1; then dbus-uuidgen --ensure=/etc/machine-id >/dev/null 2>&1 || true; fi; if [ -s /etc/machine-id ] && [ ! -s /var/lib/dbus/machine-id ]; then cp /etc/machine-id /var/lib/dbus/machine-id 2>/dev/null || true; fi' || true
echo "Desktop tools installed."
`;
  }

  _appScript() {
    const dataDir = linuxDataDir(this.platform, this.runner.getDataDir());
    const debFile = path.posix.join(dataDir, 'downloads', this.debName);
    return `set -e
export DEBIAN_FRONTEND=noninteractive
${this._privPrefixBlock()}
${this._dbusUserBlock()}
D=${shq(path.posix.join(dataDir, 'downloads'))}
F=${shq(debFile)}
mkdir -p "$D"
if [ ! -s "$F" ]; then
  echo "Downloading ${this.debName}…"
  wget -q --tries=3 --timeout=60 -O "$F.part" ${shq(this.debUrl)} || { rm -f "$F.part"; echo "FBH_ERROR Download failed. Check the internet connection."; exit 1; }
  mv "$F.part" "$F"
  chmod 644 "$F"
else
  echo "Using cached download: $F"
fi
$RUN apt-get update || echo "Warning: apt-get update failed, using the existing package lists."
$RUN apt-get install -y "$F"
if [ ! -x ${shq(this.freebuffBin)} ]; then
  echo "FBH_ERROR Freebuff is still missing after installation."
  exit 1
fi
echo "Freebuff is installed."
`;
  }
}

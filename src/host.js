// Host lifecycle: Xvfb virtual display, Freebuff (dbus-launch) and x11vnc.
//
// Each service is one long running process in the Linux environment. Keeping the
// proot-distro login process alive for the whole session also keeps its guest
// processes alive, and killing the process group stops everything cleanly.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import {
  APP_STATE_DIR,
  CONTAINER_DATA_PATH,
  DISPLAY_NUM,
  FREEBUFF_BIN,
  FREEBUFF_DESKTOP,
  SCREEN_SPEC,
  VNC_BASE_PORT
} from './constants.js';
import {
  errorMessage,
  findFreeTcpPort,
  isPortOpen,
  shq,
  sleep
} from './util.js';

export function xvfbScript(display, screen = SCREEN_SPEC) {
  return `rm -f /tmp/.X${display}-lock /tmp/.X11-unix/X${display} 2>/dev/null || true
mkdir -p /tmp/.X11-unix 2>/dev/null || true
chmod 1777 /tmp/.X11-unix 2>/dev/null || true
Xvfb :${display} -screen 0 ${screen} -nolisten tcp &
pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; exit 0' TERM INT
i=0
ready=0
while [ $i -lt 150 ]; do
  if [ -S /tmp/.X11-unix/X${display} ]; then ready=1; break; fi
  if ! kill -0 $pid 2>/dev/null; then break; fi
  i=$((i+1))
  sleep 0.1
done
if [ "$ready" != 1 ]; then
  echo "Display :${display} did not start."
  kill $pid 2>/dev/null || true
  exit 1
fi
echo "FBH_READY display :${display}"
wait $pid
`;
}

export function x11vncScript(display, port) {
  // -noshm: MIT-SHM is not usable inside the proot container (BadAccess on XShmAttach).
  return `exec x11vnc -display :${display} -localhost -forever -shared -rfbport ${port} -noshm -nopw\n`;
}

export function freebuffScript({ display, dataDir, stateDir = '', freebuffBin = FREEBUFF_BIN, freebuffDesktop = FREEBUFF_DESKTOP }) {
  // Freebuff data (HOME, cache, downloads, local data) goes into the chosen data folder.
  // In the Android app (stateDir set) Electron's profile and the Freebuff state file are kept
  // on a POSIX filesystem: Android shared storage has no symlinks or file locks, which Electron
  // needs for its single-instance lock. They live in app storage and survive app updates.
  const home = `${dataDir}/home`;
  const envBlock = stateDir
    ? `export HOME=${shq(home)}
export XDG_CONFIG_HOME=${shq(`${stateDir}/config`)}
export XDG_CACHE_HOME=${shq(`${stateDir}/cache`)}
export XDG_DATA_HOME=${shq(`${home}/.local/share`)}
export XDG_RUNTIME_DIR=/tmp/xdg
export FREEBUFF_DESKTOP_STATE_PATH=${shq(`${stateDir}/profile/state.json`)}
mkdir -p "$HOME" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR" "$(dirname "$FREEBUFF_DESKTOP_STATE_PATH")"`
    : `export HOME=${shq(home)}
export XDG_CONFIG_HOME=${shq(`${home}/.config`)}
export XDG_CACHE_HOME=${shq(`${home}/.cache`)}
export XDG_DATA_HOME=${shq(`${home}/.local/share`)}
export XDG_RUNTIME_DIR=${shq(`${dataDir}/run/xdg`)}
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$XDG_RUNTIME_DIR"`;
  return `export DISPLAY=:${display}
export ELECTRON_DISABLE_SANDBOX=1
${envBlock}
chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true
unset DBUS_SESSION_BUS_ADDRESS DBUS_SESSION_BUS_PID
APP=${shq(freebuffBin)}
if [ -r ${shq(freebuffDesktop)} ]; then
  E=$(sed -n 's/^Exec=//p' ${shq(freebuffDesktop)} | head -n 1 | sed 's/ %.*//; s/"//g')
  if [ -n "$E" ]; then APP="$E"; fi
fi
echo "Starting Freebuff on display :${display}"
exec dbus-launch --exit-with-session $APP --no-sandbox --disable-gpu --disable-dev-shm-usage
`;
}

export class HostController extends EventEmitter {
  constructor({ platform, runner, setup, getStore, logbus, env = process.env, config = {} }) {
    super();
    this.platform = platform;
    this.runner = runner;
    this.setup = setup;
    this.getStore = getStore;
    this.logbus = logbus;
    this.env = env;
    this.config = config;

    this.graceMs = Number(config.graceMs ?? env.FBH_APP_GRACE_MS ?? 1200);
    this.stopTimeoutMs = Number(config.stopTimeoutMs ?? env.FBH_STOP_TIMEOUT_MS ?? 4000);
    this.startTimeoutMs = Number(config.startTimeoutMs ?? env.FBH_START_TIMEOUT_MS ?? 20000);
    this.vncTimeoutMs = Number(config.vncTimeoutMs ?? env.FBH_VNC_TIMEOUT_MS ?? 10000);

    this.phase = 'off';
    this.display = null;
    this.vncRunning = false;
    this.vncPort = null;
    this.vncError = null;
    this.lastError = null;
    this.onSince = null;
    this.services = { display: null, app: null, vnc: null };
    this._op = Promise.resolve();
  }

  get freebuffBin() {
    return this.config.freebuffBin || this.env.FBH_FREEBUFF_BIN || FREEBUFF_BIN;
  }

  get freebuffDesktop() {
    return this.config.freebuffDesktop || this.env.FBH_FREEBUFF_DESKTOP || FREEBUFF_DESKTOP;
  }

  get _linuxData() {
    return this.platform.containerMode === 'proot' ? CONTAINER_DATA_PATH : this.getStore().dir;
  }

  _serialize(fn) {
    const run = this._op.then(fn, fn);
    this._op = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  _log(source, text) {
    this.logbus.log(source, text);
  }

  _emit() {
    this.emit('state', this.snapshot());
  }

  snapshot() {
    return {
      phase: this.phase,
      on: this.phase === 'on',
      busy: this.phase === 'starting' || this.phase === 'stopping',
      displayRunning: Boolean(this.services.display && !this.services.display.exited),
      freebuffRunning: Boolean(this.services.app && !this.services.app.exited),
      vncEnabled: this.getStore().settings.vnc !== false,
      vncRunning: this.vncRunning,
      vncPort: this.vncPort,
      vncError: this.vncError,
      display: `:${this.display || DISPLAY_NUM}`,
      startedAt: this.onSince,
      lastError: this.lastError
    };
  }

  start() {
    return this._serialize(() => this._on());
  }

  stop() {
    return this._serialize(() => this._off());
  }

  setVnc(enabled) {
    return this._serialize(() => this._setVnc(enabled));
  }

  shutdown() {
    return this._serialize(() => this._off({ quiet: true }));
  }

  async _on() {
    if (this.phase !== 'off') return this.snapshot();
    this.phase = 'starting';
    this.lastError = null;
    this.vncError = null;
    this.onSince = null;
    this._emit();
    this._log('system', 'Starting the host…');
    try {
      if (this.platform.containerMode === 'proot' && !this.runner.prootAvailable()) {
        throw new Error('proot-distro is not installed yet. Run setup first.');
      }
      const setup = await this.setup.ensure();
      if (!setup.ready) throw new Error(setup.error || 'Setup is not complete.');

      // The app and Termux modes run in a container with its own /tmp, so display :1 is always free.
      const display =
        this.platform.containerMode === 'proot' || this.platform.appMode ? DISPLAY_NUM : await this._pickHostDisplay();
      this.display = display;

      const disp = this.runner.spawnService({
        name: 'display',
        source: 'display',
        script: xvfbScript(display)
      });
      this.services.display = disp;
      this._watch('display', disp);
      const dispReady = await this._waitForMarker(disp, /^FBH_READY display /, this.startTimeoutMs);
      if (!dispReady.ok) {
        throw new Error(`The virtual display did not start${dispReady.detail ? ` (${dispReady.detail})` : ''}.`);
      }
      this._log('display', `Virtual display :${display} is ready (${SCREEN_SPEC}).`);

      const app = this.runner.spawnService({
        name: 'app',
        source: 'app',
        script: freebuffScript({
          display,
          dataDir: this._linuxData,
          stateDir: this.platform.appMode ? APP_STATE_DIR : '',
          freebuffBin: this.freebuffBin,
          freebuffDesktop: this.freebuffDesktop
        })
      });
      this.services.app = app;
      this._watch('app', app);
      const alive = await this._waitStartup(app, this.graceMs);
      if (!alive.ok) {
        throw new Error(`Freebuff stopped during startup (${alive.detail}).`);
      }
      this._log('app', 'Freebuff is running.');

      this.phase = 'on';
      this.onSince = Date.now();
      if (this.getStore().settings.vnc !== false) {
        try {
          await this._startVnc();
        } catch (err) {
          this.vncError = errorMessage(err);
          this._log('vnc', `VNC failed to start: ${this.vncError}`);
        }
      }
      this._emit();
      this._log('system', 'Host is on.');
      return this.snapshot();
    } catch (err) {
      this.lastError = errorMessage(err);
      this._log('system', `Could not start the host: ${this.lastError}`);
      await this._stopAllServices();
      this.phase = 'off';
      this.onSince = null;
      this.vncRunning = false;
      this.vncPort = null;
      this._emit();
      return this.snapshot();
    }
  }

  async _off({ quiet = false } = {}) {
    if (this.phase === 'off') return this.snapshot();
    this.phase = 'stopping';
    this._emit();
    if (!quiet) this._log('system', 'Stopping the host…');
    await this._stopAllServices();
    this.phase = 'off';
    this.onSince = null;
    this.vncRunning = false;
    this.vncPort = null;
    this.lastError = null;
    this._log('system', 'Host is off.');
    this._emit();
    return this.snapshot();
  }

  async _setVnc(enabled) {
    const store = this.getStore();
    const want = Boolean(enabled);
    store.setSetting('vnc', want);
    this._log('vnc', `VNC is now set to ${want ? 'on' : 'off'}.`);
    if (this.phase === 'on') {
      if (want && !this.vncRunning) {
        try {
          await this._startVnc();
        } catch (err) {
          this.vncError = errorMessage(err);
          this._log('vnc', `VNC failed to start: ${this.vncError}`);
        }
      } else if (!want && this.vncRunning) {
        await this._stopVnc(true);
      }
    }
    this._emit();
    return this.snapshot();
  }

  _watch(name, handle) {
    handle.done.then((result) => {
      if (this.services[name] !== handle) return;
      if (handle.intentional) return;
      this._unexpectedExit(name, result);
    });
  }

  _unexpectedExit(name, result) {
    const why = result.error
      ? errorMessage(result.error)
      : result.signal
        ? `signal ${result.signal}`
        : `exit code ${result.code}`;
    if (name === 'vnc') {
      const handle = this.services.vnc;
      // A failure during startup is reported by _startVnc itself.
      if (handle && handle.starting) return;
      if (handle && !handle.intentional) {
        this.services.vnc = null;
        this.vncRunning = false;
        this.vncPort = null;
        this.vncError = `x11vnc stopped unexpectedly (${why}).`;
        this._log('vnc', this.vncError);
        this._emit();
      }
      return;
    }
    if (this.phase !== 'on') return;
    this.lastError = `${name === 'app' ? 'Freebuff' : 'The virtual display'} stopped unexpectedly (${why}).`;
    this._log(name === 'app' ? 'app' : 'display', this.lastError);
    this._serialize(() => this._handleCrash());
  }

  async _handleCrash() {
    if (this.phase !== 'on') return;
    this.phase = 'stopping';
    this._emit();
    this._log('system', 'Stopping the host…');
    await this._stopAllServices();
    this.phase = 'off';
    this.onSince = null;
    this.vncRunning = false;
    this.vncPort = null;
    this._log('system', 'Host is off.');
    this._emit();
  }

  async _pickHostDisplay() {
    for (let n = DISPLAY_NUM; n < DISPLAY_NUM + 30; n++) {
      if (!fs.existsSync(`/tmp/.X${n}-lock`) && !fs.existsSync(`/tmp/.X11-unix/X${n}`)) return n;
    }
    return DISPLAY_NUM;
  }

  _waitForMarker(handle, regex, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const onLine = (line) => {
        if (regex.test(line)) finish({ ok: true });
      };
      const finish = (value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        handle.events.off('line', onLine);
        resolve(value);
      };
      for (const line of handle.lastLines) {
        if (regex.test(line)) {
          finish({ ok: true });
          return;
        }
      }
      timer = setTimeout(() => {
        finish({ ok: false, detail: 'timed out' });
      }, timeoutMs);
      timer.unref?.();
      if (handle.exited) {
        finish({ ok: false, detail: this._exitDetail(handle) });
        return;
      }
      handle.events.on('line', onLine);
      handle.done.then((result) => finish({ ok: false, detail: this._exitDetail(result) }));
    });
  }

  _waitStartup(handle, graceMs) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish({ ok: true }), graceMs);
      timer.unref?.();
      handle.done.then((result) => finish({ ok: false, detail: this._exitDetail(result) }));
    });
  }

  _exitDetail(result) {
    if (!result) return 'stopped';
    if (result.error) return errorMessage(result.error);
    if (result.signal) return `signal ${result.signal}`;
    return `exit code ${result.code}`;
  }

  async _startVnc() {
    if (this.services.vnc) return;
    const display = this.display || DISPLAY_NUM;
    const port = await findFreeTcpPort(VNC_BASE_PORT);
    const svc = this.runner.spawnService({
      name: 'vnc',
      source: 'vnc',
      script: x11vncScript(display, port)
    });
    svc.starting = true;
    this.services.vnc = svc;
    this._watch('vnc', svc);
    const deadline = Date.now() + this.vncTimeoutMs;
    let ok = false;
    while (Date.now() < deadline) {
      if (svc.exited) break;
      if (await isPortOpen(port, '127.0.0.1', 400)) {
        ok = true;
        break;
      }
      await sleep(120);
    }
    if (!ok) {
      const detail = svc.exited
        ? `x11vnc exited (${this._exitDetail(svc)})`
        : 'x11vnc did not open its port in time';
      const tail = svc.lastLines && svc.lastLines.length ? `: ${svc.lastLines.slice(-2).join(' | ')}` : '';
      await this._stopService('vnc');
      throw new Error(`${detail}${tail}`);
    }
    svc.starting = false;
    this.vncRunning = true;
    this.vncPort = port;
    this.vncError = null;
    this._log('vnc', `VNC server is listening on 127.0.0.1:${port}.`);
    this._emit();
  }

  async _stopVnc(logIt) {
    const svc = this.services.vnc;
    if (!svc) {
      this.vncRunning = false;
      this.vncPort = null;
      return;
    }
    await this._stopService('vnc');
    this.vncRunning = false;
    this.vncPort = null;
    if (logIt) this._log('vnc', 'VNC server stopped.');
    this._emit();
  }

  async _stopService(name) {
    const handle = this.services[name];
    if (!handle) return;
    handle.intentional = true;
    this.services[name] = null;
    if (!handle.exited) {
      handle.kill('SIGTERM');
      const finished = await Promise.race([
        handle.done.then(() => true),
        sleep(this.stopTimeoutMs).then(() => false)
      ]);
      if (!finished) {
        handle.killHard();
        await Promise.race([handle.done, sleep(1000)]);
      }
    }
  }

  async _stopAllServices() {
    const hadApp = Boolean(this.services.app && !this.services.app.exited);
    const hadVnc = Boolean(this.services.vnc && !this.services.vnc.exited);
    const hadDisplay = Boolean(this.services.display && !this.services.display.exited);

    await this._stopService('app');
    if (hadApp) this._log('app', 'Freebuff stopped.');
    await this._stopService('vnc');
    if (hadVnc) this._log('vnc', 'VNC server stopped.');
    this.vncRunning = false;
    this.vncPort = null;
    await this._stopService('display');
    if (hadDisplay && this.display) this._log('display', `Virtual display :${this.display} stopped.`);
  }
}

# Freebuff Host

A small local web panel that runs the Freebuff desktop GUI for you. It works on Android (Termux + a Debian `proot-distro` container) and on a normal Linux PC (native), and bundles its own VNC viewer so you do not need a separate VNC app.

What it does:

- **Host on/off** – one switch starts the virtual display (Xvfb), Freebuff (`dbus-launch … --no-sandbox --disable-gpu --disable-dev-shm-usage`) and the VNC server (x11vnc). Switching off stops all of them cleanly.
- **VNC on/off** – sits under the host switch. Off keeps the host running without x11vnc; the host remembers the choice.
- **Built-in VNC viewer** – "Open VNC viewer" opens the desktop inside the panel (mouse, touch, keyboard, sticky Ctrl/Alt/Super, fit, reconnect). NoVNC or any other VNC app is not needed.
- **Console** – live logs from the host, setup and commands, plus a command line to run your own commands.
- **Setup card** – checks and installs `proot-distro`, Debian, Xvfb/x11vnc/dbus and the Freebuff `.deb` (matching your CPU: arm64 or amd64). Turning the host on runs any missing step automatically.
- **Data folder** – everything (settings, logs, downloaded `.deb`, Freebuff `HOME`, XDG folders) lives in a folder you choose. Nothing is stored in app data.
- **Light idle footprint** – the server only listens on `127.0.0.1`; no polling when idle. "Quit app" or Ctrl+C stops the host and exits.

## Requirements

- **Android:** Termux with Node.js 18 or newer (`pkg install nodejs-lts`). Root is optional; setup uses `pkg` as your normal Termux user, and `su` only when you type it yourself.
- **Linux PC:** Node.js 18 or newer. System package installs use root or `sudo -n` when needed.

No npm packages are needed. The app only uses Node built-ins and files from this folder.

## Start

```sh
node server.js
# or: npm start
# or: ./server.js
```

Then open the printed address (default `http://127.0.0.1:8787/`). To reach it from a phone browser, keep the default bind address `127.0.0.1` and use your usual port forward, or pass `--host 0.0.0.0` and remember that anyone on that network could reach the panel (commands run with your user).

Options:

| Option | Env | Meaning |
| --- | --- | --- |
| `--port <n>` | `PORT` | Panel port (default `8787`; if busy, the next free port is used unless `--port` is given) |
| `--host <addr>` | `FBH_HOST` | Bind address (default `127.0.0.1`) |
| `--data-dir <path>` | `FBH_DATA_DIR` | Data folder for this run (not saved) |
| `--help` | | Usage text |

Other env vars: `FBH_FORCE_ANDROID=1|0` forces the mode, `FBH_FREEBUFF_BIN` / `FBH_FREEBUFF_DESKTOP` override where Freebuff is installed, and `FBH_EXTRA_ORIGINS` adds allowed browser origins (comma separated, for example `https://my-panel.example`). Set `FBH_EXTRA_ORIGINS` when you open the panel through a tunnel or reverse proxy that rewrites the `Host` header — the VNC viewer's WebSocket needs it. Requests from other websites are rejected.

## Console commands

The command box runs commands and shows their output and exit code in the console.

- Plain commands, or `linux <command>`, run in **Linux**: inside the Debian container on Android (through `proot-distro login debian --bind <data>:/var/lib/freebuff-host-data`), or directly on a Linux host. In both cases the command starts in the shared data folder.
- `android <command>` runs on the **Android host** in a normal Termux user shell — the same as typing in Termux. It does not switch to root by itself:
  - `android whoami` → your Termux user (for example `u0_a414`)
  - `android su -c whoami` → `root` (when root is available)
- Long-running commands can run at the same time; use the clear button to tidy the console. Logs are also written to `<data>/logs/host.log`.

## Setup details

Setup checks four steps on Android (two on Linux):

1. `proot-distro` in Termux: `pkg update -y && pkg install -y proot-distro`
2. Debian container: `proot-distro install debian`
3. Desktop tools in Debian: `wget ca-certificates xvfb x11vnc dbus-x11 libgbm1 libnss3 libasound2t64` (falls back to `libasound2`)
4. Freebuff desktop `.deb` from the Freebuff GitHub release, downloaded into `<data>/downloads/` and installed with `apt-get install -y <file>`

On Android, steps 1–2 run as the Termux user; steps 3–4 run inside the container, where you are root. On a Linux PC, steps 3–4 are prefixed with `sudo -n env DEBIAN_FRONTEND=noninteractive`. Setup is only checked when you press **Check** or when the host turns on — the server does no probing at startup.

## Data folder

Default: `~/FreebuffHost` (the folder is picked in the panel; the app folder keeps only a `.data-dir.json` pointer, unless `FBH_DATA_DIR` or `--data-dir` is used).

```
<data>/
  settings.json     VNC preference
  logs/host.log     console log (rotates at 2 MB)
  downloads/        Freebuff .deb
  home/             Freebuff HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME
  run/              XDG_RUNTIME_DIR
```

On Android the same folder is bind-mounted into the Debian container at `/var/lib/freebuff-host-data`, so Freebuff and console commands inside the container see the same files. Phone shared storage (`/sdcard`, `/storage/...`) is allowed but the panel warns that it is slow and has permission limits. Change the folder while the host is off.

## VNC viewer

VNC runs bundled inside the panel: the server opens x11vnc on `127.0.0.1:<port starting at 5900>` and proxies it to the browser through `/websockify`. The viewer (`/vnc`) supports touch and mouse, scroll, Ctrl/Alt/Super sticky keys, Right-click, Fit and Reconnect. Because x11vnc and the proxy are both local, nothing is exposed to the network beyond the panel itself. When VNC is off, `/websockify` returns 503 and the viewer cannot connect.

## Stopping

- **Quit app** in the panel calls `/api/shutdown`: the host stops, all child processes are stopped, and the server exits.
- Ctrl+C / `SIGTERM` / `SIGHUP` in the terminal do the same.
- Closing the browser tab does not stop the server; the panel reconnects when you open it again.

## Project layout

```
server.js            entry point (args, port fallback, signals)
src/app.js           HTTP server, state snapshot, SSE, API, static files
src/host.js          host lifecycle: Xvfb, Freebuff, x11vnc
src/setup.js         setup checks and install scripts
src/runner.js        command parsing, proot/bash spawning, process groups
src/vncproxy.js      WebSocket to TCP proxy for x11vnc
src/fsbrowse.js      folder listing and creation for the data picker
src/platform.js      Android/Termux vs Linux detection
src/store.js         data folder, settings, pointer file
src/logbus.js        console ring buffer, SSE source, log file
public/              panel UI (index.html, app.js, styles.css) and VNC viewer (vnc.*)
test/                unit, host, android and server tests with fake binaries
```

## Tests

```sh
npm test
```

The suite runs fully offline with fake `Xvfb`, `x11vnc` (a tiny RFB server), `dbus-launch`, `freebuff`, `proot-distro`, `pkg`, `apt-get`, `wget`, `sudo` and `su` binaries placed first on `PATH`. It covers command routing, setup scripts, host on/off, crashes, kill escalation, the real WebSocket RFB handshake through the proxy, console streaming, the data picker, Android/proot flows and the real server process (signals, shutdown, port fallback).

Limits: the test doubles emulate Android and the proot container, so real Termux, a real Debian rootfs and real Xvfb/x11vnc/Freebuff were not executed in the build environment. Those need a check on a real device.

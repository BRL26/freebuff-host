# Freebuff Host

An installable Android app (APK) that runs the Freebuff desktop GUI tutorial on your phone **without Termux, without proot-distro and without any other installed app**. Everything it needs is bundled inside the APK:

- a Debian **trixie** arm64 container (unpacked on first start into the app's own storage),
- **proot** (Termux build) to run the container,
- **Node.js 20** to run the local control panel and server,
- **Freebuff Desktop 0.0.212** is downloaded and installed into the container by the setup step (internet needed once),
- the control panel UI with a **built-in VNC viewer**, live console and command runner.

The app is reached through the **Freebuff Host** launcher icon. It opens the local panel (`http://127.0.0.1:<port>/`) in a bundled WebView; the panel server runs inside the container.

## Install

1. Download `freebuff-host-2.0.5.apk` from the [latest release](https://github.com/BRL26/freebuff-host/releases/latest).
2. Open the file on an **arm64** phone (Android 8.0 / API 26 or newer). Allow "install unknown apps" for your file manager or browser if Android asks.
3. Start **Freebuff Host**.
4. Grant **All files access** (Android 11+) or storage permission (Android 8–10). The app keeps its data in `/storage/emulated/0/FreebuffHost` or any folder you pick, not in app data.

About 2 GB of free phone storage is needed: the unpacked Debian container, Node and the Freebuff install (downloaded `.deb` is cached in the data folder).

## First start

1. The app unpacks the bundled Debian container and Node runtime from the APK (only the first time, and again after an app update that ships a newer container). A progress screen shows the status.
2. The panel opens. Press **Check setup** (or run setup) to install the desktop tools (`Xvfb`, `x11vnc`, `dbus-x11`, `wget`, `ca-certificates`, Electron libraries) and Freebuff Desktop inside the container.
3. Switch the **Host** on. Under it, **VNC** can be switched on or off separately.
4. Open the **VNC** tab (or the viewer area) to see and control the Freebuff window. Touch and mouse, scrolling, Ctrl/Alt/Super, right-click, fit, reconnect and a **Clipboard** panel are built into the viewer. Text copied in Freebuff (for example a sign-in link) appears in the Clipboard panel; press **Copy to phone** to put it on the phone clipboard. Text typed or pasted into the panel can be sent to the desktop clipboard (**Send to desktop**), then pasted in Freebuff with Ctrl+V.

The panel's **Quit app** button stops Freebuff, the container and the local server cleanly. The Android notification also has a **Quit** action. Closing Freebuff Host from the recent apps list stops the host.

## Modes

- **Host on/off** – starts/stops the virtual display (`Xvfb :1 1280x800x24`), Freebuff (`dbus-launch /opt/Freebuff/freebuff --no-sandbox --disable-gpu --disable-dev-shm-usage`) and the VNC server.
- **VNC on/off** – only available while the host is on. When on, `x11vnc` listens on localhost and the server proxies VNC to the built-in viewer through `/websockify`. Nothing is exposed to the network beyond `127.0.0.1`.
- **Console** – shows live logs from the system, display, app, VNC, setup and console, and runs commands:
  - plain commands or `linux <command>` run **inside the Debian container** (fake root, `cwd` = data folder),
  - `android <command>` runs on the **Android side** as the normal app user through the app's local bridge. Nothing is rooted automatically. If your phone has root and you want it, type it yourself, for example `android su -c whoami`.

## Data folder

Everything user-visible lives in a folder you choose (default `/storage/emulated/0/FreebuffHost`). Change it in the panel while the host is off.

```
FreebuffHost/
  logs/          host.log (console log)
  downloads/     Freebuff-0.0.212-linux-arm64.deb (cached installer)
  home/          Freebuff HOME: shell/user files, .local/share, ...
  run/           runtime marker folders
  settings.json  panel settings
```

Why some state is in app storage: Freebuff is an Electron app and takes a single-instance lock using symlinks and file locks. Android shared storage (`/sdcard`, `/storage/emulated/0`) is emulated and cannot store symlinks or Unix sockets, so Electron's profile (`XDG_CONFIG_HOME`), its runtime folder (`/tmp/xdg` inside the container) and Freebuff's profile (`FREEBUFF_DESKTOP_STATE_PATH`) are kept in the app's private state folder. That folder is not wiped on app updates, so sign-in and settings survive updates. App-private storage also holds the bundled container, Node, proot and the app server (re-created from the APK when needed).

## Updates

The app checks GitHub once per session (`/api/update`) and shows an **Update vX.Y.Z** chip in the header when a newer release exists. Tapping it opens the release page in your browser.

To update, install the newer APK over the old one. Android only accepts the update when both APKs are signed with the same key:

- The release APK is signed with the `freebuffhost` key. Keep the keystore file safe (`android/keystore/freebuff-host.jks`, password `freebuffhost`, alias `freebuffhost`). The release workflow/future builds need it. It is gitignored and must not be published; if you lose it, existing installs cannot be updated and must be uninstalled first.
- After an app update, the bundled container is re-unpacked only when its version marker changed (`ROOTFS_VERSION` in `Container.java`). The data folder is never touched.
- If the container was re-unpacked, run setup again from the panel (tools and Freebuff live inside the container).

## Build from source

Requirements: Linux x86_64/arm64 with `bash`, `curl`, `xz`, `gzip`, `zip`, `tar`, `sha256sum`; JDK 17; Android SDK with `platforms/android-34` and `build-tools/34.0.0`.

```bash
# 1. Fetch and verify the bundled files (Debian rootfs, Node, proot tools) and copy the server.
#    Pinned URLs + SHA-256 in the script; cached in .cache/android-assets.
bash scripts/fetch-android-assets.sh

# 2. Compile, link, align, sign.
JAVA_HOME=/path/to/jdk ANDROID_HOME=/path/to/android-sdk bash scripts/build-apk.sh
# -> dist/freebuff-host-2.0.0.apk (versionName from package.json, versionCode = 2*10000+...)
```

`npm run apk` runs `scripts/build-apk.sh`. The signing keystore is created on the first build (`FBH_KEYSTORE`, `FBH_KEY_ALIAS`, `FBH_KEY_PASS` override defaults). Build outputs, downloaded assets and the keystore are gitignored.

## Development and tests

The Node server and panel also run on a normal Linux host:

```bash
node server.js                  # desktop/Linux host mode (uses host tools, no container)
node server.js --port 8787 --data-dir /tmp/fbh-data
npm test                        # 41 tests: server, panel, host lifecycle, proot mode, app mode
```

App-mode environment (set by the Android container launcher): `FBH_APP=1`, `FBH_BRIDGE_URL`, `FBH_BRIDGE_TOKEN`, `FBH_SU_AVAILABLE`, `FBH_APP_VERSION`.

## Project layout

```
android/app/src/main/
  AndroidManifest.xml          package com.brl26.freebuffhost, targetSdk 28, minSdk 26
  java/com/brl26/freebuffhost/
    MainActivity.java          WebView + status/permission/error screens
    HostService.java           foreground service: prepare, start proot, stop cleanly
    Container.java             unpack/verify assets, runtime config (DNS, /proc, apt), proot args
    TarGzExtractor.java        pure-Java tar.gz extractor (symlinks, modes, PAX/GNU long names)
    AndroidBridge.java         localhost token HTTP bridge for `android <command>`
    AppState.java              shared state + log tail for the UI
  res/                         theme, colors, vector icons
scripts/
  fetch-android-assets.sh      verified downloads + asset layout
  build-apk.sh                 aapt2 + javac + d8 + zipalign + apksigner
server.js                      entry point (CLI)
src/
  app.js                       HTTP server, APIs, SSE, static files
  host.js                      Xvfb, Freebuff and x11vnc lifecycle
  runner.js                    Linux/Android command runner, bridge client
  setup.js                     setup check + install steps
  store.js, fsbrowse.js        data folder, pointer, settings, folder picker
  vncproxy.js, vncviewer.js    WebSocket-to-VNC proxy and viewer helpers
  update.js                    GitHub release update check
  platform.js, constants.js, logbus.js, util.js
public/                        panel UI, VNC viewer (vanilla HTML/CSS/JS, no dependencies)
test/                          node:test suites and fake binaries
```

## Limits and notes

- **arm64 phones only** (the bundled Debian, Node, proot and Freebuff are arm64). x86_64 emulators cannot run the bundled container.
- `proot` is user-space emulation, not real root or a VM. `su` is never called automatically; `android su ...` only works if your phone is rooted and grants it.
- Freebuff runs with `--no-sandbox --disable-gpu --disable-dev-shm-usage` in a 1280x800 virtual display, matching the tutorial. Audio is not set up.
- Setup and updates of Freebuff inside the container need internet access. The panel and VNC only listen on `127.0.0.1`.
- The container rootfs comes from the Termux `proot-distro` Debian trixie arm64 build; proot/loader/libraries come from Termux packages; Node.js is the official linux-arm64 build. All are fetched and hash-checked by `scripts/fetch-android-assets.sh`.
- Version 1.x of this project targeted Termux + proot-distro and was a Node/panel package only. Version 2.0.x is the self-contained Android app. Version 2.0.1 fixes setup stopping at the D-Bus package (the messagebus system user is now created before apt installs packages). Version 2.0.2 moves proot's link2symlink store inside the rootfs and binds it onto itself, so dpkg can upgrade `perl-base` and install Freebuff's packages. Version 2.0.3 starts `x11vnc` with `-noshm -nopw` so it does not crash on X11 shared memory inside proot (BadAccess on XShmAttach), and the VNC viewer now shows a clear error if the stream does not answer. Version 2.0.4 fixes the viewer handshake: after the RFB 3.8 SecurityResult it sends ClientInit (shared=1), which x11vnc waits for before sending the screen size (ServerInit). Version 2.0.5 adds clipboard sharing in the VNC viewer: it reads ServerCutText from the desktop (ServerCutText) and sends ClientCutText to the desktop, with a Clipboard panel to copy to the phone clipboard or send text from the phone.

// Freebuff Host web server: state API, console stream (SSE), command runner,
// data folder picker and the built-in VNC proxy.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_NAME,
  APP_VERSION,
  FREEBUFF_VERSION
} from './constants.js';
import { LogBus } from './logbus.js';
import { detectPlatform } from './platform.js';
import { Runner, parseCommand } from './runner.js';
import { Setup } from './setup.js';
import { HostController } from './host.js';
import {
  DataStore,
  defaultDataDir,
  fallbackDataDir,
  readPointer,
  testWritableDir,
  writePointer
} from './store.js';
import { listDirs, makeDir, sharedStorageWarning } from './fsbrowse.js';
import { attachVncProxy } from './vncproxy.js';
import { checkForUpdate } from './update.js';
import { errorMessage, resolveUserPath, shortenHome } from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const MAX_BODY_BYTES = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createApp(options = {}) {
  const appDir = options.appDir || path.resolve(__dirname, '..');
  const env = options.env || process.env;
  const platform = options.platform || detectPlatform({ env });
  const config = options.config || {};
  const persistPointerAllowed =
    options.persistPointer !== false && !env.FBH_DATA_DIR && !options.dataDir;

  // ---- Data folder ----
  let dataDirError = null;
  let requestedDir;
  if (options.dataDir) requestedDir = path.resolve(options.dataDir);
  else if (env.FBH_DATA_DIR) requestedDir = resolveUserPath(env.FBH_DATA_DIR, platform.home);
  else requestedDir = readPointer(appDir) || defaultDataDir(platform);

  const updateChecker = typeof options.updateChecker === 'function' ? options.updateChecker : checkForUpdate;
  let updateCache = null;

  let store;
  try {
    store = new DataStore(requestedDir);
  } catch (err) {
    dataDirError = `Could not use data folder ${requestedDir}: ${errorMessage(err)}. Using the default folder instead.`;
    const fallback = fallbackDataDir(platform);
    try {
      store = new DataStore(fallback);
    } catch {
      dataDirError = `Could not use a data folder (${errorMessage(err)}). Using a temporary folder instead.`;
      store = new DataStore(path.join(os.tmpdir(), 'FreebuffHost'));
    }
  }
  let pointerSaved = true;
  if (persistPointerAllowed) {
    pointerSaved = writePointer(appDir, store.dir);
  }

  // ---- Core services ----
  const logbus = new LogBus({ file: store.logFile });
  if (dataDirError) logbus.log('system', dataDirError);

  const runner = new Runner({ platform, logbus, getDataDir: () => store.dir, env });

  const sseClients = new Set();
  function sseSend(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Client went away.
    }
  }

  function snapshot() {
    return {
      app: { name: APP_NAME, version: APP_VERSION, freebuffVersion: FREEBUFF_VERSION },
      platform: {
        isAndroid: platform.isAndroid,
        appMode: Boolean(platform.appMode),
        containerMode: platform.containerMode,
        label: platform.appMode ? 'Android app' : platform.isAndroid ? 'Android' : 'Linux',
        envLabel: platform.appMode
          ? 'Android app · built-in Debian container'
          : platform.isAndroid
            ? 'Termux + Debian container'
            : 'Linux host',
        arch: platform.arch,
        isRoot: platform.isRoot,
        rootAvailable: platform.isAndroid ? Boolean(platform.androidSu) : platform.isRoot,
        sudoAvailable: Boolean(platform.sudo),
        home: platform.home
      },
      host: host.snapshot(),
      setup: setup.snapshot(),
      dataDir: store.dir,
      dataDirDisplay: shortenHome(store.dir, platform.home),
      dataDirWarning: sharedStorageWarning(store.dir, { appMode: platform.appMode }),
      pointerSaved
    };
  }

  function emitState() {
    const snap = snapshot();
    for (const res of sseClients) sseSend(res, 'state', snap);
  }

  const setup = new Setup({
    platform,
    runner,
    env,
    logbus,
    config,
    onChange: () => emitState()
  });

  const host = new HostController({
    platform,
    runner,
    setup,
    getStore: () => store,
    logbus,
    env,
    config
  });
  host.on('state', () => emitState());

  logbus.on('entry', (entry) => {
    for (const res of sseClients) sseSend(res, 'log', entry);
  });

  // ---- Origin check (blocks random websites from driving the local shell) ----
  function isAllowedOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const requestHost = String(req.headers.host || '');
    if (requestHost && parsed.host === requestHost) return true;
    // Reverse proxies and preview tunnels can rewrite Host; trust their original host.
    const forwardedHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim();
    if (forwardedHost && parsed.host === forwardedHost) return true;
    // A same-origin browser request always has Sec-Fetch-Site: same-origin (pages cannot set it).
    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'same-origin') return true;
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const extra = String(env.FBH_EXTRA_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (extra.includes(parsed.origin)) return true;
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') {
        return true;
      }
    }
    return false;
  }

  // ---- Static files ----
  async function serveStatic(res, relPath, method) {
    let filePath;
    try {
      filePath = path.normalize(path.join(PUBLIC_DIR, relPath));
    } catch {
      return sendText(res, 400, 'Bad path');
    }
    if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
      return sendText(res, 403, 'Forbidden');
    }
    let data;
    try {
      data = await fs.promises.readFile(filePath);
    } catch {
      return sendText(res, 404, 'Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    if (method === 'HEAD') res.end();
    else res.end(data);
  }

  function openSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 1500\n\n');
    sseSend(res, 'hello', { state: snapshot(), entries: logbus.recent(400) });
    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        // ignore
      }
    }, 20000);
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  }

  // ---- API ----
  async function handleApi(req, res, url) {
    const method = req.method || 'GET';
    const route = `${method} ${url.pathname}`;

    if (!isAllowedOrigin(req)) {
      return sendJson(res, 403, { ok: false, error: 'Origin not allowed.' });
    }

    if (route === 'GET /api/state') {
      return sendJson(res, 200, snapshot());
    }
    if (route === 'GET /api/events') {
      return openSse(req, res);
    }
    if (route === 'GET /api/update') {
      if (updateCache && Date.now() - updateCache.at < 5 * 60 * 1000) {
        return sendJson(res, 200, updateCache.value);
      }
      const value = await updateChecker({ current: APP_VERSION });
      updateCache = { at: Date.now(), value };
      return sendJson(res, 200, value);
    }

    if (method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: errorMessage(err) });
      }

      if (url.pathname === '/api/host/on') {
        if (host.phase === 'on') return sendJson(res, 200, { ok: true, state: snapshot() });
        if (host.phase !== 'off') {
          return sendJson(res, 409, { ok: false, error: 'The host is busy. Try again in a moment.', state: snapshot() });
        }
        host.start().catch(() => {});
        return sendJson(res, 202, { ok: true, state: snapshot() });
      }

      if (url.pathname === '/api/host/off') {
        if (host.phase === 'off') return sendJson(res, 200, { ok: true, state: snapshot() });
        if (host.phase !== 'on') {
          return sendJson(res, 409, { ok: false, error: 'The host is busy. Try again in a moment.', state: snapshot() });
        }
        host.stop().catch(() => {});
        return sendJson(res, 202, { ok: true, state: snapshot() });
      }

      if (url.pathname === '/api/vnc') {
        if (host.phase === 'starting' || host.phase === 'stopping') {
          return sendJson(res, 409, { ok: false, error: 'The host is busy. Try again in a moment.', state: snapshot() });
        }
        await host.setVnc(Boolean(body.enabled));
        return sendJson(res, 200, { ok: true, state: snapshot() });
      }

      if (url.pathname === '/api/setup/check') {
        if (setup.running) {
          return sendJson(res, 409, { ok: false, error: 'Setup is already running.', state: snapshot() });
        }
        try {
          await setup.check();
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: errorMessage(err), state: snapshot() });
        }
        return sendJson(res, 200, { ok: true, state: snapshot() });
      }

      if (url.pathname === '/api/setup/run') {
        if (setup.running) {
          return sendJson(res, 409, { ok: false, error: 'Setup is already running.', state: snapshot() });
        }
        if (host.phase !== 'off') {
          return sendJson(res, 409, { ok: false, error: 'Turn the host off before running setup.', state: snapshot() });
        }
        setup.ensure().catch(() => {});
        return sendJson(res, 202, { ok: true, state: snapshot() });
      }

      if (url.pathname === '/api/command') {
        const parsed = parseCommand(body.command);
        if (parsed.error) return sendJson(res, 400, { ok: false, error: parsed.error });
        if (parsed.target === 'android' && !platform.isAndroid) {
          return sendJson(res, 400, {
            ok: false,
            error: 'The android target is only available when Freebuff Host runs on Android.'
          });
        }
        const started = runner.runUserCommand(parsed);
        return sendJson(res, 202, { ok: true, ...started });
      }

      if (url.pathname === '/api/fs/mkdir') {
        const result = makeDir(body.path || store.dir, body.name, { home: platform.home });
        if (result.error) return sendJson(res, 400, { ok: false, error: result.error });
        const listing = listDirs(body.path || store.dir, { home: platform.home, appMode: platform.appMode });
        return sendJson(res, 200, { ok: true, created: result.path, listing });
      }

      if (url.pathname === '/api/data-dir') {
        if (host.phase !== 'off') {
          return sendJson(res, 409, { ok: false, error: 'Turn the host off before you change the data folder.', state: snapshot() });
        }
        if (setup.running) {
          return sendJson(res, 409, { ok: false, error: 'Wait for setup to finish before you change the data folder.', state: snapshot() });
        }
        const raw = typeof body.path === 'string' ? body.path.trim() : '';
        if (!raw) return sendJson(res, 400, { ok: false, error: 'Enter a folder path.' });
        let target = resolveUserPath(raw, platform.home);
        try {
          testWritableDir(target);
          target = fs.realpathSync(target);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: `That folder cannot be used: ${errorMessage(err)}` });
        }
        if (target === store.dir) {
          return sendJson(res, 200, { ok: true, state: snapshot() });
        }
        let next;
        try {
          next = new DataStore(target);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: `That folder cannot be used: ${errorMessage(err)}` });
        }
        store = next;
        logbus.setFile(store.logFile);
        if (persistPointerAllowed) pointerSaved = writePointer(appDir, store.dir);
        logbus.log('system', `Data folder changed to ${store.dir}`);
        emitState();
        return sendJson(res, 200, { ok: true, state: snapshot() });
      }

      if (url.pathname === '/api/shutdown') {
        if (typeof options.onShutdown !== 'function') {
          return sendJson(res, 501, { ok: false, error: 'Shutdown is not available in this mode.' });
        }
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          Promise.resolve(options.onShutdown()).catch(() => {});
        }, 30);
        return undefined;
      }
    }

    if (route === 'GET /api/fs/list') {
      const target = url.searchParams.get('path') || store.dir;
      const listing = listDirs(target, { home: platform.home, appMode: platform.appMode });
      if (listing.error) return sendJson(res, 400, { ok: false, error: listing.error });
      return sendJson(res, 200, { ok: true, ...listing, dataDir: store.dir, home: platform.home });
    }

    return sendJson(res, 404, { ok: false, error: 'Not found.' });
  }

  // ---- HTTP handler ----
  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return sendText(res, 405, 'Method not allowed');
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return serveStatic(res, 'index.html', method);
      }
      if (url.pathname === '/vnc' || url.pathname === '/vnc/' || url.pathname === '/vnc.html') {
        return serveStatic(res, 'vnc.html', method);
      }
      return serveStatic(res, url.pathname.replace(/^\/+/, ''), method);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: errorMessage(err) });
      else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
  });

  attachVncProxy(server, {
    getPort: () => (host.vncRunning ? host.vncPort : null),
    isRunning: () => host.vncRunning,
    checkOrigin: isAllowedOrigin,
    log: (message) => logbus.log('vnc', message)
  });

  // ---- Startup log ----
  logbus.log('system', `${APP_NAME} v${APP_VERSION} started.`);
  logbus.log(
    'system',
    platform.appMode
      ? 'Platform: Android app. Linux commands run in the built-in Debian container. Use "android <command>" for the Android side.'
      : platform.isAndroid
        ? 'Platform: Android (Termux). Linux commands run in Debian via proot-distro. Use "android <command>" for the Android host.'
        : 'Platform: Linux host. Commands run on this machine. The "android" target is not available here.'
  );
  logbus.log('system', `Data folder: ${store.dir}`);

  let closing = false;
  let closingPromise = null;

  async function close() {
    if (closingPromise) return closingPromise;
    closing = true;
    closingPromise = (async () => {
      logbus.log('system', 'Shutting down…');
      try {
        await host.shutdown();
      } catch {
        // ignore
      }
      runner.stopAll();
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        const timer = setTimeout(resolve, 800);
        timer.unref?.();
        return undefined;
      });
      logbus.close();
    })();
    return closingPromise;
  }

  return {
    appDir,
    env,
    platform,
    server,
    logbus,
    runner,
    setup,
    host,
    get store() {
      return store;
    },
    snapshot,
    close,
    get closing() {
      return closing;
    }
  };
}

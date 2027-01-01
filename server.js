#!/usr/bin/env node
// Freebuff Host entry point.

import { createApp } from './src/app.js';
import { APP_NAME, APP_VERSION, DEFAULT_HOST, DEFAULT_PORT } from './src/constants.js';

function parseArgs(argv) {
  const out = { port: null, host: null, dataDir: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if ((arg === '--port' || arg === '-p') && argv[i + 1]) out.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) out.port = Number(arg.slice(7));
    else if (arg === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (arg.startsWith('--host=')) out.host = arg.slice(7);
    else if (arg === '--data-dir' && argv[i + 1]) out.dataDir = argv[++i];
    else if (arg.startsWith('--data-dir=')) out.dataDir = arg.slice(11);
  }
  return out;
}

function listen(server, port, host, attemptsLeft) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
        listen(server, port + 1, host, attemptsLeft - 1).then(resolve, reject);
      } else {
        reject(err);
      }
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`Freebuff Host v${APP_VERSION}

Usage: node server.js [options]

Options:
  -p, --port <port>       Web panel port (default ${DEFAULT_PORT}, env PORT)
      --host <address>    Bind address (default ${DEFAULT_HOST}, env FBH_HOST)
      --data-dir <path>   Data folder to use for this run
  -h, --help              Show this help

Environment:
  FBH_DATA_DIR            Data folder (overrides the saved choice)
  FBH_FORCE_ANDROID=1|0   Force Android (proot) or Linux host mode
`);
    return;
  }

  const host = args.host || process.env.FBH_HOST || DEFAULT_HOST;
  const startPort = args.port || Number(process.env.PORT) || DEFAULT_PORT;

  let app;
  let shuttingDown = false;
  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await app.close();
    } catch {
      // ignore
    }
    process.exit(code);
  };

  app = createApp({
    dataDir: args.dataDir || undefined,
    onShutdown: () => shutdown(0)
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      shutdown(0);
    });
  }

  try {
    const address = await listen(app.server, startPort, host, args.port ? 0 : 20);
    const actualPort = typeof address === 'object' && address ? address.port : startPort;
    const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    const url = `http://${shownHost.includes(':') ? `[${shownHost}]` : shownHost}:${actualPort}/`;
    process.stdout.write(`\n  ${APP_NAME} v${APP_VERSION}\n  Panel: ${url}\n  Data:  ${app.store.dir}\n\n  Press Ctrl+C to stop.\n\n`);
  } catch (err) {
    process.stderr.write(`Could not start ${APP_NAME}: ${err.message}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});

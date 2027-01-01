// Built-in WebSocket -> TCP proxy for the bundled VNC viewer.
// The browser talks RFB over WebSocket to /websockify; this forwards the byte
// stream to x11vnc on 127.0.0.1:<port>. No websockify or noVNC package needed.

import crypto from 'node:crypto';
import net from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 64 * 1024 * 1024;

export function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Incremental parser for masked client frames.
export class WsFrameParser {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    if (chunk && chunk.length) {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    }
    const frames = [];
    for (;;) {
      const buf = this.buf;
      if (buf.length < 2) break;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) throw new Error('WebSocket frame is too large.');
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME) throw new Error('WebSocket frame is too large.');
      let mask = null;
      if (masked) {
        if (buf.length < offset + 4) break;
        mask = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) break;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = buf.subarray(offset + len);
      frames.push({ fin, opcode, payload });
    }
    return frames;
  }
}

function rejectUpgrade(socket, statusCode, statusText) {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

export function attachVncProxy(server, { getPort, isRunning, checkOrigin, log = () => {} }) {
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== '/websockify') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (checkOrigin && !checkOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (upgrade !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    const port = getPort ? getPort() : null;
    const running = isRunning ? isRunning() : Boolean(port);
    if (!running || !port) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
    );

    const tcp = net.connect({ host: '127.0.0.1', port });
    tcp.setNoDelay(true);
    const parser = new WsFrameParser();
    let closed = false;
    let connected = false;
    let pingTimer = null;

    const send = (opcode, payload) => {
      if (socket.destroyed || !socket.writable) return;
      try {
        socket.write(encodeWsFrame(opcode, payload));
      } catch {
        // ignore
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (pingTimer) clearInterval(pingTimer);
      parser.buf = Buffer.alloc(0);
      if (connected) log('VNC viewer disconnected.');
      connected = false;
      try {
        tcp.destroy();
      } catch {
        // ignore
      }
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    };

    const closeWs = (code = 1000) => {
      if (closed) return;
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      send(0x8, payload);
      cleanup();
    };

    tcp.once('connect', () => {
      connected = true;
      log('VNC viewer connected.');
      pingTimer = setInterval(() => send(0x9, Buffer.alloc(0)), 30000);
      pingTimer.unref?.();
    });
    tcp.on('data', (chunk) => {
      if (closed) return;
      const ok = socket.write(encodeWsFrame(0x2, chunk));
      if (!ok) tcp.pause();
    });
    tcp.on('drain', () => {
      if (!closed) socket.resume();
    });
    tcp.once('end', () => {
      if (!closed) closeWs(1000);
    });
    tcp.once('close', () => {
      if (!closed) closeWs(1000);
    });
    tcp.once('error', () => {
      if (!closed) closeWs(1011);
    });

    socket.on('drain', () => {
      if (!closed) tcp.resume();
    });
    socket.on('data', (chunk) => {
      if (closed) return;
      let frames;
      try {
        frames = parser.push(chunk);
      } catch {
        closeWs(1002);
        return;
      }
      for (const frame of frames) {
        if (closed) break;
        const { opcode, payload } = frame;
        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0);
          send(0x8, code);
          cleanup();
          return;
        }
        if (opcode === 0x9) {
          send(0xa, payload);
        } else if (opcode === 0xa) {
          // pong: nothing to do
        } else if (opcode === 0x2 || opcode === 0x0 || opcode === 0x1) {
          if (payload.length) {
            const ok = tcp.write(payload);
            if (!ok) socket.pause();
          }
        }
      }
    });
    socket.once('end', cleanup);
    socket.once('close', cleanup);
    socket.once('error', cleanup);

    if (head && head.length) socket.emit('data', head);
  });
}

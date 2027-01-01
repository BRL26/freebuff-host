// Bundled VNC viewer: RFB 3.8 over WebSocket -> /websockify -> x11vnc.
// Supports Raw and CopyRect encodings, DesktopSize pseudo-encoding, keyboard,
// mouse, wheel and basic touch input.

const $ = (id) => document.getElementById(id);

const canvas = $('vScreen');
const ctx = canvas.getContext('2d', { alpha: false });
const stage = $('vStage');
const overlay = $('vOverlay');
const overlayTitle = $('vOverlayTitle');
const overlayText = $('vOverlayText');
const retryBtn = $('vRetryBtn');
const statusBox = $('vStatus');
const statusText = $('vStatusText');

const IS_EMBED = new URLSearchParams(location.search).get('embed') === '1';
if (IS_EMBED) {
  document.body.classList.add('embed');
  const back = $('vBackLink');
  if (back) back.hidden = true;
}

const ENC_RAW = 0;
const ENC_COPY_RECT = 1;
const ENC_DESKTOP_SIZE = -223;

// ---------- status helpers ----------
function setStatus(state, text) {
  statusBox.dataset.state = state;
  statusText.textContent = text;
}

function showOverlay(title, text, canRetry) {
  overlayTitle.textContent = title;
  overlayText.textContent = text;
  retryBtn.hidden = !canRetry;
  overlay.hidden = false;
}

function hideOverlay() {
  overlay.hidden = true;
}

// ---------- RFB client ----------
class VncClient {
  constructor() {
    this.ws = null;
    this.buf = new Uint8Array(0);
    this.state = 'idle';
    this.pf = null;
    this.width = 0;
    this.height = 0;
    this.closedReason = '';
    this.frameImage = null;
    this.connectTimer = null;
    this.clipboard = '';
    this.onClipboard = null;
  }

  clearConnectTimer() {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  connect() {
    this.disconnect();
    this.closedReason = '';
    this.state = 'version';
    this.buf = new Uint8Array(0);
    setStatus('connecting', 'Connecting…');
    showOverlay('Connecting…', 'Opening the VNC stream.', false);

    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let ws;
    try {
      ws = new WebSocket(`${proto}${location.host}/websockify`);
    } catch (err) {
      this.fail('Could not open the VNC connection.');
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    // Never hang on "Connecting…" if the server or x11vnc stops answering.
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && this.state !== 'ready') {
        this.fail('The VNC server did not answer. Check that the host is on, then reconnect.');
      }
    }, 12000);

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data === 'string') return;
      this.append(new Uint8Array(event.data));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearConnectTimer();
      if (this.state === 'stopped') return;
      this.state = 'idle';
      setStatus('disconnected', 'Disconnected');
      showOverlay(
        'Disconnected',
        this.closedReason || 'The VNC connection closed. Check that VNC is on, then reconnect.',
        true
      );
    };
    ws.onerror = () => {
      // onclose follows and shows the message.
    };
  }

  disconnect() {
    this.clearConnectTimer();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.state = 'idle';
  }

  fail(message) {
    this.clearConnectTimer();
    this.closedReason = message;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.state = 'stopped';
    setStatus('disconnected', 'Disconnected');
    showOverlay('VNC unavailable', message, true);
  }

  append(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    this.pump();
  }

  send(bytes) {
    if (this.ws && this.ws.readyState === 1) {
      try {
        this.ws.send(bytes);
      } catch {
        // ignore
      }
    }
  }

  // ---- protocol ----
  pump() {
    for (;;) {
      if (this.state === 'stopped' || !this.ws) return;
      if (this.state === 'version') {
        if (!this.parseVersion()) return;
      } else if (this.state === 'security') {
        if (!this.parseSecurity()) return;
      } else if (this.state === 'afterSecurity') {
        // RFB 3.8 sends a 4-byte SecurityResult even for security type None.
        if (this.buf.length < 4) return;
        if (this.buf[0] !== 0 || this.buf[1] !== 0 || this.buf[2] !== 0 || this.buf[3] !== 0) {
          this.fail('The VNC server refused the connection.');
          return;
        }
        this.buf = this.buf.subarray(4);
        // ClientInit: shared=1. The server waits for this byte before ServerInit.
        this.send(new Uint8Array([1]));
        this.state = 'init';
      } else if (this.state === 'init') {
        if (!this.parseInit()) return;
      } else if (this.state === 'ready') {
        const result = this.stepReady();
        if (result !== 'ok') return;
      } else {
        return;
      }
    }
  }

  parseVersion() {
    if (this.buf.length < 12) return false;
    const text = new TextDecoder('ascii').decode(this.buf.subarray(0, 12));
    const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(text);
    if (!match) {
      this.fail('The VNC server sent an unexpected greeting.');
      return false;
    }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major !== 3 || minor < 7) {
      this.fail(`Unsupported VNC protocol version (${match[1]}.${match[2]}).`);
      return false;
    }
    this.buf = this.buf.subarray(12);
    this.send(new TextEncoder().encode('RFB 003.008\n'));
    this.state = 'security';
    return true;
  }

  parseSecurity() {
    if (this.buf.length < 1) return false;
    const count = this.buf[0];
    if (count === 0) {
      let reason = 'The VNC server refused the connection.';
      if (this.buf.length >= 5) {
        const len = new DataView(this.buf.buffer, this.buf.byteOffset + 1, 4).getUint32(0);
        if (this.buf.length >= 5 + len) {
          reason = new TextDecoder().decode(this.buf.subarray(5, 5 + len)) || reason;
        }
      }
      this.fail(reason);
      return false;
    }
    if (this.buf.length < 1 + count) return false;
    const types = Array.from(this.buf.subarray(1, 1 + count));
    this.buf = this.buf.subarray(1 + count);
    if (types.includes(1)) {
      // Choose security type None (1); SecurityResult and ClientInit follow.
      this.send(new Uint8Array([1]));
      this.state = 'afterSecurity';
      return true;
    }
    if (types.includes(2)) {
      this.fail('This VNC server asks for a password. Freebuff Host starts x11vnc without a password.');
      return false;
    }
    this.fail('No supported VNC security type was offered.');
    return false;
  }

  parseInit() {
    if (this.buf.length < 24) return false;
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset, 24);
    const width = dv.getUint16(0);
    const height = dv.getUint16(2);
    const pf = {
      bpp: dv.getUint8(4),
      depth: dv.getUint8(5),
      bigEndian: dv.getUint8(6) !== 0,
      trueColor: dv.getUint8(7) !== 0,
      rmax: dv.getUint16(8),
      gmax: dv.getUint16(10),
      bmax: dv.getUint16(12),
      rshift: dv.getUint8(14),
      gshift: dv.getUint8(15),
      bshift: dv.getUint8(16)
    };
    const nameLen = dv.getUint32(20);
    if (this.buf.length < 24 + nameLen) return false;
    this.buf = this.buf.subarray(24 + nameLen);
    if (!width || !height) {
      this.fail('The VNC server reported an empty screen.');
      return false;
    }
    if (pf.bpp !== 32 || !pf.trueColor) {
      this.fail(`Unsupported VNC pixel format (${pf.bpp} bits per pixel).`);
      return false;
    }
    this.pf = pf;
    this.width = width;
    this.height = height;
    this.frameImage = null;
    canvas.width = width;
    canvas.height = height;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    this.clearConnectTimer();
    this.state = 'ready';
    this.sendSetEncodings();
    this.requestUpdate(false);
    setStatus('connected', `Connected · ${width}×${height}`);
    hideOverlay();
    return true;
  }

  sendSetEncodings() {
    const dv = new DataView(new ArrayBuffer(16));
    dv.setUint8(0, 2);
    dv.setUint8(1, 0);
    dv.setUint16(2, 3);
    dv.setInt32(4, ENC_RAW);
    dv.setInt32(8, ENC_COPY_RECT);
    dv.setInt32(12, ENC_DESKTOP_SIZE);
    this.send(new Uint8Array(dv.buffer));
  }

  requestUpdate(incremental) {
    const dv = new DataView(new ArrayBuffer(10));
    dv.setUint8(0, 3);
    dv.setUint8(1, incremental ? 1 : 0);
    dv.setUint16(2, 0);
    dv.setUint16(4, 0);
    dv.setUint16(6, this.width);
    dv.setUint16(8, this.height);
    this.send(new Uint8Array(dv.buffer));
  }

  keyEvent(down, keysym) {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setUint8(0, 4);
    dv.setUint8(1, down ? 1 : 0);
    dv.setUint32(4, keysym >>> 0);
    this.send(new Uint8Array(dv.buffer));
  }

  pointerEvent(mask, x, y) {
    const dv = new DataView(new ArrayBuffer(6));
    dv.setUint8(0, 5);
    dv.setUint8(1, mask & 0xff);
    dv.setUint16(2, Math.max(0, Math.min(0xffff, x | 0)));
    dv.setUint16(4, Math.max(0, Math.min(0xffff, y | 0)));
    this.send(new Uint8Array(dv.buffer));
  }

  sendClipboard(text) {
    // ClientCutText: type 6, 3 padding bytes, uint32 length, text.
    const bytes = new TextEncoder().encode(String(text ?? ''));
    const msg = new Uint8Array(8 + bytes.length);
    msg[0] = 6;
    new DataView(msg.buffer).setUint32(4, bytes.length);
    msg.set(bytes, 8);
    this.send(msg);
  }

  stepReady() {
    const b = this.buf;
    if (b.length < 1) return 'need';
    const type = b[0];

    if (type === 0) {
      // FramebufferUpdate
      if (b.length < 4) return 'need';
      const count = (b[2] << 8) | b[3];
      let off = 4;
      const rects = [];
      for (let i = 0; i < count; i++) {
        if (b.length < off + 12) return 'need';
        const dv = new DataView(b.buffer, b.byteOffset + off, 12);
        const x = dv.getUint16(0);
        const y = dv.getUint16(2);
        const w = dv.getUint16(4);
        const h = dv.getUint16(6);
        const enc = dv.getInt32(8);
        let len = 0;
        if (enc === ENC_RAW) len = w * h * 4;
        else if (enc === ENC_COPY_RECT) len = 4;
        else if (enc === ENC_DESKTOP_SIZE) len = 0;
        else {
          this.fail(`Unsupported VNC encoding (${enc}).`);
          return 'stop';
        }
        if (b.length < off + 12 + len) return 'need';
        rects.push({ x, y, w, h, enc, dataOff: off + 12, len });
        off += 12 + len;
      }
      const resized = this.applyRects(b, rects);
      this.buf = b.subarray(off);
      if (!resized) this.requestUpdate(true);
      return 'ok';
    }

    if (type === 2) {
      // Bell
      this.buf = b.subarray(1);
      return 'ok';
    }

    if (type === 3) {
      // ServerCutText: the desktop clipboard changed.
      if (b.length < 8) return 'need';
      const dv = new DataView(b.buffer, b.byteOffset + 4, 4);
      const len = dv.getUint32(0);
      if (b.length < 8 + len) return 'need';
      const text = new TextDecoder().decode(b.subarray(8, 8 + len));
      this.buf = b.subarray(8 + len);
      this.clipboard = text;
      if (this.onClipboard) this.onClipboard(text);
      return 'ok';
    }

    this.fail(`Unexpected VNC server message (type ${type}).`);
    return 'stop';
  }

  applyRects(b, rects) {
    let resized = false;
    for (const r of rects) {
      if (r.enc === ENC_RAW) {
        this.drawRaw(b, r);
      } else if (r.enc === ENC_COPY_RECT) {
        if (!r.w || !r.h) continue;
        const dv = new DataView(b.buffer, b.byteOffset + r.dataOff, 4);
        const sx = dv.getUint16(0);
        const sy = dv.getUint16(2);
        try {
          ctx.drawImage(canvas, sx, sy, r.w, r.h, r.x, r.y, r.w, r.h);
        } catch {
          // Ignore an out-of-range copy rect.
        }
      } else if (r.enc === ENC_DESKTOP_SIZE) {
        if (!r.w || !r.h) continue;
        this.width = r.w;
        this.height = r.h;
        this.frameImage = null;
        canvas.width = r.w;
        canvas.height = r.h;
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, r.w, r.h);
        resized = true;
        setStatus('connected', `Connected · ${r.w}×${r.h}`);
        this.requestUpdate(false);
      }
    }
    return resized;
  }

  drawRaw(b, r) {
    if (!r.w || !r.h) return;
    const pf = this.pf;
    if (!this.frameImage || this.frameImage.width !== r.w || this.frameImage.height !== r.h) {
      this.frameImage = ctx.createImageData(r.w, r.h);
    }
    const out = this.frameImage.data;
    const pixels = r.w * r.h;
    const little = !pf.bigEndian;
    const fast = pf.rmax === 255 && pf.gmax === 255 && pf.bmax === 255;
    const { rshift, gshift, bshift, rmax, gmax, bmax } = pf;
    const absOff = b.byteOffset + r.dataOff;

    if (little && absOff % 4 === 0) {
      const src = new Uint32Array(b.buffer, absOff, pixels);
      if (fast) {
        for (let p = 0, o = 0; p < pixels; p++, o += 4) {
          const v = src[p];
          out[o] = (v >>> rshift) & 0xff;
          out[o + 1] = (v >>> gshift) & 0xff;
          out[o + 2] = (v >>> bshift) & 0xff;
          out[o + 3] = 255;
        }
      } else {
        for (let p = 0, o = 0; p < pixels; p++, o += 4) {
          const v = src[p];
          out[o] = Math.round((((v >>> rshift) & rmax) * 255) / rmax);
          out[o + 1] = Math.round((((v >>> gshift) & gmax) * 255) / gmax);
          out[o + 2] = Math.round((((v >>> bshift) & bmax) * 255) / bmax);
          out[o + 3] = 255;
        }
      }
    } else {
      const dv = new DataView(b.buffer, absOff, r.len);
      for (let p = 0, o = 0; p < pixels; p++, o += 4) {
        const v = dv.getUint32(p * 4, little);
        if (fast) {
          out[o] = (v >>> rshift) & 0xff;
          out[o + 1] = (v >>> gshift) & 0xff;
          out[o + 2] = (v >>> bshift) & 0xff;
        } else {
          out[o] = Math.round((((v >>> rshift) & rmax) * 255) / rmax);
          out[o + 1] = Math.round((((v >>> gshift) & gmax) * 255) / gmax);
          out[o + 2] = Math.round((((v >>> bshift) & bmax) * 255) / bmax);
        }
        out[o + 3] = 255;
      }
    }
    ctx.putImageData(this.frameImage, r.x, r.y);
  }
}

const client = new VncClient();

// ---------- keyboard ----------
const KEY_SPECIAL = {
  Enter: 0xff0d,
  Backspace: 0xff08,
  Tab: 0xff09,
  Escape: 0xff1b,
  Delete: 0xffff,
  Insert: 0xff63,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  Shift: 0xffe1,
  Control: 0xffe3,
  Alt: 0xffe9,
  Meta: 0xffeb,
  OS: 0xffeb,
  CapsLock: 0xffe5,
  ContextMenu: 0xff67,
  PrintScreen: 0xff61,
  Pause: 0xff13,
  ScrollLock: 0xff14,
  NumLock: 0xff7f
};

function keysymFor(event) {
  const key = event.key;
  if (!key) return null;
  if (KEY_SPECIAL[key] != null) return KEY_SPECIAL[key];
  if (/^F([1-9]|1[0-2])$/.test(key)) return 0xffbe + (parseInt(key.slice(1), 10) - 1);
  if (Array.from(key).length === 1) {
    const cp = key.codePointAt(0);
    if (cp >= 0x20 && cp <= 0x7e) return cp;
    if (cp >= 0xa0 && cp <= 0xff) return cp;
    if (cp > 0xff) return 0x01000000 + cp;
  }
  return null;
}

const held = new Map(); // event.code -> keysym
const sticky = new Map(); // keysym -> button
let releaseStickyOnKeyup = false;

function releaseSticky() {
  for (const [keysym, btn] of sticky) {
    client.keyEvent(false, keysym);
    btn.classList.remove('active');
    btn.setAttribute('aria-pressed', 'false');
  }
  sticky.clear();
  releaseStickyOnKeyup = false;
}

window.addEventListener('keydown', (event) => {
  if (event.isComposing || event.key === 'Dead' || event.key === 'Unidentified') return;
  const keysym = keysymFor(event);
  if (keysym == null) return;
  event.preventDefault();
  if (event.repeat) return;
  const code = event.code || event.key;
  if (held.has(code)) return;
  held.set(code, keysym);
  client.keyEvent(true, keysym);
  if (sticky.size > 0) releaseStickyOnKeyup = true;
});

window.addEventListener('keyup', (event) => {
  const code = event.code || event.key;
  const keysym = held.get(code) ?? keysymFor(event);
  if (keysym == null) return;
  event.preventDefault();
  if (held.has(code)) {
    held.delete(code);
    client.keyEvent(false, keysym);
  }
  if (releaseStickyOnKeyup && sticky.size > 0) {
    let anyHeld = false;
    for (const value of held.values()) {
      if (!sticky.has(value)) {
        anyHeld = true;
        break;
      }
    }
    if (!anyHeld) releaseSticky();
  }
});

window.addEventListener('blur', () => {
  for (const keysym of held.values()) client.keyEvent(false, keysym);
  held.clear();
  releaseSticky();
  if (mask !== 0) {
    mask = 0;
    client.pointerEvent(0, lastX, lastY);
  }
});

// ---------- pointer ----------
let mask = 0;
let lastX = 0;
let lastY = 0;
let rightMode = false;
let touchId = null;

function coords(event) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return [0, 0];
  const x = Math.max(0, Math.min(canvas.width - 1, Math.floor(((event.clientX - rect.left) * canvas.width) / rect.width)));
  const y = Math.max(0, Math.min(canvas.height - 1, Math.floor(((event.clientY - rect.top) * canvas.height) / rect.height)));
  return [x, y];
}

function setRightMode(on) {
  rightMode = on;
  const btn = $('vRightBtn');
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', String(on));
}

function pointer(maskValue, event) {
  const [x, y] = coords(event);
  lastX = x;
  lastY = y;
  client.pointerEvent(maskValue, x, y);
}

stage.addEventListener('mousedown', (event) => {
  if (event.button > 2) return;
  stage.focus();
  if (event.button === 0) {
    if (rightMode) {
      mask |= 4;
      setRightMode(false);
    } else {
      mask |= 1;
    }
  } else if (event.button === 1) {
    mask |= 2;
  } else {
    mask |= 4;
  }
  pointer(mask, event);
  event.preventDefault();
});

stage.addEventListener('mousemove', (event) => {
  pointer(mask, event);
});

stage.addEventListener('mouseup', (event) => {
  if (event.button > 2) return;
  const bit = event.button === 0 ? 1 : event.button === 1 ? 2 : 4;
  mask &= ~bit;
  if (event.button === 0 && rightMode) mask &= ~4;
  pointer(mask, event);
  event.preventDefault();
});

stage.addEventListener('contextmenu', (event) => event.preventDefault());

stage.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    const [x, y] = coords(event);
    lastX = x;
    lastY = y;
    const bit = event.deltaY < 0 ? 8 : 16;
    client.pointerEvent(mask | bit, x, y);
    client.pointerEvent(mask, x, y);
  },
  { passive: false }
);

// touch: one finger = left mouse (tap or drag)
stage.addEventListener(
  'touchstart',
  (event) => {
    if (touchId !== null) return;
    const touch = event.changedTouches[0];
    touchId = touch.identifier;
    stage.focus();
    const bit = rightMode ? 4 : 1;
    if (rightMode) setRightMode(false);
    pointer(bit, touch);
    event.preventDefault();
  },
  { passive: false }
);
stage.addEventListener(
  'touchmove',
  (event) => {
    for (const touch of event.changedTouches) {
      if (touch.identifier === touchId) {
        pointer(1, touch);
        event.preventDefault();
      }
    }
  },
  { passive: false }
);
function endTouch(event) {
  for (const touch of event.changedTouches) {
    if (touch.identifier === touchId) {
      touchId = null;
      pointer(0, touch);
      event.preventDefault();
    }
  }
}
stage.addEventListener('touchend', endTouch, { passive: false });
stage.addEventListener('touchcancel', endTouch, { passive: false });

// ---------- toolbar ----------
document.querySelectorAll('.vmod').forEach((btn) => {
  btn.addEventListener('click', () => {
    const keysym = Number(btn.dataset.mod);
    if (sticky.has(keysym)) {
      client.keyEvent(false, keysym);
      sticky.delete(keysym);
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
    } else {
      client.keyEvent(true, keysym);
      sticky.set(keysym, btn);
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
    }
    stage.focus();
  });
});

document.querySelectorAll('[data-key]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const keysym = Number(btn.dataset.key);
    client.keyEvent(true, keysym);
    client.keyEvent(false, keysym);
    stage.focus();
  });
});

$('vRightBtn').addEventListener('click', () => {
  setRightMode(!rightMode);
  stage.focus();
});

$('vFitBtn').addEventListener('click', () => {
  const on = !canvas.classList.contains('fit');
  canvas.classList.toggle('fit', on);
  const btn = $('vFitBtn');
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', String(on));
  stage.focus();
});

function reconnect() {
  client.connect();
  stage.focus();
}

$('vReconnectBtn').addEventListener('click', reconnect);
retryBtn.addEventListener('click', reconnect);

// ---------- clipboard ----------
const clipBtn = $('vClipBtn');
const clipPanel = $('vClip');
const clipText = $('vClipText');
const clipNote = $('vClipNote');
let clipDirty = false;
let clipOpen = false;

function setClipNote(text) {
  clipNote.textContent = text;
}

function openClipboard(open) {
  clipOpen = open;
  clipPanel.hidden = !open;
  clipBtn.classList.toggle('active', open);
  clipBtn.setAttribute('aria-pressed', String(open));
  if (open) {
    clipBtn.classList.remove('has-clip');
    if (!clipDirty && client.clipboard) clipText.value = client.clipboard;
    if (client.clipboard && !clipDirty) setClipNote('Text from the desktop clipboard. Press Copy to phone.');
  } else {
    stage.focus();
  }
}

client.onClipboard = (text) => {
  if (!clipOpen) clipBtn.classList.add('has-clip');
  if (clipOpen && !clipDirty) {
    clipText.value = text;
    setClipNote(text ? 'Desktop clipboard updated. Press Copy to phone.' : 'Desktop clipboard is empty.');
  }
};

clipBtn.addEventListener('click', () => openClipboard(!clipOpen));
$('vClipCloseBtn').addEventListener('click', () => openClipboard(false));

clipText.addEventListener('input', () => {
  clipDirty = true;
});

async function copyToPhone() {
  const text = clipText.value;
  if (!text) {
    setClipNote('There is no text to copy.');
    return;
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      setClipNote('Copied to the phone clipboard. Open the link in your browser.');
      return;
    }
  } catch {
    // Fall through to the selection copy below.
  }
  clipText.focus();
  clipText.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  setClipNote(
    ok
      ? 'Copied to the phone clipboard.'
      : 'Could not copy automatically. Long-press the text above and choose Copy.'
  );
}

async function readPhoneClipboard() {
  try {
    if (!navigator.clipboard || !navigator.clipboard.readText) throw new Error('Clipboard read is not available.');
    const text = await navigator.clipboard.readText();
    if (!text) {
      setClipNote('The phone clipboard is empty.');
      return;
    }
    clipText.value = text;
    clipDirty = true;
    setClipNote('Read from the phone clipboard. Press Send to desktop.');
  } catch {
    setClipNote('Cannot read the phone clipboard here. Long-press the text box, choose Paste, then press Send to desktop.');
  }
}

function sendToDesktop() {
  if (!client.ws || client.state !== 'ready') {
    setClipNote('Connect to the VNC server before sending text.');
    return;
  }
  client.sendClipboard(clipText.value);
  clipDirty = false;
  setClipNote('Sent to the desktop clipboard. Tap the screen and press Ctrl+V in Freebuff.');
}

$('vClipCopyBtn').addEventListener('click', copyToPhone);
$('vClipPasteBtn').addEventListener('click', readPhoneClipboard);
$('vClipSendBtn').addEventListener('click', sendToDesktop);

// Start with Fit on.
canvas.classList.add('fit');
$('vFitBtn').classList.add('active');

client.connect();
stage.focus();

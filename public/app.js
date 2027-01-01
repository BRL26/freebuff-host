// Freebuff Host panel logic: SSE state + console, host/VNC switches, setup, data picker.

const $ = (id) => document.getElementById(id);

const S = {
  state: null,
  connected: false,
  pending: { host: false, vnc: false, setup: false, check: false },
  picker: null,
  vncOpen: false,
  lastVncRunning: false,
  autoChecked: false,
  updateChecked: false,
  chipsKey: '',
  entriesCount: 0,
  history: loadHistory(),
  histIndex: -1,
  histDraft: ''
};

const SOURCE_LABELS = {
  system: 'SYS',
  setup: 'SETUP',
  display: 'DISPLAY',
  app: 'APP',
  vnc: 'VNC',
  linux: 'LINUX',
  android: 'ANDROID'
};

const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const FOLDER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

// ---------- tiny helpers ----------
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function fmtTime(ts) {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem('fbh-command-history') || '[]');
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string').slice(-60) : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem('fbh-command-history', JSON.stringify(S.history.slice(-60)));
  } catch {
    // ignore storage errors
  }
}

function addHistory(command) {
  if (S.history[S.history.length - 1] !== command) S.history.push(command);
  if (S.history.length > 60) S.history = S.history.slice(-60);
  S.histIndex = -1;
  S.histDraft = '';
  saveHistory();
}

function toast(message, kind = 'info') {
  const box = $('toasts');
  const node = el('div', `toast ${kind}`, message);
  box.appendChild(node);
  setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 250);
  }, 4200);
}

// ---------- SSE ----------
let es = null;

function connect() {
  if (es) es.close();
  es = new EventSource('/api/events');
  es.addEventListener('open', () => setConnected(true));
  es.addEventListener('error', () => setConnected(false));
  es.addEventListener('hello', (event) => {
    const data = JSON.parse(event.data);
    setConnected(true);
    S.state = data.state;
    S.lastVncRunning = Boolean(data.state.host.vncRunning);
    resetConsole(data.entries || []);
    renderAll();
    maybeAutoCheck();
    checkUpdate();
  });
  es.addEventListener('state', (event) => {
    S.state = JSON.parse(event.data);
    S.pending.host = false;
    S.pending.vnc = false;
    S.pending.check = false;
    if (S.state.setup.running) S.pending.setup = false;
    renderAll();
  });
  es.addEventListener('log', (event) => {
    appendEntry(JSON.parse(event.data));
  });
}

function setConnected(on) {
  if (S.connected === on) return;
  S.connected = on;
  const chip = $('connChip');
  chip.dataset.on = String(on);
  $('connText').textContent = on ? 'Live' : 'Offline';
  const pill = $('livePill');
  pill.dataset.on = String(on);
  $('liveText').textContent = on ? 'live' : 'offline';
  if (S.state) renderAll();
}

// ---------- rendering ----------
function renderAll() {
  if (!S.state) return;
  renderHeader();
  renderHost();
  renderSetup();
  renderData();
  renderChips();
  updatePrompt();
}

function renderHeader() {
  const st = S.state;
  $('platformLine').textContent = `${st.platform.envLabel} · Freebuff ${st.app.freebuffVersion}`;
  $('platformChip').hidden = false;
  $('platformChipText').textContent = st.platform.appMode
    ? 'Android app · Debian'
    : st.platform.isAndroid
      ? 'Android · proot Debian'
      : `Linux host · ${st.platform.arch}`;
  const newTab = $('vncNewTab');
  if (newTab) newTab.hidden = Boolean(st.platform.appMode);
  const rc = $('rootChip');
  rc.hidden = false;
  if (st.platform.isAndroid) {
    $('rootChipText').textContent = st.platform.rootAvailable ? 'su available' : 'su not found';
    rc.classList.toggle('ready', Boolean(st.platform.rootAvailable));
    rc.title = 'Type "android <command>" to run on Android. Use "android su -c <command>" for root.';
  } else {
    $('rootChipText').textContent = st.platform.isRoot
      ? 'root'
      : st.platform.sudoAvailable
        ? 'sudo ready'
        : 'user';
    rc.classList.toggle('ready', st.platform.isRoot || st.platform.sudoAvailable);
    rc.title = 'Linux host mode. System package installs need root or sudo.';
  }
}

function renderHost() {
  const st = S.state;
  const h = st.host;
  const phase = h.phase;

  $('powerCard').dataset.phase = phase;
  $('hostStateText').textContent =
    phase === 'off' ? 'Off' : phase === 'starting' ? 'Starting…' : phase === 'on' ? 'On' : phase === 'stopping' ? 'Stopping…' : phase;
  const badge = $('hostBadge');
  badge.textContent = phase.toUpperCase();
  badge.dataset.phase = phase;

  const sw = $('hostSwitch');
  sw.setAttribute('aria-checked', String(phase === 'on' || phase === 'starting'));
  sw.disabled = h.busy || S.pending.host || !S.connected;

  $('hostDesc').textContent =
    phase === 'off'
      ? 'Turn the host on to start the virtual display and Freebuff.'
      : phase === 'starting'
        ? 'Starting setup if needed, the virtual display and Freebuff…'
        : phase === 'on'
          ? `Freebuff is running on display ${h.display}. Open the VNC viewer to control it.`
          : 'Stopping Freebuff, VNC and the virtual display…';

  // service rows
  const disp = $('dotDisplay');
  disp.className = 'dot' + (h.displayRunning ? ' on' : h.busy ? ' busy' : '');
  $('svcDisplaySub').textContent = h.displayRunning
    ? `${h.display} · 1280×800`
    : phase === 'starting'
      ? 'Starting…'
      : 'Stopped';

  const appDot = $('dotApp');
  appDot.className = 'dot' + (h.freebuffRunning ? ' on' : h.busy ? ' busy' : '');
  $('svcAppSub').textContent = h.freebuffRunning
    ? 'Running'
    : phase === 'starting'
      ? 'Starting…'
      : phase === 'stopping'
        ? 'Stopping…'
        : 'Stopped';

  // VNC panel
  const vncPanel = $('vncPanel');
  vncPanel.classList.toggle('active', Boolean(h.vncRunning));
  const vsw = $('vncSwitch');
  vsw.setAttribute('aria-checked', String(Boolean(h.vncEnabled)));
  vsw.disabled = h.busy || S.pending.vnc || !S.connected;

  let vncSub;
  if (h.vncRunning) vncSub = `Listening on 127.0.0.1:${h.vncPort}`;
  else if (h.vncError) vncSub = 'On — failed to start';
  else if (h.vncEnabled && phase === 'off') vncSub = 'Armed — starts with the host';
  else if (h.vncEnabled && phase === 'starting') vncSub = 'Waiting for the host…';
  else if (h.vncEnabled && phase === 'stopping') vncSub = 'Stopping…';
  else vncSub = 'Off';
  $('vncSub').textContent = vncSub;

  $('openVncBtn').disabled = !h.vncRunning;
  const vncErr = $('vncError');
  if (h.vncError) {
    vncErr.hidden = false;
    vncErr.textContent = h.vncError;
  } else {
    vncErr.hidden = true;
  }

  const hostErr = $('hostError');
  if (h.lastError) {
    hostErr.hidden = false;
    hostErr.textContent = h.lastError;
  } else {
    hostErr.hidden = true;
  }

  if (S.vncOpen) {
    $('vncModalSub').textContent = h.vncRunning
      ? `127.0.0.1:${h.vncPort} · display ${h.display}`
      : 'VNC is not running';
    if (h.vncRunning && !S.lastVncRunning) loadVncFrame();
  }
  S.lastVncRunning = Boolean(h.vncRunning);
}

function renderSetup() {
  const st = S.state;
  const su = st.setup;
  const badge = $('setupBadge');
  if (su.running) {
    badge.textContent = 'RUNNING';
    badge.dataset.state = 'running';
  } else if (su.ready === true) {
    badge.textContent = 'READY';
    badge.dataset.state = 'ready';
  } else if (su.ready === false) {
    badge.textContent = 'INCOMPLETE';
    badge.dataset.state = 'missing';
  } else {
    badge.textContent = 'NOT CHECKED';
    badge.dataset.state = 'unknown';
  }

  const list = $('setupSteps');
  list.textContent = '';
  const activeId = su.running ? (su.steps.find((s) => !s.ok) || {}).id : null;
  for (const step of su.steps) {
    const cls = step.ok === true ? 'ok' : step.ok === false ? 'missing' : 'unknown';
    const li = el('li', `step ${cls}${step.id === activeId ? ' active' : ''}`);
    const icon = el('span', 'step-icon');
    icon.innerHTML = CHECK_SVG;
    const main = el('div', 'step-main');
    main.appendChild(el('div', 'step-label', step.label));
    main.appendChild(el('div', 'step-detail', step.detail || ''));
    li.append(icon, main);
    list.appendChild(li);
  }

  $('setupProgress').hidden = !su.running;
  const err = $('setupError');
  if (su.error) {
    err.hidden = false;
    err.textContent = su.error;
  } else {
    err.hidden = true;
  }

  const checkBtn = $('checkSetupBtn');
  checkBtn.disabled = su.running || S.pending.check || S.pending.setup || !S.connected;
  checkBtn.textContent = S.pending.check ? 'Checking…' : 'Check';
  const runBtn = $('runSetupBtn');
  runBtn.disabled = su.running || S.pending.setup || st.host.phase !== 'off' || !S.connected;
  runBtn.textContent = su.running || S.pending.setup ? 'Working…' : 'Run setup';
  runBtn.title = st.host.phase !== 'off' ? 'Turn the host off before running setup.' : '';
}

function renderData() {
  const st = S.state;
  const pathBox = $('dataPath');
  pathBox.textContent = st.dataDir;
  pathBox.title = st.dataDir;
  const warn = $('dataWarn');
  if (st.dataDirWarning) {
    warn.hidden = false;
    warn.textContent = st.dataDirWarning;
  } else {
    warn.hidden = true;
  }
  const btn = $('changeDataBtn');
  btn.disabled = st.host.phase !== 'off' || st.setup.running || !S.connected;
  btn.title = st.host.phase !== 'off' ? 'Turn the host off before you change the data folder.' : 'Choose where Freebuff keeps its data.';
}

function currentTarget() {
  const value = $('cmdInput').value.trimStart();
  return /^android(\s|$)/i.test(value) ? 'android' : 'linux';
}

function updatePrompt() {
  const st = S.state;
  if (!st) return;
  const target = currentTarget();
  const badge = $('promptBadge');
  badge.textContent = target.toUpperCase();
  badge.dataset.target = target;
  const isAndroid = st.platform.isAndroid;
  const appMode = Boolean(st.platform.appMode);
  $('cmdInput').placeholder =
    target === 'android'
      ? isAndroid
        ? appMode
          ? 'Run a command on the Android side (app user)…'
          : 'Run a command on Android (Termux user shell)…'
        : 'The android target is not available on this host'
      : isAndroid
        ? appMode
          ? 'Run a command in the built-in Debian container…'
          : 'Run a command in Linux (Debian container)…'
        : 'Run a command in Linux…';
}

function renderChips() {
  const st = S.state;
  const key = st.platform.appMode ? 'app' : st.platform.isAndroid ? 'android' : 'linux';
  if (S.chipsKey === key) return;
  S.chipsKey = key;
  const chips = st.platform.isAndroid
    ? ['apt update', 'android whoami', 'android su -c id', 'ls', 'ps aux']
    : ['uname -a', 'ls ~', 'apt update', 'ps aux'];
  const box = $('cmdChips');
  box.textContent = '';
  for (const text of chips) {
    const btn = el('button', 'chip-btn', text);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      $('cmdInput').value = text;
      updatePrompt();
      $('cmdInput').focus();
    });
    box.appendChild(btn);
  }
}

// ---------- console ----------
function appendEntry(entry, { scroll = true, force = false } = {}) {
  const body = $('consoleBody');
  const lines = $('consoleLines');
  const stick = force || body.scrollTop + body.clientHeight >= body.scrollHeight - 70;
  const kind = entry.kind || 'log';
  const node = el('div', `line kind-${kind} src-${entry.source}`);
  node.dataset.id = entry.id;
  node.appendChild(el('span', 'ts', fmtTime(entry.ts)));

  if (kind === 'cmd') {
    const target = entry.target || entry.source || 'linux';
    node.appendChild(el('span', `tag tag-${target}`, target.toUpperCase()));
    const rest = el('span', 'txt');
    rest.appendChild(el('span', 'cmd-mark', '$'));
    rest.appendChild(el('span', 'cmd-text', entry.text));
    node.appendChild(rest);
  } else if (kind === 'exit') {
    const ok = entry.exitCode === 0 && !entry.signal;
    node.appendChild(el('span', 'gutter'));
    node.appendChild(el('span', `exit-pill${ok ? '' : ' bad'}`, entry.text));
  } else if (kind === 'out' || kind === 'err') {
    node.appendChild(el('span', 'gutter'));
    node.appendChild(el('span', 'txt', entry.text));
  } else {
    const label = SOURCE_LABELS[entry.source] || String(entry.source || 'LOG').toUpperCase();
    node.appendChild(el('span', `tag tag-${entry.source}`, label));
    node.appendChild(el('span', 'txt', entry.text));
  }

  lines.appendChild(node);
  while (lines.childElementCount > 900) lines.firstElementChild.remove();
  $('consoleEmpty').hidden = true;
  S.entriesCount += 1;
  if (scroll && stick) body.scrollTop = body.scrollHeight;
}

function resetConsole(entries) {
  $('consoleLines').textContent = '';
  S.entriesCount = 0;
  $('consoleEmpty').hidden = entries.length > 0;
  for (const entry of entries) appendEntry(entry, { scroll: false });
  const body = $('consoleBody');
  body.scrollTop = body.scrollHeight;
}

// ---------- actions ----------
async function postJson(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { res, data };
}

async function toggleHost() {
  if (!S.state || S.pending.host) return;
  const phase = S.state.host.phase;
  const action = phase === 'off' ? 'on' : phase === 'on' ? 'off' : null;
  if (!action) return;
  S.pending.host = true;
  renderHost();
  try {
    const { res, data } = await postJson(`/api/host/${action}`);
    if (!res.ok) toast(data.error || 'The host is busy. Try again in a moment.', 'error');
  } catch {
    toast('Could not reach Freebuff Host.', 'error');
  } finally {
    setTimeout(() => {
      if (S.pending.host) {
        S.pending.host = false;
        if (S.state) renderHost();
      }
    }, 900);
  }
}

async function toggleVnc() {
  if (!S.state || S.pending.vnc) return;
  const want = !S.state.host.vncEnabled;
  S.pending.vnc = true;
  renderHost();
  try {
    const { res, data } = await postJson('/api/vnc', { enabled: want });
    if (!res.ok) {
      toast(data.error || 'Could not change VNC.', 'error');
    } else if (data.state) {
      S.state = data.state;
      renderAll();
    }
  } catch {
    toast('Could not reach Freebuff Host.', 'error');
  } finally {
    S.pending.vnc = false;
    if (S.state) renderHost();
  }
}

async function doCheckSetup(silent) {
  if (S.pending.check || !S.state || S.state.setup.running) return;
  S.pending.check = true;
  renderSetup();
  try {
    const { res, data } = await postJson('/api/setup/check');
    if (!res.ok) {
      if (!silent) toast(data.error || 'Could not check setup.', 'error');
    } else if (data.state) {
      S.state = data.state;
      renderAll();
    }
  } catch {
    if (!silent) toast('Could not reach Freebuff Host.', 'error');
  } finally {
    S.pending.check = false;
    if (S.state) renderSetup();
  }
}

function maybeAutoCheck() {
  if (S.autoChecked || !S.state) return;
  if (S.state.setup.checkedAt === null && !S.state.setup.running) {
    S.autoChecked = true;
    doCheckSetup(true);
  }
}

async function checkUpdate() {
  if (S.updateChecked) return;
  S.updateChecked = true;
  try {
    const res = await fetch('/api/update');
    const data = await res.json();
    if (data && data.ok && data.hasUpdate && data.url) {
      const chip = $('updateChip');
      chip.href = data.url;
      $('updateChipText').textContent = `Update v${data.latest}`;
      chip.title = `Version ${data.latest} is available. Open the release page to download it.`;
      chip.hidden = false;
    }
  } catch {
    // An update check is optional; stay quiet when offline.
  }
}

async function runSetup() {
  if (S.pending.setup || !S.state) return;
  if (S.state.host.phase !== 'off') {
    toast('Turn the host off before running setup.', 'error');
    return;
  }
  S.pending.setup = true;
  renderSetup();
  try {
    const { res, data } = await postJson('/api/setup/run');
    if (!res.ok) {
      S.pending.setup = false;
      toast(data.error || 'Could not start setup.', 'error');
    } else if (data.state) {
      S.state = data.state;
      renderAll();
    }
  } catch {
    S.pending.setup = false;
    toast('Could not reach Freebuff Host.', 'error');
  }
  // If setup already finished very quickly, the SSE state below clears the flag.
  setTimeout(() => {
    if (S.pending.setup && S.state && !S.state.setup.running && S.state.setup.checkedAt !== null) {
      S.pending.setup = false;
      renderSetup();
    }
  }, 1500);
  renderSetup();
}

async function submitCommand(raw) {
  const command = raw.trim();
  if (!command) return;
  addHistory(command);
  $('cmdInput').value = '';
  updatePrompt();
  try {
    const { res, data } = await postJson('/api/command', { command });
    if (!res.ok) toast(data.error || 'Could not run the command.', 'error');
  } catch {
    toast('Could not reach Freebuff Host.', 'error');
  }
}

// ---------- VNC viewer modal ----------
function loadVncFrame() {
  const h = S.state && S.state.host;
  $('vncModalSub').textContent = h && h.vncRunning ? `127.0.0.1:${h.vncPort} · display ${h.display}` : 'VNC is not running';
  $('vncFrame').src = `/vnc?embed=1&t=${Date.now()}`;
}

function openVnc() {
  if (!S.state || !S.state.host.vncRunning) return;
  S.vncOpen = true;
  $('vncModal').hidden = false;
  loadVncFrame();
}

function closeVncModal() {
  S.vncOpen = false;
  $('vncModal').hidden = true;
  $('vncFrame').src = 'about:blank';
}

// ---------- data picker ----------
async function openPicker() {
  if (!S.state) return;
  if (S.state.host.phase !== 'off') {
    toast('Turn the host off before you change the data folder.', 'error');
    return;
  }
  $('pickerModal').hidden = false;
  $('pickerNewName').value = '';
  $('pickerError').hidden = true;
  $('pickerWarn').hidden = true;
  $('pickerPathInput').value = S.state.dataDir;
  await loadPicker(S.state.dataDir);
}

function closePicker() {
  $('pickerModal').hidden = true;
  S.picker = null;
}

function showPickerError(message) {
  const err = $('pickerError');
  err.hidden = false;
  err.textContent = message;
}

async function loadPicker(target) {
  const list = $('pickerList');
  list.textContent = '';
  list.appendChild(el('div', 'picker-empty', 'Loading…'));
  $('pickerError').hidden = true;
  $('pickerWarn').hidden = true;
  let data;
  try {
    const res = await fetch('/api/fs/list?path=' + encodeURIComponent(target || ''));
    data = await res.json();
  } catch {
    data = { ok: false, error: 'Could not reach Freebuff Host.' };
  }
  if (!data.ok) {
    list.textContent = '';
    list.appendChild(el('div', 'picker-empty', 'Cannot open this folder.'));
    showPickerError(data.error || 'Cannot open this folder.');
    $('pickerSelectBtn').disabled = true;
    $('pickerUpBtn').disabled = true;
    $('pickerHint').textContent = '';
    S.picker = null;
    return;
  }
  S.picker = data;
  $('pickerPathInput').value = data.path;
  $('pickerUpBtn').disabled = !data.parent;
  $('pickerHint').textContent = data.writable
    ? data.path === S.state.dataDir
      ? 'Current data folder'
      : 'Writable'
    : 'Read only — choose another folder';
  $('pickerSelectBtn').disabled = !data.writable;
  if (data.warning) {
    $('pickerWarn').hidden = false;
    $('pickerWarn').textContent = data.warning;
  }
  if (data.truncated) {
    $('pickerHint').textContent += ' · list cut off, type a path to go deeper';
  }
  list.textContent = '';
  if (!data.dirs.length) {
    list.appendChild(el('div', 'picker-empty', 'No subfolders here. Create one, or select this folder.'));
  }
  for (const dir of data.dirs) {
    const btn = el('button', 'dir-item');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.innerHTML = FOLDER_SVG;
    btn.appendChild(el('span', 'dir-name', dir.name));
    btn.appendChild(el('span', 'dir-path', dir.path));
    btn.addEventListener('click', () => loadPicker(dir.path));
    list.appendChild(btn);
  }
}

async function pickerMkdir() {
  if (!S.picker) return;
  const name = $('pickerNewName').value.trim();
  if (!name) {
    showPickerError('Type a name for the new folder.');
    return;
  }
  try {
    const { res, data } = await postJson('/api/fs/mkdir', { path: S.picker.path, name });
    if (!res.ok) {
      showPickerError(data.error || 'Could not create the folder.');
      return;
    }
    $('pickerNewName').value = '';
    await loadPicker(data.created);
  } catch {
    showPickerError('Could not reach Freebuff Host.');
  }
}

async function pickerSelect() {
  if (!S.picker) return;
  const btn = $('pickerSelectBtn');
  btn.disabled = true;
  try {
    const { res, data } = await postJson('/api/data-dir', { path: S.picker.path });
    if (!res.ok) {
      showPickerError(data.error || 'Could not use this folder.');
      btn.disabled = false;
      return;
    }
    if (data.state) {
      S.state = data.state;
    }
    closePicker();
    renderAll();
    toast('Data folder updated.', 'success');
  } catch {
    showPickerError('Could not reach Freebuff Host.');
    btn.disabled = false;
  }
}

// ---------- quit ----------
async function quitApp() {
  $('confirmModal').hidden = true;
  try {
    await fetch('/api/shutdown', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  } catch {
    // Server may already be gone.
  }
  if (es) {
    es.close();
    es = null;
  }
  $('stoppedOverlay').hidden = false;
}

// ---------- events ----------
function bind() {
  $('hostSwitch').addEventListener('click', toggleHost);
  $('vncSwitch').addEventListener('click', toggleVnc);
  $('openVncBtn').addEventListener('click', openVnc);
  $('vncReconnectBtn').addEventListener('click', () => {
    if (!S.state || !S.state.host.vncRunning) {
      toast('Turn VNC on first.', 'error');
      return;
    }
    loadVncFrame();
  });
  $('checkSetupBtn').addEventListener('click', () => doCheckSetup(false));
  $('runSetupBtn').addEventListener('click', runSetup);
  $('changeDataBtn').addEventListener('click', openPicker);
  $('quitBtn').addEventListener('click', () => {
    $('confirmModal').hidden = false;
  });
  $('confirmOkBtn').addEventListener('click', quitApp);
  $('clearBtn').addEventListener('click', () => {
    $('consoleLines').textContent = '';
    S.entriesCount = 0;
    $('consoleEmpty').hidden = false;
    $('consoleBody').scrollTop = 0;
  });

  $('cmdForm').addEventListener('submit', (event) => {
    event.preventDefault();
    submitCommand($('cmdInput').value);
  });
  $('cmdInput').addEventListener('input', updatePrompt);
  $('cmdInput').addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp') {
      if (!S.history.length) return;
      event.preventDefault();
      if (S.histIndex === -1) {
        S.histDraft = $('cmdInput').value;
        S.histIndex = S.history.length - 1;
      } else if (S.histIndex > 0) {
        S.histIndex -= 1;
      }
      $('cmdInput').value = S.history[S.histIndex];
      updatePrompt();
    } else if (event.key === 'ArrowDown') {
      if (S.histIndex === -1) return;
      event.preventDefault();
      if (S.histIndex < S.history.length - 1) {
        S.histIndex += 1;
        $('cmdInput').value = S.history[S.histIndex];
      } else {
        S.histIndex = -1;
        $('cmdInput').value = S.histDraft || '';
      }
      updatePrompt();
    }
  });

  // picker
  $('pickerGoBtn').addEventListener('click', () => loadPicker($('pickerPathInput').value.trim()));
  $('pickerPathInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      loadPicker($('pickerPathInput').value.trim());
    }
  });
  $('pickerUpBtn').addEventListener('click', () => {
    if (S.picker && S.picker.parent) loadPicker(S.picker.parent);
  });
  $('pickerMkdirBtn').addEventListener('click', pickerMkdir);
  $('pickerNewName').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      pickerMkdir();
    }
  });
  $('pickerSelectBtn').addEventListener('click', pickerSelect);

  // modal close buttons + Escape
  document.querySelectorAll('[data-close]').forEach((node) => {
    node.addEventListener('click', () => {
      const which = node.getAttribute('data-close');
      if (which === 'vnc') closeVncModal();
      else if (which === 'picker') closePicker();
      else if (which === 'confirm') $('confirmModal').hidden = true;
    });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!$('confirmModal').hidden) $('confirmModal').hidden = true;
    else if (!$('pickerModal').hidden) closePicker();
    else if (!$('vncModal').hidden) closeVncModal();
  });
}

bind();
connect();

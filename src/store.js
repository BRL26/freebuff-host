// Data folder handling: the pointer next to the app, settings, and folder layout.

import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_SUBDIRS,
  DEFAULT_DATA_DIR_NAME,
  POINTER_FILE_NAME
} from './constants.js';
import { ensureDir, readJsonSafe, writeJsonAtomic } from './util.js';

export function pointerFile(appDir) {
  return path.join(appDir, POINTER_FILE_NAME);
}

export function readPointer(appDir) {
  const data = readJsonSafe(pointerFile(appDir));
  if (data && typeof data.dataDir === 'string' && data.dataDir.trim()) {
    return path.resolve(data.dataDir.trim());
  }
  return null;
}

export function writePointer(appDir, dataDir) {
  try {
    writeJsonAtomic(pointerFile(appDir), { dataDir });
    return true;
  } catch {
    return false;
  }
}

export function defaultDataDir(platform) {
  // In the app the data folder lives on shared phone storage, not in app data.
  if (platform.appMode) return `/storage/emulated/0/${DEFAULT_DATA_DIR_NAME}`;
  return path.join(platform.home, DEFAULT_DATA_DIR_NAME);
}

// Last-resort folder when the preferred data folder cannot be used.
export function fallbackDataDir(platform) {
  return path.join(platform.home, DEFAULT_DATA_DIR_NAME);
}

export function testWritableDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.write-test-${process.pid}-${Date.now()}`);
  fs.writeFileSync(probe, 'ok');
  fs.unlinkSync(probe);
}

export class DataStore {
  constructor(dir) {
    this.dir = path.resolve(dir);
    this.settingsFile = path.join(this.dir, 'settings.json');
    this.settings = { vnc: true };
    this.ensure();
    this.load();
  }

  ensure() {
    for (const sub of ['', ...DATA_SUBDIRS]) {
      ensureDir(path.join(this.dir, sub));
    }
  }

  load() {
    const saved = readJsonSafe(this.settingsFile);
    if (saved && typeof saved === 'object') {
      this.settings = { ...this.settings, ...saved };
    }
    this.settings.vnc = this.settings.vnc !== false;
    if (!saved) this.save();
  }

  save() {
    writeJsonAtomic(this.settingsFile, this.settings);
  }

  setSetting(key, value) {
    this.settings[key] = value;
    this.save();
  }

  get logFile() {
    return path.join(this.dir, 'logs', 'host.log');
  }
}

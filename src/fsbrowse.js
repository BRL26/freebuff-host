// Folder browser helpers for choosing the data folder.

import fs from 'node:fs';
import path from 'node:path';
import { resolveUserPath } from './util.js';

const SHARED_STORAGE_RE = /^\/(storage|sdcard|mnt\/sdcard|mnt\/media_rw|mnt\/expand|mnt\/runtime)(\/|$)/;

export function sharedStorageWarning(p, { appMode = false } = {}) {
  // In the Android app, shared phone storage is the normal place for the data folder.
  if (appMode) return null;
  return SHARED_STORAGE_RE.test(p)
    ? 'This is shared phone storage. Freebuff needs normal Linux file permissions. Use a folder inside the Termux home folder instead.'
    : null;
}

export function listDirs(targetPath, { home = '', limit = 500, appMode = false } = {}) {
  const resolved = resolveUserPath(targetPath, home);
  if (!resolved) return { error: 'No folder given.' };
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch (err) {
    return { error: err.code === 'ENOENT' ? `Folder not found: ${resolved}` : `Cannot open ${resolved}: ${err.message}` };
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch (err) {
    return { error: err.message };
  }
  if (!stat.isDirectory()) return { error: `Not a folder: ${real}` };
  let entries = [];
  try {
    entries = fs.readdirSync(real, { withFileTypes: true });
  } catch (err) {
    return { error: `Cannot read ${real}: ${err.message}` };
  }
  const names = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(path.join(real, entry.name)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir) names.push(entry.name);
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  let writable = false;
  try {
    fs.accessSync(real, fs.constants.W_OK | fs.constants.X_OK);
    writable = true;
  } catch {
    writable = false;
  }
  const parent = path.dirname(real) === real ? null : path.dirname(real);
  return {
    path: real,
    parent,
    dirs: names.slice(0, limit).map((name) => ({ name, path: path.join(real, name) })),
    truncated: names.length > limit,
    writable,
    warning: sharedStorageWarning(real, { appMode })
  };
}

export function makeDir(parentPath, name, { home = '' } = {}) {
  const base = resolveUserPath(parentPath, home);
  const clean = String(name || '').trim();
  if (!/^[^/\0]+$/.test(clean) || clean === '.' || clean === '..') {
    return { error: 'Enter a folder name without slashes.' };
  }
  try {
    const created = path.join(fs.realpathSync(base), clean);
    fs.mkdirSync(created);
    return { path: created };
  } catch (err) {
    return { error: err.code === 'EEXIST' ? 'A folder with that name already exists.' : `Cannot create folder: ${err.message}` };
  }
}

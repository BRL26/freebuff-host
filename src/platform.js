// Detect where Freebuff Host runs: Android (Termux) or a regular Linux host.

import fs from 'node:fs';
import os from 'node:os';
import { isExecutable, whichSync } from './util.js';

const SU_CANDIDATES = [
  '/debug_ramdisk/su',
  '/sbin/su',
  '/system/bin/su',
  '/system/xbin/su',
  '/su/bin/su',
  '/magisk/.core/bin/su',
  '/data/adb/ksu/bin/su',
  '/data/adb/magisk/su'
];

export function findSu(env = process.env) {
  const fromPath = whichSync('su', env);
  if (fromPath) return fromPath;
  for (const candidate of SU_CANDIDATES) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function detectPlatform({ env = process.env, platform = process.platform, uid } = {}) {
  const home = env.HOME || os.homedir();
  const prefix = env.PREFIX || env.TERMUX__PREFIX || (platform === 'android' ? '/data/data/com.termux/files/usr' : '');

  let isAndroid;
  const force = env.FBH_FORCE_ANDROID;
  if (force === '1' || force === 'true') {
    isAndroid = true;
  } else if (force === '0' || force === 'false') {
    isAndroid = false;
  } else {
    isAndroid =
      platform === 'android' ||
      Boolean(env.TERMUX_VERSION) ||
      /com\.termux/.test(env.PREFIX || '') ||
      /com\.termux/.test(env.TERMUX__PREFIX || '') ||
      fs.existsSync('/data/data/com.termux/files/usr');
  }

  const realUid = uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  const isRoot = realUid === 0;
  const containerMode = isAndroid ? 'proot' : 'host';
  const androidSu = isAndroid ? findSu(env) : null;
  const sudoPath = !isRoot && !isAndroid ? whichSync('sudo', env) : null;

  return {
    isAndroid,
    containerMode,
    home,
    prefix,
    arch: process.arch,
    isRoot,
    androidSu,
    sudo: sudoPath
  };
}

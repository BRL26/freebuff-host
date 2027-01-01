// Shared constants for Freebuff Host.

export const APP_NAME = 'Freebuff Host';
export const APP_VERSION = '2.0.0';
// GitHub repository that holds the app releases (used by the update check).
export const RELEASE_REPO = 'BRL26/freebuff-host';

// Freebuff desktop build used by the tutorial.
export const FREEBUFF_VERSION = '0.0.212';
export const FREEBUFF_RELEASE = `freebuff-desktop-v${FREEBUFF_VERSION}`;
export const FREEBUFF_RELEASE_BASE = `https://github.com/CodebuffAI/codebuff-community/releases/download/${FREEBUFF_RELEASE}`;

// Official builds exist for amd64 and arm64.
export const FREEBUFF_DEB_NAMES = {
  x64: `Freebuff-${FREEBUFF_VERSION}-linux-amd64.deb`,
  arm64: `Freebuff-${FREEBUFF_VERSION}-linux-arm64.deb`
};

export function freebuffDebName(arch) {
  return FREEBUFF_DEB_NAMES[arch] || FREEBUFF_DEB_NAMES.arm64;
}

export function freebuffDebUrl(arch, name) {
  const file = name || freebuffDebName(arch);
  return `${FREEBUFF_RELEASE_BASE}/${file}`;
}

// Debian container managed by proot-distro (Android / Termux).
export const CONTAINER_NAME = 'debian';
export const CONTAINER_DATA_PATH = '/var/lib/freebuff-host-data';

// Virtual display and VNC defaults (same screen size as the tutorial).
export const DISPLAY_NUM = 1;
export const SCREEN_SPEC = '1280x800x24';
export const VNC_BASE_PORT = 5900;

// Paths inside the Linux environment.
export const FREEBUFF_BIN = '/opt/Freebuff/freebuff';
// POSIX state folder bound into the app's container (Electron profile and lock files).
export const APP_STATE_DIR = '/opt/freebuff-state';
export const FREEBUFF_DESKTOP = '/usr/share/applications/freebuff.desktop';

// Local app defaults.
export const DEFAULT_PORT = 8787;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_DATA_DIR_NAME = 'FreebuffHost';
export const POINTER_FILE_NAME = '.data-dir.json';

// Data folder layout.
export const DATA_SUBDIRS = ['logs', 'downloads', 'home', 'run'];

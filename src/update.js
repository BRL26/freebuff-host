// Update check against the latest GitHub release of the app repository.

import { APP_NAME, APP_VERSION, RELEASE_REPO } from './constants.js';

export function compareVersions(a, b) {
  const parse = (v) =>
    String(v ?? '')
      .trim()
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .map((part) => {
        const n = parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const left = parse(a);
  const right = parse(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

export async function checkForUpdate({
  current = APP_VERSION,
  repo = RELEASE_REPO,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, current, error: 'Update check is not available on this Node version.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `FreebuffHost/${current}`
      },
      signal: controller.signal
    });
    if (!res.ok) {
      return { ok: false, current, error: `GitHub answered with HTTP ${res.status}.` };
    }
    const data = await res.json();
    const tag = String(data.tag_name || data.name || '').trim();
    const latest = tag.replace(/^v/i, '');
    if (!latest) return { ok: false, current, error: 'The latest release has no version tag.' };
    const hasUpdate = compareVersions(latest, current) > 0;
    return {
      ok: true,
      current,
      latest,
      hasUpdate,
      url: typeof data.html_url === 'string' ? data.html_url : `https://github.com/${repo}/releases/latest`,
      name: typeof data.name === 'string' ? data.name : tag,
      publishedAt: data.published_at || null,
      app: APP_NAME
    };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return {
      ok: false,
      current,
      error: aborted ? 'The update check timed out.' : 'Could not reach GitHub to check for updates.'
    };
  } finally {
    clearTimeout(timer);
  }
}

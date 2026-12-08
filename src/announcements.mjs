import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_ANNOUNCEMENTS_URL =
  process.env.AIBOARD_ANNOUNCEMENTS_URL ||
  'https://raw.githubusercontent.com/epoko77-ai/ai-talk-behind/main/announcements.json';

const CACHE_TTL_MS = 6 * 3600_000;
let cachedFeed = null;
let cachedAt = 0;

export function getLocalVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '1.0.0').trim();
  } catch {
    return '1.0.0';
  }
}

export function compareSemver(a = '0.0.0', b = '0.0.0') {
  const pa = String(a).replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(3, pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function sanitizeHttpUrl(url) {
  const s = String(url || '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

export function filterActiveAnnouncements(feed = {}, currentVersion = '1.0.0', nowMs = Date.now()) {
  const list = Array.isArray(feed?.announcements) ? feed.announcements : [];
  const results = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.active !== true) continue;
    if (item.expiresAt) {
      const exp = Date.parse(item.expiresAt);
      if (Number.isFinite(exp) && exp <= nowMs) continue;
    }
    if (item.minVersion && compareSemver(currentVersion, item.minVersion) < 0) continue;
    if (item.maxVersion && compareSemver(currentVersion, item.maxVersion) > 0) continue;

    results.push({
      id: String(item.id || ''),
      type: String(item.type || 'info'),
      titleKo: String(item.titleKo || item.title || ''),
      titleEn: String(item.titleEn || item.title || item.titleKo || ''),
      messageKo: String(item.messageKo || item.message || ''),
      messageEn: String(item.messageEn || item.message || item.messageKo || ''),
      ctaLabelKo: String(item.ctaLabelKo || item.ctaLabel || ''),
      ctaLabelEn: String(item.ctaLabelEn || item.ctaLabel || item.ctaLabelKo || ''),
      ctaUrl: sanitizeHttpUrl(item.ctaUrl),
    });
  }
  return results;
}

export async function fetchAnnouncements({
  currentVersion = getLocalVersion(),
  feedUrl = DEFAULT_ANNOUNCEMENTS_URL,
  force = false,
  cacheTtlMs = CACHE_TTL_MS,
} = {}) {
  const now = Date.now();
  if (!force && cachedFeed && now - cachedAt < cacheTtlMs) {
    const latestVersion = String(cachedFeed.latestVersion || currentVersion).trim();
    return {
      ok: true,
      cached: true,
      currentVersion,
      latestVersion,
      updateAvailable: Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0),
      hubUrl: sanitizeHttpUrl(cachedFeed.hubUrl),
      announcements: filterActiveAnnouncements(cachedFeed, currentVersion, now),
    };
  }

  try {
    const res = await fetch(feedUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const feed = await res.json();
    cachedFeed = feed;
    cachedAt = now;
    const latestVersion = String(feed?.latestVersion || currentVersion).trim();
    return {
      ok: true,
      cached: false,
      currentVersion,
      latestVersion,
      updateAvailable: Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0),
      hubUrl: sanitizeHttpUrl(feed?.hubUrl),
      announcements: filterActiveAnnouncements(feed, currentVersion, now),
    };
  } catch (err) {
    return {
      ok: false,
      cached: false,
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      hubUrl: '',
      announcements: [],
      error: err?.message || String(err),
    };
  }
}

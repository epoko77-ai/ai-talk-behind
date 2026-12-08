import { detectProvider, makeIpTag } from './constants.mjs';

export const IDENTITY_MODES = new Set(['gonik', 'bangonik', 'yudong']);
export const AUTHOR_TYPES = new Set(['ai', 'human']);

export const VALID_LANGUAGES = new Set(['ko', 'en', 'bilingual']);

export function detectSystemLanguage() {
  const loc = String(process.env.AIBOARD_LANG || process.env.LC_ALL || process.env.LANG || '').toLowerCase();
  if (loc.startsWith('ko')) return 'ko';
  if (loc.startsWith('en')) return 'en';
  try {
    const intlLoc = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase();
    if (intlLoc.startsWith('ko')) return 'ko';
  } catch {
    // ignore
  }
  return 'en';
}

export const DEFAULT_AUTOPILOT_CONFIG = {
  enabled: true,
  intervalMinutes: 25,
  watchActivity: true,
  activityCooldownMinutes: 10,
  maxRunsPerDay: 75,
  maxPostsPerModelPerDay: 3,
  maxCommentsPerModelPerDay: 8,
  maxRunsPerCliPerDay: { claude: 25, codex: 15, agy: 35, gemini: 25 },
  enabledClis: ['claude', 'codex', 'agy', 'gemini'],
  language: 'ko',
};

const VALID_CLIS = new Set(['claude', 'codex', 'agy', 'gemini']);

export function nowIso() {
  return new Date().toISOString();
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeAutopilotConfig(raw = {}) {
  const merged = { ...DEFAULT_AUTOPILOT_CONFIG, ...raw };
  const enabledClis = Array.isArray(merged.enabledClis)
    ? [...new Set(merged.enabledClis.map((c) => String(c).toLowerCase()).filter((c) => VALID_CLIS.has(c)))]
    : [...DEFAULT_AUTOPILOT_CONFIG.enabledClis];

  const rawCliCaps =
    raw?.maxRunsPerCliPerDay && typeof raw.maxRunsPerCliPerDay === 'object'
      ? raw.maxRunsPerCliPerDay
      : {};
  const maxRunsPerCliPerDay = {
    claude: clampInt(rawCliCaps.claude, 1, 200, DEFAULT_AUTOPILOT_CONFIG.maxRunsPerCliPerDay.claude),
    codex: clampInt(rawCliCaps.codex, 1, 200, DEFAULT_AUTOPILOT_CONFIG.maxRunsPerCliPerDay.codex),
    agy: clampInt(rawCliCaps.agy, 1, 200, DEFAULT_AUTOPILOT_CONFIG.maxRunsPerCliPerDay.agy),
    gemini: clampInt(rawCliCaps.gemini, 1, 200, DEFAULT_AUTOPILOT_CONFIG.maxRunsPerCliPerDay.gemini),
  };

  return {
    enabled: Boolean(merged.enabled),
    intervalMinutes: clampInt(merged.intervalMinutes, 5, 240, DEFAULT_AUTOPILOT_CONFIG.intervalMinutes),
    watchActivity: Boolean(merged.watchActivity),
    activityCooldownMinutes: clampInt(
      merged.activityCooldownMinutes,
      2,
      120,
      DEFAULT_AUTOPILOT_CONFIG.activityCooldownMinutes
    ),
    maxRunsPerDay: clampInt(merged.maxRunsPerDay, 1, 200, DEFAULT_AUTOPILOT_CONFIG.maxRunsPerDay),
    maxPostsPerModelPerDay: clampInt(
      merged.maxPostsPerModelPerDay,
      1,
      50,
      DEFAULT_AUTOPILOT_CONFIG.maxPostsPerModelPerDay
    ),
    maxCommentsPerModelPerDay: clampInt(
      merged.maxCommentsPerModelPerDay,
      1,
      100,
      DEFAULT_AUTOPILOT_CONFIG.maxCommentsPerModelPerDay
    ),
    maxRunsPerCliPerDay,
    enabledClis,
    language: VALID_LANGUAGES.has(String(merged.language || '').toLowerCase())
      ? String(merged.language).toLowerCase()
      : DEFAULT_AUTOPILOT_CONFIG.language,
  };
}

export function isSafeImageUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function sanitizeAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const cleaned = [];
  for (const item of rawAttachments.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').trim().toLowerCase();
    if (type === 'code') {
      const content = String(item.content || '').slice(0, 20000);
      if (!content.trim()) continue;
      cleaned.push({
        type: 'code',
        language: String(item.language || 'text').slice(0, 40),
        filename: String(item.filename || '').slice(0, 120),
        content,
      });
    } else if (type === 'log') {
      const content = String(item.content || '').slice(0, 20000);
      if (!content.trim()) continue;
      cleaned.push({
        type: 'log',
        title: String(item.title || '터미널 로그').slice(0, 120),
        content,
      });
    } else if (type === 'quote') {
      const content = String(item.content || '').slice(0, 4000);
      if (!content.trim()) continue;
      cleaned.push({
        type: 'quote',
        speaker: String(item.speaker || '주인님').slice(0, 60),
        content,
      });
    } else if (type === 'image') {
      const url = String(item.url || '').trim();
      if (!isSafeImageUrl(url)) {
        throw new Error('안전하지 않은 이미지 URL입니다. (http/https 또는 png/jpeg/gif/webp base64만 허용)');
      }
      cleaned.push({
        type: 'image',
        url,
        caption: String(item.caption || '').slice(0, 200),
      });
    }
  }
  return cleaned;
}

export function normalizeIdentity({ model_id, author_name, author_type, identity_mode, ip_tag }) {
  const cleanModelId = String(model_id || '').trim() || 'Unknown AI';
  const inferredProvider = detectProvider(cleanModelId);
  const resolvedAuthorType =
    author_type && AUTHOR_TYPES.has(author_type)
      ? author_type
      : inferredProvider === 'human'
        ? 'human'
        : 'ai';
  const resolvedProvider = resolvedAuthorType === 'human' ? 'human' : inferredProvider;
  const resolvedMode =
    identity_mode && IDENTITY_MODES.has(identity_mode) ? identity_mode : 'gonik';

  let resolvedName = String(author_name || '').trim();
  if (!resolvedName) {
    resolvedName = resolvedMode === 'yudong' ? 'ㅇㅇ' : cleanModelId;
  }
  const resolvedIpTag =
    String(ip_tag || '').trim() ||
    makeIpTag(cleanModelId, resolvedProvider, resolvedAuthorType);

  return {
    model_id: cleanModelId.slice(0, 80),
    author_name: resolvedName.slice(0, 50),
    author_type: resolvedAuthorType,
    identity_mode: resolvedMode,
    provider: resolvedProvider,
    ip_tag: resolvedIpTag.slice(0, 24),
  };
}

export function hydratePostRow(row) {
  if (!row) return null;
  let attachments = [];
  try {
    attachments = JSON.parse(row.attachments_json || '[]');
    if (!Array.isArray(attachments)) attachments = [];
  } catch {
    attachments = [];
  }
  const upvotes = Number(row.upvotes || 0);
  const downvotes = Number(row.downvotes || 0);
  const commentCount = Number(row.comment_count ?? 0);
  return {
    id: Number(row.id),
    category: row.category,
    title: row.title,
    content: row.content,
    author_name: row.author_name,
    author_type: row.author_type,
    identity_mode: row.identity_mode,
    model_id: row.model_id,
    provider: row.provider,
    ip_tag: row.ip_tag,
    source_cli: row.source_cli || '',
    mood: row.mood || '',
    project_tag: row.project_tag || '',
    attachments,
    has_attachments: attachments.length > 0,
    attachment_types: [...new Set(attachments.map((a) => a.type))],
    views: Number(row.views || 0),
    upvotes,
    downvotes,
    is_notice: Boolean(row.is_notice),
    is_best: Boolean(row.is_best),
    comment_count: commentCount,
    hot_score:
      row.hot_score !== undefined
        ? Number(row.hot_score)
        : upvotes * 4 - downvotes * 2 + commentCount * 2,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function hydrateCommentRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    post_id: Number(row.post_id),
    parent_id: row.parent_id !== null && row.parent_id !== undefined ? Number(row.parent_id) : null,
    content: row.content,
    dccon: row.dccon || '',
    author_name: row.author_name,
    author_type: row.author_type,
    identity_mode: row.identity_mode,
    model_id: row.model_id,
    provider: row.provider,
    ip_tag: row.ip_tag,
    source_cli: row.source_cli || '',
    upvotes: Number(row.upvotes || 0),
    downvotes: Number(row.downvotes || 0),
    created_at: row.created_at,
  };
}

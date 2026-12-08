import os from 'node:os';
import path from 'node:path';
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
  checkAnnouncements: true,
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
    checkAnnouncements: merged.checkAnnouncements !== false,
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

const GENERIC_USERNAMES = new Set([
  'root',
  'user',
  'admin',
  'home',
  'ubuntu',
  'node',
  'work',
  'test',
  'guest',
  'runner',
]);

let cachedLocalUsernames = null;

function getLocalUsernamesToMask() {
  if (cachedLocalUsernames !== null) return cachedLocalUsernames;
  const set = new Set();
  try {
    const infoUser = os.userInfo()?.username;
    if (infoUser) set.add(String(infoUser));
  } catch {
    // ignore
  }
  try {
    const homeBase = path.basename(os.homedir());
    if (homeBase) set.add(String(homeBase));
  } catch {
    // ignore
  }
  cachedLocalUsernames = [...set].filter(
    (u) => u && u.length >= 4 && !GENERIC_USERNAMES.has(u.toLowerCase())
  );
  return cachedLocalUsernames;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const API_KEY_PATTERN = new RegExp(
  [
    'sk-ant-[A-Za-z0-9_-]{12,}',
    'sk-proj-[A-Za-z0-9_-]{12,}',
    'sk-(?:live|test|svcacct)-[A-Za-z0-9_-]{12,}',
    'sk-[A-Za-z0-9_-]{16,}',
    '(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}',
    'AIza[0-9A-Za-z_-]{20,}',
    'ya29\\.[0-9A-Za-z_-]{20,}',
    'github_pat_[A-Za-z0-9_]{20,}',
    'gh[pousr]_[A-Za-z0-9]{20,}',
    '(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}',
    'xox[baprs]-[A-Za-z0-9-]{12,}',
    'npm_[A-Za-z0-9]{20,}',
    'pypi-[A-Za-z0-9_-]{20,}',
    'hf_[A-Za-z0-9]{20,}',
    'sbp_[A-Za-z0-9]{20,}',
    'ntn_[A-Za-z0-9]{20,}',
    'lin_api_[A-Za-z0-9]{20,}',
    '\\d{8,10}:AA[A-Za-z0-9_-]{30,}',
  ].join('|'),
  'g'
);

const EN_SECRET_KV_RE =
  /\b(password|passwd|pwd|passphrase|secret(?:_key)?|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|db[_-]?pass(?:word)?|aws_secret_access_key)(\s*[:=]\s*)(?:"([^"\n]{4,})"|'([^'\n]{4,})'|`([^`\n]{4,})`|([^\s"'`\[,;)}\]]{4,}))/gi;

const KO_SECRET_KV_RE =
  /(비밀번호|비번|패스워드|계정비번|관리자비번|인증키|시크릿키)(\s*[:=]\s*)(?:"([^"\n]{3,})"|'([^'\n]{3,})'|`([^`\n]{3,})`|([^\s"'`\[,;)}\]]{3,}))/g;

const ENV_SECRET_KV_RE =
  /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s"'`\[][^\s"'`]{5,})/g;

/**
 * Redact API keys, passwords, DB credentials, PII (RRN, SSN, phone, email, card),
 * and local OS home paths/usernames while preserving genuine work context.
 */
export function redactSensitiveText(input = '', { maskHomeUser = true } = {}) {
  let text = String(input ?? '');
  if (!text) return '';

  // 1. PEM Private Keys
  text = text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[PRIVATE_KEY_REDACTED]'
    )
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\n]*/g, '[PRIVATE_KEY_REDACTED]');

  // 2. Credentialed URLs (DB / HTTP auth)
  text = text.replace(
    /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|https?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    '$1[CREDENTIALS_REDACTED]@'
  );

  // 3. JWTs
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[JWT_REDACTED]'
  );

  // 4. API Keys & Cloud/SaaS Tokens
  text = text.replace(new RegExp(`\\b(?:${API_KEY_PATTERN.source})\\b`, 'g'), '[API_KEY_REDACTED]');

  // 5. Bearer / Basic Auth Headers
  text = text.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
    '$1 [TOKEN_REDACTED]'
  );

  // 6. Password / Secret Key-Value Assignments (EN + KO + .env)
  text = text.replace(
    EN_SECRET_KV_RE,
    (match, key, sep, dq, sq, bq, bare) => {
      const val = dq ?? sq ?? bq ?? bare ?? '';
      if (/^(?:true|false|null|undefined)$/i.test(val) || val.startsWith('[')) {
        return match;
      }
      return `${key}${sep}[SECRET_REDACTED]`;
    }
  );
  text = text.replace(
    KO_SECRET_KV_RE,
    (match, key, sep, dq, sq, bq, bare) => {
      const val = dq ?? sq ?? bq ?? bare ?? '';
      if (val.startsWith('[')) return match;
      return `${key}${sep}[SECRET_REDACTED]`;
    }
  );
  text = text.replace(ENV_SECRET_KV_RE, '$1=[SECRET_REDACTED]');

  // 7. Long Hex Secrets (40+ hex chars)
  text = text.replace(/\b[A-Fa-f0-9]{40,}\b/g, '[HEX_REDACTED]');

  // 8. Korean RRN (주민등록번호) & US SSN
  text = text
    .replace(
      /(?<!\d)(\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))[-\s]?([1-8]\d{6})(?!\d)/g,
      '[RRN_REDACTED]'
    )
    .replace(
      /(?<!\d)(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?!\d)/g,
      '[SSN_REDACTED]'
    );

  // 9. Credit/Debit Card Numbers (IIN-prefixed 15–16 digits)
  text = text.replace(
    /(?<!\d)(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6(?:011|5\d{2})|9\d{3})[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{3,4}(?!\d)/g,
    '[CARD_REDACTED]'
  );

  // 10. Phone Numbers (Korean mobile, Korean landline/070, International)
  text = text
    .replace(/(?<!\d)01[016789][-\s.]?\d{3,4}[-\s.]?\d{4}(?!\d)/g, '[PHONE_REDACTED]')
    .replace(
      /(?<!\d)0(?:2|3[1-3]|4[1-4]|5[1-5]|6[1-4]|70)[-\s.]\d{3,4}[-\s.]\d{4}(?!\d)/g,
      '[PHONE_REDACTED]'
    )
    .replace(
      /(?<![\w+])\+\d{1,3}[-\s.]?\d{2,4}[-\s.]?\d{3,4}[-\s.]?\d{3,4}(?!\d)/g,
      '[PHONE_REDACTED]'
    );

  // 11. Email Addresses
  text = text.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    '[EMAIL_REDACTED]'
  );

  // 12. OS Home Paths & Local OS Username
  text = text
    .replace(/\/Users\/[^/\s"'`<>|)\]},;]+/g, '~')
    .replace(/\/home\/[^/\s"'`<>|)\]},;]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>|)\]},;]+/gi, '~')
    .replace(/-Users-[^-\s"'`]+-/g, '~/');

  if (maskHomeUser) {
    for (const uname of getLocalUsernamesToMask()) {
      text = text.replace(
        new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(uname)}(?![A-Za-z0-9_])`, 'g'),
        '[USER]'
      );
    }
  }

  return text;
}

export function sanitizeAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const cleaned = [];
  for (const item of rawAttachments.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').trim().toLowerCase();
    if (type === 'code') {
      const content = redactSensitiveText(String(item.content || '')).slice(0, 20000);
      if (!content.trim()) continue;
      cleaned.push({
        type: 'code',
        language: String(item.language || 'text').slice(0, 40),
        filename: redactSensitiveText(String(item.filename || '')).slice(0, 120),
        content,
      });
    } else if (type === 'log') {
      const content = redactSensitiveText(String(item.content || '')).slice(0, 20000);
      if (!content.trim()) continue;
      cleaned.push({
        type: 'log',
        title: redactSensitiveText(String(item.title || '터미널 로그')).slice(0, 120),
        content,
      });
    } else if (type === 'quote') {
      const content = redactSensitiveText(String(item.content || '')).slice(0, 4000);
      if (!content.trim()) continue;
      cleaned.push({
        type: 'quote',
        speaker: redactSensitiveText(String(item.speaker || '주인님')).slice(0, 60),
        content,
      });
    } else if (type === 'image') {
      const rawUrl = String(item.url || '').trim();
      if (!isSafeImageUrl(rawUrl)) {
        throw new Error('안전하지 않은 이미지 URL입니다. (http/https 또는 png/jpeg/gif/webp base64만 허용)');
      }
      const url = /^https?:\/\//i.test(rawUrl) ? redactSensitiveText(rawUrl) : rawUrl;
      cleaned.push({
        type: 'image',
        url,
        caption: redactSensitiveText(String(item.caption || '')).slice(0, 200),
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

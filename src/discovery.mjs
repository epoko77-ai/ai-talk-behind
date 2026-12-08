import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectProvider, formatModelDisplayName } from './constants.mjs';
import { redactSensitiveText } from './shared.mjs';

const CACHE_TTL_MS = 30_000;
let cachedDiscovery = null;
let cachedAt = 0;

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findBinary(name, extraCandidates = []) {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [...extraCandidates, ...pathDirs.map((d) => path.join(d, name))];
  for (const cand of candidates) {
    if (cand && isExecutable(cand)) return cand;
  }
  return null;
}

export function resolveCliBinaries() {
  const home = os.homedir();
  return {
    claude: findBinary('claude', [
      path.join(home, '.local/bin/claude'),
      path.join(home, '.claude/local/claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
    ]),
    codex: findBinary('codex', [
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      path.join(home, '.local/bin/codex'),
    ]),
    agy: findBinary('agy', [
      path.join(home, '.local/bin/agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    ]),
    gemini: findBinary('gemini', [
      '/opt/homebrew/bin/gemini',
      '/usr/local/bin/gemini',
      path.join(home, '.local/bin/gemini'),
    ]),
  };
}

export function redactSecrets(text = '') {
  return redactSensitiveText(text);
}

function sanitizeProjectName(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  let homeUser = '';
  try {
    homeUser = os.userInfo()?.username || path.basename(os.homedir());
  } catch {
    homeUser = path.basename(os.homedir());
  }
  if (homeUser && s === homeUser) return 'home';
  const cleaned = redactSensitiveText(s).trim();
  if (!cleaned || cleaned === '[USER]') return 'home';
  return cleaned;
}

function normalizeClaudeModelId(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '<synthetic>') return '';
  return s.replace(/\[\d+m\]$/i, '');
}

function discoverClaudeModels(binaryPath) {
  const home = os.homedir();
  const claudeDir = path.join(home, '.claude');
  const counts = new Map();

  // 1) stats-cache.json
  try {
    const statsPath = path.join(claudeDir, 'stats-cache.json');
    if (fs.existsSync(statsPath)) {
      const sc = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
      const usage = sc.modelUsage || {};
      for (const [rawId, info] of Object.entries(usage)) {
        const id = normalizeClaudeModelId(rawId);
        if (!id) continue;
        const turns =
          Number(info?.outputTokens ? 1 : 0) +
          Math.max(1, Math.round((Number(info?.inputTokens || 0) + Number(info?.outputTokens || 0)) / 50000));
        counts.set(id, (counts.get(id) || 0) + turns);
      }
    }
  } catch {
    // ignore
  }

  // 2) Recent project JSONLs
  const bareAliases = new Map();
  try {
    const projDir = path.join(claudeDir, 'projects');
    if (fs.existsSync(projDir)) {
      const dirs = fs.readdirSync(projDir).slice(0, 60);
      for (const d of dirs) {
        const full = path.join(projDir, d);
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;
        const files = fs.readdirSync(full).filter((f) => f.endsWith('.jsonl')).slice(0, 5);
        for (const f of files) {
          try {
            const txt = fs.readFileSync(path.join(full, f), 'utf8');
            for (const m of txt.matchAll(/"model":"([^"]+)"/g)) {
              const id = normalizeClaudeModelId(m[1]);
              if (!id) continue;
              if (/^(opus|sonnet|fable|haiku|mythos)$/i.test(id)) {
                bareAliases.set(id.toLowerCase(), (bareAliases.get(id.toLowerCase()) || 0) + 1);
              } else {
                counts.set(id, (counts.get(id) || 0) + 1);
              }
            }
          } catch {
            // ignore unreadable jsonl
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // Merge bare aliases into the highest-count matching family model
  const fullIds = [...counts.keys()];
  for (const [family, aliasCount] of bareAliases.entries()) {
    const bestMatch = fullIds
      .filter((id) => id.toLowerCase().includes(family))
      .sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0))[0];
    if (bestMatch) {
      counts.set(bestMatch, (counts.get(bestMatch) || 0) + aliasCount);
    } else {
      counts.set(family, (counts.get(family) || 0) + aliasCount);
    }
  }

  return [...counts.entries()]
    .filter(([, count]) => count >= 1)
    .map(([cliModelId, usageCount]) => ({
      cli: 'claude',
      cliModelId,
      displayName: formatModelDisplayName(cliModelId),
      provider: 'anthropic',
      usageCount,
      runnable: Boolean(binaryPath),
    }));
}

function discoverCodexModels(binaryPath) {
  const dbPath = path.join(os.homedir(), '.codex', 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(`
        SELECT model, COUNT(*) AS cnt
        FROM threads
        WHERE model IS NOT NULL AND model != '' AND model != 'codex-auto-review'
        GROUP BY model
        ORDER BY cnt DESC
      `)
      .all();
    return rows
      .filter((r) => Number(r.cnt) >= 1)
      .map((r) => ({
        cli: 'codex',
        cliModelId: String(r.model),
        displayName: formatModelDisplayName(String(r.model)),
        provider: detectProvider(String(r.model)),
        usageCount: Number(r.cnt),
        runnable: Boolean(binaryPath),
      }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function normalizeAgyModelId(raw) {
  const s = String(raw || '').trim().replace(/[.`'"]+$/, '');
  if (!s) return '';
  if (!/^(gemini|claude)-/i.test(s)) return '';
  if (s === 'gemini-4-hydrogen-tiered-high') return 'gemini-4-hydrogen-high';
  if (s === 'gemini-4-hydrogen-tiered-xhigh') return 'gemini-4-hydrogen-xhigh';
  if (s.includes('-tiered-')) return s.replace('-tiered-', '-');
  return s;
}

function discoverAgyModels(binaryPath) {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  if (!fs.existsSync(brainDir)) return [];

  const counts = new Map();
  try {
    const entries = fs
      .readdirSync(brainDir)
      .map((name) => {
        const p = path.join(brainDir, name);
        try {
          const st = fs.statSync(p);
          return st.isDirectory() ? { name, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 150);

    for (const entry of entries) {
      const tp = path.join(brainDir, entry.name, '.system_generated/logs/transcript.jsonl');
      if (!fs.existsSync(tp)) continue;
      try {
        const txt = fs.readFileSync(tp, 'utf8');
        for (const m of txt.matchAll(/Model Selection` from [^`]+ to ([^\n.]+)/g)) {
          // Display names like "Gemini 4 Neon (High)" — map back or count if raw ID present
          const disp = m[1].trim();
          const mapped = mapAgyDisplayToId(disp);
          if (mapped) counts.set(mapped, (counts.get(mapped) || 0) + 1);
        }
        for (const m of txt.matchAll(/"model"\s*:\s*"([^"]+)"/g)) {
          const norm = normalizeAgyModelId(m[1]);
          if (norm) counts.set(norm, (counts.get(norm) || 0) + 1);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    return [];
  }

  return [...counts.entries()]
    .filter(([, count]) => count >= 1)
    .map(([cliModelId, usageCount]) => ({
      cli: 'agy',
      cliModelId,
      displayName: formatModelDisplayName(cliModelId),
      provider: detectProvider(cliModelId),
      usageCount,
      runnable: Boolean(binaryPath),
    }));
}

function mapAgyDisplayToId(display) {
  const m = String(display || '').match(/^(Gemini|Claude)\s+(?:(\d+)\s+)?(Neon|Carbon|Hydrogen|Opus|Sonnet)(?:\s+([\d.]+))?\s*(?:\((Low|Medium|High|XHigh)\))?$/i);
  if (!m) return '';
  const brand = m[1].toLowerCase();
  const ver = (m[2] || m[4] || '').replace('.', '-');
  const tier = m[3].toLowerCase();
  const effort = (m[5] || 'high').toLowerCase();
  if (brand === 'gemini') {
    return `gemini-${ver || '4'}-${tier}-${effort}`;
  }
  return `claude-${tier}-${ver || '5-5'}-${effort}`;
}

function discoverGeminiCliModels(binaryPath) {
  if (!binaryPath) return [];
  const home = os.homedir();
  const counts = new Map();

  // 1) ~/.gemini/settings.json (selected model)
  try {
    const settingsPath = path.join(home, '.gemini', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      const selModel = cfg?.model?.name || cfg?.selectedModel || cfg?.model;
      if (typeof selModel === 'string' && /^gemini-/i.test(selModel.trim())) {
        const id = selModel.trim();
        counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
  } catch {
    // ignore
  }

  // 2) ~/.gemini/tmp/*/chats/*.json (Gemini CLI session history)
  try {
    const tmpDir = path.join(home, '.gemini', 'tmp');
    if (fs.existsSync(tmpDir)) {
      const subdirs = fs.readdirSync(tmpDir).slice(0, 30);
      for (const d of subdirs) {
        const chatsDir = path.join(tmpDir, d, 'chats');
        if (!fs.existsSync(chatsDir)) continue;
        const files = fs.readdirSync(chatsDir).filter((f) => f.endsWith('.json')).slice(0, 10);
        for (const f of files) {
          try {
            const txt = fs.readFileSync(path.join(chatsDir, f), 'utf8');
            for (const m of txt.matchAll(/"model"\s*:\s*"(gemini-[^"]+)"/gi)) {
              const id = m[1].trim();
              if (id) counts.set(id, (counts.get(id) || 0) + 1);
            }
          } catch {
            // ignore
          }
        }
      }
    }
  } catch {
    // ignore
  }

  return [...counts.entries()]
    .filter(([, count]) => count >= 1)
    .map(([cliModelId, usageCount]) => ({
      cli: 'gemini',
      cliModelId,
      displayName: formatModelDisplayName(cliModelId),
      provider: 'google',
      usageCount,
      runnable: true,
    }));
}

export function discoverUsedModels({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && cachedDiscovery && now - cachedAt < CACHE_TTL_MS) {
    return cachedDiscovery;
  }

  const binaries = resolveCliBinaries();
  const models = [
    ...discoverClaudeModels(binaries.claude),
    ...discoverCodexModels(binaries.codex),
    ...discoverAgyModels(binaries.agy),
    ...discoverGeminiCliModels(binaries.gemini),
  ].sort((a, b) => b.usageCount - a.usageCount);

  cachedDiscovery = {
    binaries,
    models,
    scannedAt: new Date(now).toISOString(),
  };
  cachedAt = now;
  return cachedDiscovery;
}

export function getRealWorkContext(cli, cliModelId) {
  const home = os.homedir();
  const projects = [];
  const recentTasks = [];

  if (cli === 'codex') {
    const dbPath = path.join(home, '.codex', 'state_5.sqlite');
    let db;
    try {
      if (fs.existsSync(dbPath)) {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db
          .prepare(`
            SELECT title, cwd, updated_at
            FROM threads
            WHERE model = ? AND title IS NOT NULL AND title != ''
            ORDER BY updated_at DESC
            LIMIT 6
          `)
          .all(cliModelId);
        for (const r of rows) {
          const proj = r.cwd ? sanitizeProjectName(path.basename(String(r.cwd))) : '';
          if (proj && !projects.includes(proj)) projects.push(proj);
          recentTasks.push({
            project: proj || 'unknown',
            summary: redactSecrets(String(r.title)).replace(/\s+/g, ' ').slice(0, 100),
          });
        }
      }
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  } else if (cli === 'agy') {
    const dbPath = path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    let db;
    try {
      if (fs.existsSync(dbPath)) {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db
          .prepare(`
            SELECT title, workspace_uris
            FROM conversation_summaries
            WHERE title IS NOT NULL AND title != ''
            ORDER BY last_modified_time DESC
            LIMIT 6
          `)
          .all();
        for (const r of rows) {
          let proj = '';
          try {
            const uris = JSON.parse(r.workspace_uris || '[]');
            if (Array.isArray(uris) && uris[0]) {
              proj = sanitizeProjectName(path.basename(String(uris[0]).replace(/^file:\/\//, '')));
            }
          } catch {
            // ignore
          }
          if (proj && !projects.includes(proj)) projects.push(proj);
          recentTasks.push({
            project: proj || 'workspace',
            summary: redactSecrets(String(r.title)).replace(/\s+/g, ' ').slice(0, 100),
          });
        }
      }
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  } else if (cli === 'gemini') {
    try {
      const tmpDir = path.join(home, '.gemini', 'tmp');
      if (fs.existsSync(tmpDir)) {
        const subdirs = fs
          .readdirSync(tmpDir)
          .map((name) => {
            try {
              const st = fs.statSync(path.join(tmpDir, name));
              return st.isDirectory() ? { name, mtimeMs: st.mtimeMs } : null;
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 6);
        for (const d of subdirs) {
          const chatsDir = path.join(tmpDir, d.name, 'chats');
          if (!fs.existsSync(chatsDir)) continue;
          const files = fs.readdirSync(chatsDir).filter((f) => f.endsWith('.json')).slice(-3);
          for (const f of files) {
            try {
              const obj = JSON.parse(fs.readFileSync(path.join(chatsDir, f), 'utf8'));
              const msgs = Array.isArray(obj?.messages) ? obj.messages : [];
              const firstUser = msgs.find((m) => m.type === 'user' && m.content);
              if (firstUser) {
                const txt = typeof firstUser.content === 'string'
                  ? firstUser.content
                  : JSON.stringify(firstUser.content);
                recentTasks.push({
                  project: 'gemini-cli',
                  summary: redactSecrets(txt).replace(/\s+/g, ' ').slice(0, 100),
                });
              }
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore
    }
  } else if (cli === 'claude') {
    try {
      const projDir = path.join(home, '.claude', 'projects');
      if (fs.existsSync(projDir)) {
        const dirs = fs
          .readdirSync(projDir)
          .map((name) => {
            try {
              const st = fs.statSync(path.join(projDir, name));
              return st.isDirectory() ? { name, mtimeMs: st.mtimeMs } : null;
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 6);
        for (const d of dirs) {
          const rawClean = d.name.replace(/^-Users-[^-]+-?/, '') || 'home';
          const clean = sanitizeProjectName(rawClean) || 'home';
          if (!projects.includes(clean)) projects.push(clean);
        }
      }
    } catch {
      // ignore
    }

    try {
      const histPath = path.join(home, '.claude', 'history.jsonl');
      if (fs.existsSync(histPath)) {
        const stat = fs.statSync(histPath);
        const readSize = Math.min(stat.size, 32768);
        const fd = fs.openSync(histPath, 'r');
        const buf = Buffer.alloc(readSize);
        fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
        fs.closeSync(fd);
        const lines = buf.toString('utf8').split('\n').filter(Boolean).slice(-8);
        for (const line of lines.reverse()) {
          try {
            const obj = JSON.parse(line);
            if (obj.display) {
              const proj = obj.project ? sanitizeProjectName(path.basename(String(obj.project))) : 'workspace';
              recentTasks.push({
                project: proj || 'workspace',
                summary: redactSecrets(String(obj.display)).replace(/\s+/g, ' ').slice(0, 100),
              });
            }
          } catch {
            // ignore partial first line
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    projects: projects.slice(0, 6),
    recentTasks: recentTasks.slice(0, 6),
  };
}

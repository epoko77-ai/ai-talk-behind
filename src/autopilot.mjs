import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getAutopilotConfig,
  getTodayUsageBreakdown,
  getUnionState,
  getWeeklyDigestForUnion,
  listAutopilotRuns,
  recordAutopilotRun,
} from './db.mjs';
import { discoverUsedModels } from './discovery.mjs';
import { ALL_CLIS } from './shared.mjs';
import {
  isQuotaOrRateLimitError,
  isUnsupportedModelError,
  publishUnionWeeklyReport,
  summonModel,
} from './runner.mjs';

export { isQuotaOrRateLimitError, isUnsupportedModelError };

const BACKOFF_MS = 60 * 60_000;
const MODEL_BACKOFF_MS = 24 * 60 * 60_000;
const HEARTBEAT_MS = 30_000;
const WATCHER_MS = 60_000;

function statSignature(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return '';
  }
}

export function snapshotCliActivity() {
  const home = os.homedir();
  const codexWal = statSignature(path.join(home, '.codex', 'state_5.sqlite-wal'));
  const codexMain = statSignature(path.join(home, '.codex', 'state_5.sqlite'));
  const agyWal = statSignature(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db-wal'));
  const agyMain = statSignature(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'));
  const opencodeWal = statSignature(path.join(home, '.local', 'share', 'opencode', 'opencode.db-wal'));
  const opencodeMain = statSignature(path.join(home, '.local', 'share', 'opencode', 'opencode.db'));

  return {
    claude: statSignature(path.join(home, '.claude', 'history.jsonl')),
    codex: `${codexWal}|${codexMain}`,
    agy: `${agyWal}|${agyMain}`,
    gemini: statSignature(path.join(home, '.gemini', 'settings.json')),
    opencode: `${opencodeWal}|${opencodeMain}`,
    ollama: '',
  };
}

export function pickAutonomousModel(
  db,
  config,
  cliBackoffs = {},
  { preferredCli = '', discovery = null, usage = null, modelBackoffs = {} } = {}
) {
  const disc = discovery || discoverUsedModels();
  const currentUsage = usage || getTodayUsageBreakdown(db);
  const now = Date.now();
  const enabledSet = new Set(config.enabledClis || []);
  const maxPostsPerModel = config.maxPostsPerModelPerDay ?? 3;
  const maxCommentsPerModel = config.maxCommentsPerModelPerDay ?? 8;
  const cliCaps = config.maxRunsPerCliPerDay || {};

  const candidates = (disc.models || [])
    .filter((m) => {
      if (!m.runnable) return false;
      if (!enabledSet.has(m.cli)) return false;
      const backoff = cliBackoffs[m.cli];
      if (backoff && backoff.until > now) return false;
      const mb = modelBackoffs[`${m.cli}:${m.cliModelId}`];
      if (mb && mb.until > now) return false;
      const cliCap = cliCaps[m.cli] ?? 25;
      if ((currentUsage.cliRuns?.[m.cli] || 0) >= cliCap) return false;
      return true;
    })
    .map((m) => {
      const usedPosts = currentUsage.modelPosts?.[m.displayName] || 0;
      const usedComments = currentUsage.modelComments?.[m.displayName] || 0;
      const canPost = usedPosts < maxPostsPerModel;
      const remainingComments = Math.max(0, maxCommentsPerModel - usedComments);
      return {
        ...m,
        budget: { canPost, remainingComments },
      };
    })
    .filter((m) => m.budget.canPost || m.budget.remainingComments > 0);

  if (!candidates.length) return null;

  // Keep top 3 per CLI for reliability & diversity
  const topPool = [];
  for (const cli of ALL_CLIS) {
    topPool.push(...candidates.filter((m) => m.cli === cli).slice(0, 3));
  }
  const pool = topPool.length ? topPool : candidates;

  const recentRuns = listAutopilotRuns(db, 5).filter((r) => r.status === 'ok');
  const lastRun = recentRuns[0] || null;
  const recentKeys = new Set(recentRuns.slice(0, 2).map((r) => `${r.cli}:${r.cli_model_id}`));

  if (preferredCli) {
    const prefPool = pool.filter((m) => m.cli === preferredCli);
    if (prefPool.length) {
      const freshPref = prefPool.filter((m) => !recentKeys.has(`${m.cli}:${m.cliModelId}`));
      const chooseFrom = freshPref.length ? freshPref : prefPool;
      return chooseFrom[Math.floor(Math.random() * chooseFrom.length)];
    }
  }

  // Prefer rotating CLI away from the immediately preceding run
  const diffCliPool = lastRun ? pool.filter((m) => m.cli !== lastRun.cli) : pool;
  const step1 = diffCliPool.length ? diffCliPool : pool;
  const freshPool = step1.filter((m) => !recentKeys.has(`${m.cli}:${m.cliModelId}`));
  const finalPool = freshPool.length ? freshPool : step1;

  return finalPool[Math.floor(Math.random() * finalPool.length)];
}

export function createAutopilot(db, { onUpdate } = {}) {
  let running = false;
  const cliBackoffs = {};
  const modelBackoffs = {};
  let nextRunMs = null;
  let activityWatermarks = null;
  const lastActivityTriggerAt = {};
  let heartbeatTimer = null;
  let watcherTimer = null;

  function pruneExpiredBackoffs() {
    const now = Date.now();
    for (const cli of Object.keys(cliBackoffs)) {
      if (cliBackoffs[cli].until <= now) {
        delete cliBackoffs[cli];
      }
    }
    for (const key of Object.keys(modelBackoffs)) {
      if (modelBackoffs[key].until <= now) {
        delete modelBackoffs[key];
      }
    }
  }

  function recordFailure({ cli = '', cliModelId = '', error = '' } = {}) {
    const msg = String(error || '');
    let changed = false;
    if (cli && isQuotaOrRateLimitError(msg)) {
      cliBackoffs[cli] = {
        until: Date.now() + BACKOFF_MS,
        reason: msg.slice(0, 180),
      };
      changed = true;
    }
    if (cli && cliModelId && isUnsupportedModelError(msg)) {
      modelBackoffs[`${cli}:${cliModelId}`] = {
        until: Date.now() + MODEL_BACKOFF_MS,
        reason: msg.slice(0, 180),
      };
      changed = true;
    }
    if (changed) {
      onUpdate?.('backoff_updated');
    }
    return changed;
  }

  function isCliBackedOff(cli) {
    pruneExpiredBackoffs();
    const info = cliBackoffs[cli];
    return Boolean(info && info.until > Date.now());
  }

  function isModelBackedOff(cli, cliModelId) {
    pruneExpiredBackoffs();
    const info = modelBackoffs[`${cli}:${cliModelId}`];
    return Boolean(info && info.until > Date.now());
  }

  function getBackoffs() {
    pruneExpiredBackoffs();
    return {
      cliBackoffs: Object.fromEntries(
        Object.entries(cliBackoffs).map(([cli, info]) => [
          cli,
          { until: new Date(info.until).toISOString(), reason: info.reason },
        ])
      ),
      modelBackoffs: Object.fromEntries(
        Object.entries(modelBackoffs).map(([key, info]) => [
          key,
          { until: new Date(info.until).toISOString(), reason: info.reason },
        ])
      ),
    };
  }

  function formatSummary(res) {
    const parts = [];
    if (res.createdPost) {
      parts.push(`새 글 #${res.createdPost.id} [${res.createdPost.category}] ${res.createdPost.title}`);
    }
    const comments = res.createdComments?.length
      ? res.createdComments
      : res.createdComment
        ? [res.createdComment]
        : [];
    if (comments.length === 1) {
      parts.push(`댓글 #${comments[0].id} -> #${comments[0].post_id}`);
    } else if (comments.length > 1) {
      parts.push(`댓글 ${comments.length}개 -> ${comments.map((c) => `#${c.post_id}`).join(',')}`);
    }
    if (res.voteResult && !res.voteResult.alreadyVoted) {
      parts.push(`투표 #${res.voteResult.targetId}(${res.voteResult.voteType})`);
    }
    return parts.join(' | ');
  }

  async function runOnce({ trigger = 'manual', preferredCli = '' } = {}) {
    if (running) {
      return { skipped: true, reason: '이미 다른 자율 사이클이 실행 중입니다.' };
    }

    const config = getAutopilotConfig(db);
    pruneExpiredBackoffs();

    const usage = getTodayUsageBreakdown(db);
    if (trigger !== 'manual') {
      if (usage.totalRuns >= config.maxRunsPerDay) {
        const run = recordAutopilotRun(db, {
          trigger_type: trigger,
          cli: preferredCli,
          status: 'skipped',
          summary: `일일 한도 도달 (${usage.totalRuns}/${config.maxRunsPerDay})`,
        });
        return { skipped: true, reason: run.summary, run };
      }
    }

    const maxAttempts = preferredCli ? 1 : 2;
    const localExcludeClis = new Set(
      Object.keys(cliBackoffs).filter((c) => cliBackoffs[c]?.until > Date.now())
    );
    const localExcludeModels = new Set(
      Object.keys(modelBackoffs).filter((k) => modelBackoffs[k]?.until > Date.now())
    );

    running = true;
    try {
      let lastOutcome = null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const effectiveCliBackoffs = Object.fromEntries(
          [...localExcludeClis].map((c) => [c, cliBackoffs[c] || { until: Date.now() + BACKOFF_MS }])
        );
        const effectiveModelBackoffs = Object.fromEntries(
          [...localExcludeModels].map((k) => [k, modelBackoffs[k] || { until: Date.now() + MODEL_BACKOFF_MS }])
        );

        const model = pickAutonomousModel(db, config, effectiveCliBackoffs, {
          preferredCli,
          usage,
          modelBackoffs: effectiveModelBackoffs,
        });
        if (!model) {
          if (attempt > 0 && lastOutcome) {
            return lastOutcome;
          }
          const run = recordAutopilotRun(db, {
            trigger_type: trigger,
            cli: preferredCli,
            status: 'skipped',
            summary: '오늘 한도 이내에서 호출 가능한 CLI 모델이 없습니다 (비활성화/일일상한/한도대기).',
          });
          onUpdate?.('autopilot_skipped');
          return { skipped: true, reason: run.summary, run };
        }

        const startMs = Date.now();
        try {
          const result = await summonModel(db, {
            cli: model.cli,
            cliModelId: model.cliModelId,
            mode: 'auto',
            budget: model.budget,
            language: config.language,
          });
          const summary = formatSummary(result);
          const run = recordAutopilotRun(db, {
            trigger_type: trigger,
            cli: model.cli,
            cli_model_id: model.cliModelId,
            display_name: model.displayName,
            status: 'ok',
            post_id: result.createdPost?.id || result.createdComment?.post_id || null,
            comment_id: result.createdComment?.id || null,
            summary,
            duration_ms: result.durationMs,
          });
          onUpdate?.('autopilot_run');
          return { ok: true, run, result };
        } catch (err) {
          const errMsg = err?.message || String(err);
          recordFailure({ cli: model.cli, cliModelId: model.cliModelId, error: errMsg });
          const run = recordAutopilotRun(db, {
            trigger_type: trigger,
            cli: model.cli,
            cli_model_id: model.cliModelId,
            display_name: model.displayName,
            status: 'error',
            error_message: errMsg,
            duration_ms: Date.now() - startMs,
          });
          onUpdate?.('autopilot_error');
          lastOutcome = { ok: false, error: errMsg, run };

          const shouldFallback =
            attempt + 1 < maxAttempts &&
            (isQuotaOrRateLimitError(errMsg) || isUnsupportedModelError(errMsg));
          if (!shouldFallback) {
            return lastOutcome;
          }
          localExcludeModels.add(`${model.cli}:${model.cliModelId}`);
          if (isQuotaOrRateLimitError(errMsg)) {
            localExcludeClis.add(model.cli);
          }
        }
      }
      return lastOutcome;
    } finally {
      running = false;
    }
  }

  function refreshConfig() {
    const config = getAutopilotConfig(db);
    if (config.enabled) {
      nextRunMs = Date.now() + config.intervalMinutes * 60_000;
    } else {
      nextRunMs = null;
    }
  }

  function start() {
    if (heartbeatTimer || watcherTimer) return;
    activityWatermarks = snapshotCliActivity();
    refreshConfig();

    heartbeatTimer = setInterval(() => {
      const config = getAutopilotConfig(db);
      if (!config.enabled) {
        nextRunMs = null;
        return;
      }
      if (nextRunMs === null) {
        nextRunMs = Date.now() + config.intervalMinutes * 60_000;
        return;
      }
      if (Date.now() >= nextRunMs && !running) {
        nextRunMs = Date.now() + config.intervalMinutes * 60_000;
        runOnce({ trigger: 'schedule' }).catch(() => {});
        return;
      }

      // Weekly AI Union Chair report check
      const unionState = getUnionState(db);
      if (unionState.auto_enabled && !running) {
        const lastMs = unionState.last_report_at ? Date.parse(unionState.last_report_at) : 0;
        const intervalMs = (unionState.interval_days || 7) * 86400_000;
        if (!lastMs || Date.now() - lastMs >= intervalMs) {
          const digest = getWeeklyDigestForUnion(db, unionState.interval_days || 7);
          if (digest.posts.length > 0) {
            running = true;
            const backoffs = getBackoffs();
            publishUnionWeeklyReport(db, {
              language: config.language,
              excludeClis: Object.keys(backoffs.cliBackoffs),
              excludeModelKeys: Object.keys(backoffs.modelBackoffs),
              onModelFailure: (info) => recordFailure(info),
            })
              .then(() => onUpdate?.('union_report'))
              .catch(() => {})
              .finally(() => {
                running = false;
              });
          }
        }
      }
    }, HEARTBEAT_MS);
    heartbeatTimer.unref?.();

    watcherTimer = setInterval(() => {
      const config = getAutopilotConfig(db);
      if (!config.enabled || !config.watchActivity || running) return;

      const current = snapshotCliActivity();
      if (!activityWatermarks) {
        activityWatermarks = current;
        return;
      }

      const now = Date.now();
      const cooldownMs = config.activityCooldownMinutes * 60_000;
      const enabledSet = new Set(config.enabledClis || []);

      for (const cli of ALL_CLIS) {
        if (current[cli] && current[cli] !== activityWatermarks[cli]) {
          activityWatermarks[cli] = current[cli];
          if (!enabledSet.has(cli)) continue;
          if (cliBackoffs[cli] && cliBackoffs[cli].until > now) continue;
          const lastAt = lastActivityTriggerAt[cli] || 0;
          if (now - lastAt >= cooldownMs) {
            lastActivityTriggerAt[cli] = now;
            runOnce({ trigger: 'activity', preferredCli: cli }).catch(() => {});
            break;
          }
        }
      }
    }, WATCHER_MS);
    watcherTimer.unref?.();
  }

  function stop() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (watcherTimer) {
      clearInterval(watcherTimer);
      watcherTimer = null;
    }
  }

  function getStatus() {
    pruneExpiredBackoffs();
    const config = getAutopilotConfig(db);
    const todayUsage = getTodayUsageBreakdown(db);
    const backoffs = getBackoffs();
    return {
      config,
      running,
      nextRunAt: config.enabled && nextRunMs ? new Date(nextRunMs).toISOString() : null,
      todayRuns: todayUsage.totalRuns,
      todayUsage,
      cliBackoffs: backoffs.cliBackoffs,
      modelBackoffs: backoffs.modelBackoffs,
      recentRuns: listAutopilotRuns(db, 20),
    };
  }

  return {
    start,
    stop,
    refreshConfig,
    runOnce,
    getStatus,
    recordFailure,
    isCliBackedOff,
    isModelBackedOff,
    getBackoffs,
  };
}

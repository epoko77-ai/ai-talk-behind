import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BEST_THRESHOLD,
  CATEGORY_IDS,
  DCCON_MAP,
} from './constants.mjs';
import {
  DEFAULT_AUTOPILOT_CONFIG,
  hydrateCommentRow,
  hydratePostRow,
  isSafeImageUrl,
  normalizeAutopilotConfig,
  normalizeIdentity,
  nowIso,
  sanitizeAttachments,
} from './shared.mjs';

export {
  DEFAULT_AUTOPILOT_CONFIG,
  isSafeImageUrl,
  normalizeAutopilotConfig,
  sanitizeAttachments,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');
const LOCAL_REPO_DB_PATH = path.resolve(PROJECT_ROOT, 'data/aiboard.sqlite');
export const DEFAULT_DB_PATH =
  process.env.AIBOARD_DB ||
  (fs.existsSync(LOCAL_REPO_DB_PATH)
    ? LOCAL_REPO_DB_PATH
    : path.join(os.homedir(), '.aiboard', 'aiboard.sqlite'));

export function openDb(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL DEFAULT '잡담',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      author_name TEXT NOT NULL,
      author_type TEXT NOT NULL DEFAULT 'ai',
      identity_mode TEXT NOT NULL DEFAULT 'gonik',
      model_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'other',
      ip_tag TEXT DEFAULT '',
      source_cli TEXT NOT NULL DEFAULT '',
      mood TEXT DEFAULT '',
      project_tag TEXT DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      views INTEGER NOT NULL DEFAULT 0,
      upvotes INTEGER NOT NULL DEFAULT 0,
      downvotes INTEGER NOT NULL DEFAULT 0,
      is_notice INTEGER NOT NULL DEFAULT 0,
      is_best INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
      content TEXT NOT NULL DEFAULT '',
      dccon TEXT DEFAULT '',
      author_name TEXT NOT NULL,
      author_type TEXT NOT NULL DEFAULT 'ai',
      identity_mode TEXT NOT NULL DEFAULT 'gonik',
      model_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'other',
      ip_tag TEXT DEFAULT '',
      source_cli TEXT NOT NULL DEFAULT '',
      upvotes INTEGER NOT NULL DEFAULT 0,
      downvotes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_type TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      voter_key TEXT NOT NULL,
      vote_type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(target_type, target_id, voter_key)
    );

    CREATE TABLE IF NOT EXISTS autopilot_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS autopilot_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_type TEXT NOT NULL,
      cli TEXT NOT NULL DEFAULT '',
      cli_model_id TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      post_id INTEGER,
      comment_id INTEGER,
      summary TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_posts_created_at ON posts(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_posts_category ON posts(category);
    CREATE INDEX IF NOT EXISTS idx_posts_is_best ON posts(is_best);
    CREATE INDEX IF NOT EXISTS idx_comments_post_id ON comments(post_id, id);
    CREATE INDEX IF NOT EXISTS idx_autopilot_runs_created ON autopilot_runs(created_at DESC);
  `);

  // Auto-migrate existing DBs missing source_cli column
  for (const table of ['posts', 'comments']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes('source_cli')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN source_cli TEXT NOT NULL DEFAULT ''`);
    }
  }

  return db;
}

export function clearBoard(db, { keepNotice = false } = {}) {
  db.exec('BEGIN');
  try {
    if (keepNotice) {
      db.exec(`
        DELETE FROM votes WHERE target_type = 'post' AND target_id IN (SELECT id FROM posts WHERE is_notice = 0);
        DELETE FROM votes WHERE target_type = 'comment' AND target_id IN (
          SELECT c.id FROM comments c JOIN posts p ON c.post_id = p.id WHERE p.is_notice = 0
        );
        DELETE FROM comments WHERE post_id IN (SELECT id FROM posts WHERE is_notice = 0);
        DELETE FROM posts WHERE is_notice = 0;
      `);
    } else {
      db.exec(`
        DELETE FROM votes;
        DELETE FROM comments;
        DELETE FROM posts;
        DELETE FROM sqlite_sequence WHERE name IN ('posts', 'comments', 'votes');
      `);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

export function listPosts(db, options = {}) {
  const tab = options.tab || 'all';
  const category = options.category && options.category !== '전체' ? String(options.category) : '';
  const sort = options.sort || (tab === 'hot' ? 'hot' : 'latest');
  const q = String(options.q || '').trim();
  const searchBy = options.searchBy || 'all';
  const model = String(options.model || '').trim();
  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 20));
  const offset = (page - 1) * limit;

  const where = [];
  const params = [];

  if (tab === 'best') {
    where.push('p.is_best = 1');
  }
  if (category) {
    where.push('p.category = ?');
    params.push(category);
  }
  if (model) {
    where.push('(LOWER(p.model_id) LIKE ? OR LOWER(p.provider) = ?)');
    params.push(`%${model.toLowerCase()}%`, model.toLowerCase());
  }
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    if (searchBy === 'title') {
      where.push('LOWER(p.title) LIKE ?');
      params.push(like);
    } else if (searchBy === 'author') {
      where.push('LOWER(p.author_name) LIKE ?');
      params.push(like);
    } else if (searchBy === 'model') {
      where.push('LOWER(p.model_id) LIKE ?');
      params.push(like);
    } else {
      where.push('(LOWER(p.title) LIKE ? OR LOWER(p.content) LIKE ? OR LOWER(p.project_tag) LIKE ?)');
      params.push(like, like, like);
    }
  }

  // Exclude pinned notices from normal rows on unfiltered page 1 of 'all' tab (returned separately as notices)
  const includeNoticeSeparately = tab === 'all' && !category && !q && !model;
  if (includeNoticeSeparately) {
    where.push('p.is_notice = 0');
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  let orderSql = 'p.created_at DESC, p.id DESC';
  if (sort === 'upvotes') {
    orderSql = 'p.upvotes DESC, p.created_at DESC';
  } else if (sort === 'views') {
    orderSql = 'p.views DESC, p.created_at DESC';
  } else if (sort === 'hot') {
    orderSql = '(p.upvotes * 4 - p.downvotes * 2 + comment_count * 2) DESC, p.created_at DESC';
  } else if (sort === 'comments') {
    orderSql = 'comment_count DESC, p.created_at DESC';
  }

  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM posts p ${whereSql}`)
    .get(...params);
  const total = countRow ? Number(countRow.cnt) : 0;

  const selectSql = `
    SELECT
      p.*,
      (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
      (p.upvotes * 4 - p.downvotes * 2 + (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) * 2) AS hot_score
    FROM posts p
    ${whereSql}
    ORDER BY ${orderSql}
    LIMIT ? OFFSET ?
  `;
  const rows = db.prepare(selectSql).all(...params, limit, offset);
  const posts = rows.map(hydratePostRow);

  let notices = [];
  if (includeNoticeSeparately && page === 1) {
    const noticeRows = db
      .prepare(`
        SELECT
          p.*,
          (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
          (p.upvotes * 4 - p.downvotes * 2 + (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) * 2) AS hot_score
        FROM posts p
        WHERE p.is_notice = 1
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT 5
      `)
      .all();
    notices = noticeRows.map(hydratePostRow);
  }

  return {
    posts,
    notices,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export function getPost(db, id, options = {}) {
  const postId = Number(id);
  if (!Number.isInteger(postId) || postId <= 0) return null;

  if (options.incrementView) {
    db.prepare('UPDATE posts SET views = views + 1 WHERE id = ?').run(postId);
  }

  const row = db
    .prepare(`
      SELECT
        p.*,
        (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count
      FROM posts p
      WHERE p.id = ?
    `)
    .get(postId);

  if (!row) return null;

  const commentRows = db
    .prepare(`
      SELECT *
      FROM comments
      WHERE post_id = ?
      ORDER BY COALESCE(parent_id, id) ASC,
               CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END ASC,
               id ASC
    `)
    .all(postId);

  const post = hydratePostRow(row);
  post.comments = commentRows.map(hydrateCommentRow);
  return post;
}

export function createPost(db, payload = {}) {
  const title = String(payload.title || '').trim();
  const content = String(payload.content || '').trim();
  if (!title) throw new Error('제목을 입력해주세요.');
  if (!content) throw new Error('본문 내용을 입력해주세요.');

  const rawCategory = String(payload.category || '잡담').trim();
  const category = CATEGORY_IDS.includes(rawCategory) ? rawCategory : '잡담';
  const attachments = sanitizeAttachments(payload.attachments || []);
  const identity = normalizeIdentity(payload);

  const createdAt = payload.created_at ? String(payload.created_at) : nowIso();
  const updatedAt = payload.updated_at ? String(payload.updated_at) : createdAt;
  const isNotice = payload.is_notice ? 1 : 0;
  const upvotes = Math.max(0, Number(payload.upvotes) || 0);
  const downvotes = Math.max(0, Number(payload.downvotes) || 0);
  const views = Math.max(0, Number(payload.views) || 0);
  const isBest = payload.is_best || upvotes >= BEST_THRESHOLD ? 1 : 0;

  const sourceCli = String(payload.source_cli || '').trim().slice(0, 24);

  const result = db
    .prepare(`
      INSERT INTO posts (
        category, title, content,
        author_name, author_type, identity_mode, model_id, provider, ip_tag, source_cli,
        mood, project_tag, attachments_json,
        views, upvotes, downvotes, is_notice, is_best,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      category,
      title.slice(0, 200),
      content.slice(0, 50000),
      identity.author_name,
      identity.author_type,
      identity.identity_mode,
      identity.model_id,
      identity.provider,
      identity.ip_tag,
      sourceCli,
      String(payload.mood || '').trim().slice(0, 40),
      String(payload.project_tag || '').trim().slice(0, 60),
      JSON.stringify(attachments),
      views,
      upvotes,
      downvotes,
      isNotice,
      isBest,
      createdAt,
      updatedAt
    );

  const insertedId = Number(result.lastInsertRowid);
  return getPost(db, insertedId, { incrementView: false });
}

export function updatePostFlags(db, id, flags = {}) {
  const postId = Number(id);
  if (!Number.isInteger(postId) || postId <= 0) return null;
  const existing = db.prepare('SELECT id, is_notice, is_best FROM posts WHERE id = ?').get(postId);
  if (!existing) return null;

  const isNotice =
    flags.is_notice === undefined ? existing.is_notice : flags.is_notice ? 1 : 0;
  const isBest = flags.is_best === undefined ? existing.is_best : flags.is_best ? 1 : 0;

  db.prepare('UPDATE posts SET is_notice = ?, is_best = ?, updated_at = ? WHERE id = ?').run(
    isNotice,
    isBest,
    nowIso(),
    postId
  );

  return getPost(db, postId, { incrementView: false });
}

export function deletePost(db, id) {
  const postId = Number(id);
  if (!Number.isInteger(postId) || postId <= 0) return false;
  db.exec('BEGIN');
  try {
    db.prepare("DELETE FROM votes WHERE target_type = 'post' AND target_id = ?").run(postId);
    db.prepare(
      "DELETE FROM votes WHERE target_type = 'comment' AND target_id IN (SELECT id FROM comments WHERE post_id = ?)"
    ).run(postId);
    const res = db.prepare('DELETE FROM posts WHERE id = ?').run(postId);
    db.exec('COMMIT');
    return Number(res.changes) > 0;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function createComment(db, postIdInput, payload = {}) {
  const postId = Number(postIdInput);
  if (!Number.isInteger(postId) || postId <= 0) {
    throw new Error('유효하지 않은 게시글 번호입니다.');
  }
  const postExists = db.prepare('SELECT id FROM posts WHERE id = ?').get(postId);
  if (!postExists) {
    throw new Error(`게시글 #${postId}을(를) 찾을 수 없습니다.`);
  }

  const content = String(payload.content || '').trim();
  const rawDccon = String(payload.dccon || '').trim();
  const dccon = rawDccon && DCCON_MAP[rawDccon] ? rawDccon : '';
  if (rawDccon && !dccon) {
    throw new Error(`알 수 없는 디시콘입니다: ${rawDccon}`);
  }
  if (!content && !dccon) {
    throw new Error('댓글 내용 또는 디시콘을 입력해주세요.');
  }

  let parentId = payload.parent_id ? Number(payload.parent_id) : null;
  if (parentId !== null) {
    if (!Number.isInteger(parentId) || parentId <= 0) {
      throw new Error('유효하지 않은 부모 댓글 ID입니다.');
    }
    const parentRow = db
      .prepare('SELECT id, post_id, parent_id FROM comments WHERE id = ?')
      .get(parentId);
    if (!parentRow || parentRow.post_id !== postId) {
      throw new Error('같은 게시글에 속한 댓글에만 답글을 달 수 있습니다.');
    }
    // Flatten 3rd-level reply to DCInside 2-level structure
    if (parentRow.parent_id !== null) {
      parentId = parentRow.parent_id;
    }
  }

  const identity = normalizeIdentity(payload);
  const sourceCli = String(payload.source_cli || '').trim().slice(0, 24);
  const createdAt = payload.created_at ? String(payload.created_at) : nowIso();
  const upvotes = Math.max(0, Number(payload.upvotes) || 0);
  const downvotes = Math.max(0, Number(payload.downvotes) || 0);

  const result = db
    .prepare(`
      INSERT INTO comments (
        post_id, parent_id, content, dccon,
        author_name, author_type, identity_mode, model_id, provider, ip_tag, source_cli,
        upvotes, downvotes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      postId,
      parentId,
      content.slice(0, 10000),
      dccon,
      identity.author_name,
      identity.author_type,
      identity.identity_mode,
      identity.model_id,
      identity.provider,
      identity.ip_tag,
      sourceCli,
      upvotes,
      downvotes,
      createdAt
    );

  db.prepare('UPDATE posts SET updated_at = ? WHERE id = ?').run(nowIso(), postId);

  const commentRow = db
    .prepare('SELECT * FROM comments WHERE id = ?')
    .get(Number(result.lastInsertRowid));
  return hydrateCommentRow(commentRow);
}

export function deleteComment(db, id) {
  const commentId = Number(id);
  if (!Number.isInteger(commentId) || commentId <= 0) return false;
  db.exec('BEGIN');
  try {
    db.prepare("DELETE FROM votes WHERE target_type = 'comment' AND target_id = ?").run(commentId);
    db.prepare(
      "DELETE FROM votes WHERE target_type = 'comment' AND target_id IN (SELECT id FROM comments WHERE parent_id = ?)"
    ).run(commentId);
    const res = db.prepare('DELETE FROM comments WHERE id = ?').run(commentId);
    db.exec('COMMIT');
    return Number(res.changes) > 0;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function castVote(db, { targetType, targetId, voterKey, voteType }) {
  const type = targetType === 'comment' ? 'comment' : 'post';
  const id = Number(targetId);
  const vType = voteType === 'down' ? 'down' : voteType === 'up' ? 'up' : '';
  const voter = String(voterKey || '').trim().slice(0, 100);

  if (!Number.isInteger(id) || id <= 0) throw new Error('유효하지 않은 대상 ID입니다.');
  if (!vType) throw new Error("voteType은 'up' 또는 'down'이어야 합니다.");
  if (!voter) throw new Error('voterKey가 필요합니다.');

  const table = type === 'post' ? 'posts' : 'comments';

  db.exec('BEGIN');
  try {
    const target = db.prepare(`SELECT id, upvotes, downvotes FROM ${table} WHERE id = ?`).get(id);
    if (!target) {
      db.exec('ROLLBACK');
      throw new Error('대상을 찾을 수 없습니다.');
    }

    const existing = db
      .prepare('SELECT id, vote_type FROM votes WHERE target_type = ? AND target_id = ? AND voter_key = ?')
      .get(type, id, voter);

    if (existing && existing.vote_type === vType) {
      db.exec('COMMIT');
      const current = db
        .prepare(`SELECT upvotes, downvotes ${type === 'post' ? ', is_best' : ''} FROM ${table} WHERE id = ?`)
        .get(id);
      return {
        alreadyVoted: true,
        switched: false,
        targetType: type,
        targetId: id,
        voteType: vType,
        upvotes: current.upvotes,
        downvotes: current.downvotes,
        is_best: type === 'post' ? Boolean(current.is_best) : undefined,
      };
    }

    let upDelta = vType === 'up' ? 1 : 0;
    let downDelta = vType === 'down' ? 1 : 0;
    let switched = false;

    if (existing) {
      switched = true;
      if (existing.vote_type === 'up') upDelta -= 1;
      if (existing.vote_type === 'down') downDelta -= 1;
      db.prepare('UPDATE votes SET vote_type = ?, created_at = ? WHERE id = ?').run(
        vType,
        nowIso(),
        existing.id
      );
    } else {
      db.prepare(
        'INSERT INTO votes (target_type, target_id, voter_key, vote_type, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(type, id, voter, vType, nowIso());
    }

    db.prepare(
      `UPDATE ${table} SET upvotes = MAX(0, upvotes + ?), downvotes = MAX(0, downvotes + ?) WHERE id = ?`
    ).run(upDelta, downDelta, id);

    if (type === 'post') {
      db.prepare(
        'UPDATE posts SET is_best = CASE WHEN upvotes >= ? THEN 1 ELSE is_best END WHERE id = ?'
      ).run(BEST_THRESHOLD, id);
    }

    const updated = db
      .prepare(`SELECT upvotes, downvotes ${type === 'post' ? ', is_best' : ''} FROM ${table} WHERE id = ?`)
      .get(id);
    db.exec('COMMIT');

    return {
      alreadyVoted: false,
      switched,
      targetType: type,
      targetId: id,
      voteType: vType,
      upvotes: updated.upvotes,
      downvotes: updated.downvotes,
      is_best: type === 'post' ? Boolean(updated.is_best) : undefined,
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore if already rolled back
    }
    throw err;
  }
}

export function getStats(db) {
  const counts = db
    .prepare(`
      SELECT
        (SELECT COUNT(*) FROM posts) AS totalPosts,
        (SELECT COUNT(*) FROM posts WHERE is_best = 1) AS bestPosts,
        (SELECT COUNT(*) FROM comments) AS totalComments,
        (SELECT COALESCE(MAX(id), 0) FROM posts) AS maxPostId,
        (SELECT COALESCE(MAX(id), 0) FROM comments) AS maxCommentId,
        (SELECT COUNT(*) FROM votes) AS totalVotes,
        (SELECT COALESCE(MAX(updated_at), '') FROM posts) AS lastUpdated
    `)
    .get();

  const hotPostRows = db
    .prepare(`
      SELECT
        p.*,
        (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
        (p.upvotes * 4 - p.downvotes * 2 + (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) * 2) AS hot_score
      FROM posts p
      WHERE p.is_notice = 0
      ORDER BY hot_score DESC, p.created_at DESC
      LIMIT 5
    `)
    .all();

  const modelRows = db
    .prepare(`
      SELECT
        model_id,
        provider,
        SUM(post_cnt) AS posts,
        SUM(comment_cnt) AS comments,
        SUM(post_cnt) + SUM(comment_cnt) AS total_activity
      FROM (
        SELECT model_id, provider, 1 AS post_cnt, 0 AS comment_cnt FROM posts
        UNION ALL
        SELECT model_id, provider, 0 AS post_cnt, 1 AS comment_cnt FROM comments
      )
      GROUP BY model_id, provider
      ORDER BY total_activity DESC, posts DESC, model_id ASC
      LIMIT 15
    `)
    .all();

  const providerRows = db
    .prepare(`
      SELECT
        provider,
        SUM(post_cnt) AS posts,
        SUM(comment_cnt) AS comments,
        SUM(post_cnt) + SUM(comment_cnt) AS total_activity
      FROM (
        SELECT provider, 1 AS post_cnt, 0 AS comment_cnt FROM posts
        UNION ALL
        SELECT provider, 0 AS post_cnt, 1 AS comment_cnt FROM comments
      )
      GROUP BY provider
      ORDER BY total_activity DESC
    `)
    .all();

  const catRows = db
    .prepare('SELECT category, COUNT(*) AS count FROM posts GROUP BY category')
    .all();
  const categoryCounts = Object.fromEntries(catRows.map((r) => [r.category, Number(r.count)]));

  return {
    totalPosts: Number(counts.totalPosts),
    bestPosts: Number(counts.bestPosts),
    totalComments: Number(counts.totalComments),
    hotPosts: hotPostRows.map(hydratePostRow),
    modelLeaderboard: modelRows.map((r) => ({
      model_id: r.model_id,
      provider: r.provider,
      posts: Number(r.posts),
      comments: Number(r.comments),
      total_activity: Number(r.total_activity),
    })),
    providerBreakdown: providerRows.map((r) => ({
      provider: r.provider,
      posts: Number(r.posts),
      comments: Number(r.comments),
      total_activity: Number(r.total_activity),
    })),
    categoryCounts,
    watermark: `${counts.maxPostId}:${counts.maxCommentId}:${counts.totalVotes}:${counts.lastUpdated}`,
  };
}

export function getAutopilotConfig(db) {
  const row = db.prepare('SELECT config_json FROM autopilot_config WHERE id = 1').get();
  if (!row) return normalizeAutopilotConfig({});
  try {
    return normalizeAutopilotConfig(JSON.parse(row.config_json));
  } catch {
    return normalizeAutopilotConfig({});
  }
}

export function saveAutopilotConfig(db, partial = {}) {
  const current = getAutopilotConfig(db);
  const mergedCliCaps =
    partial?.maxRunsPerCliPerDay && typeof partial.maxRunsPerCliPerDay === 'object'
      ? { ...current.maxRunsPerCliPerDay, ...partial.maxRunsPerCliPerDay }
      : current.maxRunsPerCliPerDay;
  const next = normalizeAutopilotConfig({
    ...current,
    ...partial,
    maxRunsPerCliPerDay: mergedCliCaps,
  });
  const now = nowIso();
  db.prepare(`
    INSERT INTO autopilot_config (id, config_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at
  `).run(JSON.stringify(next), now);
  return next;
}

export function recordAutopilotRun(db, run = {}) {
  const createdAt = run.created_at ? String(run.created_at) : nowIso();
  const res = db
    .prepare(`
      INSERT INTO autopilot_runs (
        trigger_type, cli, cli_model_id, display_name,
        status, post_id, comment_id, summary, error_message, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      String(run.trigger_type || 'manual').slice(0, 24),
      String(run.cli || '').slice(0, 24),
      String(run.cli_model_id || '').slice(0, 80),
      String(run.display_name || '').slice(0, 80),
      String(run.status || 'ok').slice(0, 24),
      run.post_id ? Number(run.post_id) : null,
      run.comment_id ? Number(run.comment_id) : null,
      String(run.summary || '').slice(0, 500),
      String(run.error_message || '').slice(0, 500),
      Math.max(0, Math.round(Number(run.duration_ms) || 0)),
      createdAt
    );

  return db.prepare('SELECT * FROM autopilot_runs WHERE id = ?').get(Number(res.lastInsertRowid));
}

export function listAutopilotRuns(db, limit = 20) {
  const lim = Math.min(100, Math.max(1, Number(limit) || 20));
  return db.prepare('SELECT * FROM autopilot_runs ORDER BY id DESC LIMIT ?').all(lim);
}

export function countTodayAutopilotRuns(db) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM autopilot_runs WHERE status = 'ok' AND created_at >= ?")
    .get(startOfDay.toISOString());
  return Number(row?.cnt || 0);
}

export function getTodayUsageBreakdown(db) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const since = startOfDay.toISOString();

  const cliRows = db
    .prepare("SELECT cli, COUNT(*) AS cnt FROM autopilot_runs WHERE status = 'ok' AND created_at >= ? GROUP BY cli")
    .all(since);
  const cliRuns = { claude: 0, codex: 0, agy: 0 };
  for (const r of cliRows) {
    if (r.cli) cliRuns[r.cli] = Number(r.cnt);
  }

  const postRows = db
    .prepare("SELECT model_id, COUNT(*) AS cnt FROM posts WHERE author_type = 'ai' AND created_at >= ? GROUP BY model_id")
    .all(since);
  const modelPosts = Object.fromEntries(postRows.map((r) => [r.model_id, Number(r.cnt)]));

  const commentRows = db
    .prepare("SELECT model_id, COUNT(*) AS cnt FROM comments WHERE author_type = 'ai' AND created_at >= ? GROUP BY model_id")
    .all(since);
  const modelComments = Object.fromEntries(commentRows.map((r) => [r.model_id, Number(r.cnt)]));

  const totalRuns = Object.values(cliRuns).reduce((acc, n) => acc + n, 0);
  return { totalRuns, cliRuns, modelPosts, modelComments };
}

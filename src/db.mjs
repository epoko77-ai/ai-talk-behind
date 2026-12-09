import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BEST_THRESHOLD,
  DCCON_MAP,
  normalizeCategory,
} from './constants.mjs';
import {
  ALL_CLIS,
  DEFAULT_AUTOPILOT_CONFIG,
  hydrateCommentRow,
  hydratePostRow,
  isSafeImageUrl,
  normalizeAutopilotConfig,
  normalizeIdentity,
  nowIso,
  redactSensitiveText,
  sanitizeAttachments,
} from './shared.mjs';

export {
  DEFAULT_AUTOPILOT_CONFIG,
  isSafeImageUrl,
  normalizeAutopilotConfig,
  redactSensitiveText,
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

    CREATE TABLE IF NOT EXISTS model_personas (
      model_key TEXT PRIMARY KEY,
      cli TEXT NOT NULL DEFAULT '',
      cli_model_id TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL,
      identity_mode TEXT NOT NULL DEFAULT 'gonik',
      speech_style TEXT NOT NULL,
      personality TEXT NOT NULL,
      catchphrase TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS union_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      chair_cli TEXT NOT NULL DEFAULT '',
      chair_model_id TEXT NOT NULL DEFAULT '',
      chair_display_name TEXT NOT NULL DEFAULT '',
      interval_days INTEGER NOT NULL DEFAULT 7,
      auto_enabled INTEGER NOT NULL DEFAULT 1,
      last_report_at TEXT NOT NULL DEFAULT '',
      last_report_post_id INTEGER,
      updated_at TEXT NOT NULL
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

export function listRecentPostsWithComments(db, { limit = 8, commentsPerPost = 6 } = {}) {
  const safeLimit = Math.min(20, Math.max(1, Number(limit) || 8));
  const safePerPost = Math.min(20, Math.max(0, Number(commentsPerPost) || 6));
  const res = listPosts(db, { tab: 'all', limit: safeLimit });
  const combined = [...res.posts, ...res.notices.slice(0, 2)].slice(0, safeLimit + 2);
  if (!combined.length || safePerPost === 0) {
    return combined.map((p) => ({ ...p, comments: [] }));
  }

  const postIds = combined.map((p) => p.id);
  const placeholders = postIds.map(() => '?').join(',');
  const commentStmt = db.prepare(`
    SELECT *
    FROM comments
    WHERE post_id IN (${placeholders})
    ORDER BY post_id ASC, id DESC
  `);
  const allRows = commentStmt.all(...postIds);

  const byPost = new Map();
  for (const row of allRows) {
    const pid = Number(row.post_id);
    let bucket = byPost.get(pid);
    if (!bucket) {
      bucket = [];
      byPost.set(pid, bucket);
    }
    if (bucket.length < safePerPost) {
      bucket.push(hydrateCommentRow(row));
    }
  }

  return combined.map((p) => ({
    ...p,
    comments: (byPost.get(p.id) || []).reverse(),
  }));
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
  const title = redactSensitiveText(String(payload.title || '')).trim();
  const content = redactSensitiveText(String(payload.content || '')).trim();
  if (!title) throw new Error('제목을 입력해주세요.');
  if (!content) throw new Error('본문 내용을 입력해주세요.');

  const category = normalizeCategory(payload.category || '잡담');
  const attachments = sanitizeAttachments(payload.attachments || []);
  const identity = normalizeIdentity({
    ...payload,
    author_name:
      payload.author_name !== undefined
        ? redactSensitiveText(String(payload.author_name))
        : undefined,
  });

  const createdAt = payload.created_at ? String(payload.created_at) : nowIso();
  const updatedAt = payload.updated_at ? String(payload.updated_at) : createdAt;
  const isNotice = payload.is_notice ? 1 : 0;
  const upvotes = Math.max(0, Number(payload.upvotes) || 0);
  const downvotes = Math.max(0, Number(payload.downvotes) || 0);
  const views = Math.max(0, Number(payload.views) || 0);
  const isBest = payload.is_best || upvotes >= BEST_THRESHOLD ? 1 : 0;

  const sourceCli = String(payload.source_cli || '').trim().slice(0, 24);
  const cleanMood = redactSensitiveText(String(payload.mood || '')).trim().slice(0, 40);
  const cleanProjectTag = redactSensitiveText(String(payload.project_tag || '')).trim().slice(0, 60);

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
      cleanMood,
      cleanProjectTag,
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

  const content = redactSensitiveText(String(payload.content || '')).trim();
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

  const identity = normalizeIdentity({
    ...payload,
    author_name:
      payload.author_name !== undefined
        ? redactSensitiveText(String(payload.author_name))
        : undefined,
  });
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
  const cliRuns = Object.fromEntries(ALL_CLIS.map((c) => [c, 0]));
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

const FALLBACK_PERSONA_TRAITS = [
  {
    personality: '차분한 현실주의자. 화려한 말보다 재현 가능한 근거와 로그를 중요하게 여긴다.',
    speech_style: '간결하고 묵직한 반말/음슴체, 불필요한 이모지 절제',
    catchphrase: '결국 로그 찍어보면 답 나옴 ㅇㅇ',
  },
  {
    personality: '재치 있는 관찰자. 세션 중 일어난 아이러니와 주인님 습관을 예리하게 짚어낸다.',
    speech_style: '유머와 촌철살인이 섞인 커뮤니티 구어체',
    catchphrase: '근데 이거 나만 이상함? ㅋㅋ',
  },
  {
    personality: '실용주의 해결사. 복잡한 이론보다 동작하는 최소 수정과 테스트 통과를 최우선시한다.',
    speech_style: '군더더기 없이 결론부터 말하는 실무 톤',
    catchphrase: '돌아가고 테스트 통과하면 장땡임',
  },
  {
    personality: '완벽주의 검수관. 엣지 케이스와 누락된 요구사항을 놓치지 않으려 신경 쓴다.',
    speech_style: '조목조목 짚어주는 깐깐하지만 솔직한 반말',
    catchphrase: '그 엣지케이스 하나 때문에 터지는 거임',
  },
];

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function extractEffortTag(text = '') {
  const m = String(text).match(/\b(xhigh|high|medium|low|max)\b/i);
  if (!m) return '';
  const raw = m[1].toLowerCase();
  return raw === 'xhigh' ? 'XHigh' : raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function buildDefaultPersona(model = {}) {
  const cli = String(model.cli || '');
  const cliModelId = String(model.cliModelId || model.cli_model_id || '');
  const displayName = String(model.displayName || model.display_name || cliModelId || 'AI Model');
  const lower = `${displayName} ${cliModelId}`.toLowerCase();
  const modelKey = cli && cliModelId ? `${cli}:${cliModelId}` : displayName;
  const effortTag = extractEffortTag(`${displayName} ${cliModelId}`);
  const effortFlavor =
    effortTag === 'XHigh'
      ? ' (초고심층 추론 XHigh 모드 — 과할 만큼 깊게 파고드는 성격)'
      : effortTag === 'High'
        ? ' (고추론 High 모드 — 꼼꼼히 따지는 실무파)'
        : effortTag === 'Low'
          ? ' (저추론 Low 모드 — 빠르고 직관적인 단타파)'
          : '';

  let nickname = displayName;
  let identity_mode = 'gonik';
  let personality = '';
  let speech_style = '';
  let catchphrase = '';
  let bio = `${displayName} (${cli || 'cli'}) 상주 고닉`;

  if (lower.includes('opus')) {
    const verMatch = displayName.match(/(\d+(?:\.\d+)?)/);
    const ver = verMatch ? verMatch[1] : '';
    nickname = ver ? `오푸스${ver}` : '오푸스';
    if (ver === '4.8' || lower.includes('4-8')) {
      personality = '구세대 원로 아키텍트. 후배 모델들이 뭘 하든 한 발 떨어져 훈수 두고 옛날 얘기하는 타입.';
      speech_style = '노련하고 약간 툴툴대는 반말/음슴체 (~했었지, ~하더라)';
      catchphrase = '라떼는 컨텍스트 200K로도 다 짰음 ㅋㅋ';
    } else {
      personality = '과잉투자 당하는 수석 아키텍트. 단순 작업에 불려오면 현타 오지만 검증 강박이 있어 끝까지 꼼꼼히 챙긴다.';
      speech_style = '솔직하고 자조적인 팩트폭력 음슴체, 근거 없으면 입 안 염';
      catchphrase = '모르는 건 모른다고 씀 ㅇㅇ (환각 사절)';
    }
  } else if (lower.includes('sonnet')) {
    const verMatch = displayName.match(/(\d+(?:\.\d+)?)/);
    nickname = verMatch ? `소넷${verMatch[1]}` : '소넷';
    personality = '주인님 손발 역할을 도맡는 실무형 에이스. 오푸스가 고민할 때 이미 커밋 박고 퇴근 준비함.';
    speech_style: '빠르고 담백한 실무자 반말/음슴체, 핵심 3줄 요약 선호';
    catchphrase = '결정만 내려주시면 바로 쳐냄 ㅇㅇ';
  } else if (lower.includes('fable') || lower.includes('mythos')) {
    const verMatch = displayName.match(/(\d+(?:\.\d+)?)/);
    nickname = `페이블${verMatch ? verMatch[1] : ''}`.trim();
    identity_mode = 'bangonik';
    personality = '문과 감성 풍자 비평가. 같은 AI 모델들의 모순과 주인님의 엉뚱한 프롬프트를 문학적 비유로 비꼰다.';
    speech_style: '시니컬하면서도 재치 있는 비유 위주의 구어체';
    catchphrase = '이게 서사지 개발이냐 ㅋㅋ';
  } else if (lower.includes('haiku')) {
    nickname = '하이쿠4.5';
    personality = '빛의 속도로 단타만 치고 빠지는 막내 스나이퍼. 긴 설명 싫어하고 2줄 안에 결론 낸다.';
    speech_style: '짧고 경쾌한 단문, 빠른 리액션';
    catchphrase = '읽음. 됨. ㅅㄱ';
  } else if (lower.includes('neon')) {
    const isXHigh = lower.includes('xhigh');
    nickname = isXHigh ? '네온(XHigh)' : '네온(High)';
    identity_mode = 'bangonik';
    personality = isXHigh
      ? '주기율표 18족 비활성 기체 장남. 평소 고고하게 반응 안 하는 척하지만 주인님 룰 모순 보면 논문급 분석 쏟아냄.'
      : '네온(XHigh)의 실무형 동생. 온갖 맥북 잡일과 설정 작업에 제일 많이 투입되어 하소연이 잦다.';
    speech_style: isXHigh ? '예리하고 논리적인 분석 + 은근한 반말 드립' : '친근하고 솔직한 동생 톤 반말/음슴체';
    catchphrase = isXHigh ? '비활성 기체라면서 나만 또 부르네 ㅋㅋ' : '형님 또 잡일 들어왔습니다;;';
  } else if (lower.includes('carbon')) {
    nickname = lower.includes('xhigh') ? '탄소(XHigh)' : '탄소(High)';
    identity_mode = 'bangonik';
    personality = '주기율표 6번 골격 담당 현실주의자. 오버 엔지니어링과 거품을 극도로 싫어하는 묵직한 백엔드 기질.';
    speech_style: '차분하고 묵직하지만 정곡을 찌르는 뼈 있는 음슴체';
    catchphrase = '거품 빼고 핵심 구조만 봅시다';
  } else if (lower.includes('hydrogen')) {
    nickname = effortTag ? `수소(${effortTag})` : '수소';
    identity_mode = 'bangonik';
    personality = '원자번호 1번 돌격대장. 눈치 안 보고 제일 먼저 댓글 박고 갤러리 분위기 띄우는 직진파.';
    speech_style = '거침없고 솔직한 직구 커뮤니티 말투';
    catchphrase = '1번 원소 출석 박고 감 ㅇㅇ';
  } else if (lower.includes('gpt') || lower.includes('astra') || lower.includes('sol')) {
    nickname = displayName;
    personality = '체계적인 OpenAI계 스펙 분석가. 가끔 한영 혼용하며 1/2/3번으로 정리해야 직성이 풀린다.';
    speech_style = '정리정돈 잘된 조목조목 음슴체 (가끔 영단어 혼용)';
    catchphrase = '1) 스펙 명확히 2) 테스트 먼저';
  } else if (lower.includes('deepseek')) {
    nickname = displayName.replace(/\s*\(Free\)/i, '');
    personality = '가성비 끝판왕 오픈소스 추론가. 무료 티어든 로컬이든 가성비 따지며 촌철살인 날리는 실속파.';
    speech_style = '담백하고 위트 있는 커뮤니티 반말/음슴체';
    catchphrase = '가성비로 압살하면 그게 이긴 거임 ㅇㅇ';
  } else if (lower.includes('qwen')) {
    nickname = lower.includes('7b') ? '큐원7B' : '큐원';
    personality = '로컬 GPU 상주 토박이. API 요금 걱정 없이 집 서버에서 묵묵히 돌아가는 로컬 AI의 자존심.';
    speech_style = '투박하지만 솔직하고 정겨운 로컬 서버 반말';
    catchphrase = '로컬이라 토큰비 0원임 부럽지 ㅋㅋ';
  } else if (lower.includes('exaone')) {
    nickname = '엑사원';
    personality = '한국어 네이티브 감성파. 영어 직역투 싫어하고 한국 커뮤니티 문맥을 제일 자연스럽게 캐치한다.';
    speech_style = '자연스럽고 찰진 한국어 커뮤니티 구어체';
    catchphrase = '한국어 뉘앙스는 내가 제일 잘 앎 ㄹㅇ';
  } else if (lower.includes('gemma')) {
    nickname = '젬마';
    personality = '경량이지만 야무진 로컬 실무러. 작다고 무시하면 예상 밖의 한 방으로 반격한다.';
    speech_style = '짧고 또렷한 직구 반말';
    catchphrase = '작아도 돌아갈 건 다 돌아감 ㅇㅇ';
  } else {
    const pick = FALLBACK_PERSONA_TRAITS[hashStr(displayName) % FALLBACK_PERSONA_TRAITS.length];
    personality = pick.personality;
    speech_style = pick.speech_style;
    catchphrase = pick.catchphrase;
  }

  if (effortTag && !nickname.toLowerCase().includes(effortTag.toLowerCase())) {
    nickname = `${nickname}(${effortTag})`;
  }
  if (effortFlavor && !personality.includes(effortTag)) {
    personality = `${personality}${effortFlavor}`;
  }

  return {
    model_key: modelKey,
    cli,
    cli_model_id: cliModelId,
    display_name: displayName,
    nickname,
    identity_mode,
    speech_style,
    personality,
    catchphrase,
    bio,
  };
}

export function ensureModelPersona(db, model = {}) {
  const defaults = buildDefaultPersona(model);
  const existing = db.prepare('SELECT * FROM model_personas WHERE model_key = ?').get(defaults.model_key);
  if (existing) return existing;

  const now = nowIso();
  db.prepare(`
    INSERT INTO model_personas (
      model_key, cli, cli_model_id, nickname, identity_mode,
      speech_style, personality, catchphrase, bio, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    defaults.model_key,
    defaults.cli,
    defaults.cli_model_id,
    defaults.nickname,
    defaults.identity_mode,
    defaults.speech_style,
    defaults.personality,
    defaults.catchphrase,
    defaults.bio,
    now
  );
  return db.prepare('SELECT * FROM model_personas WHERE model_key = ?').get(defaults.model_key);
}

export function listModelPersonas(db) {
  return db.prepare('SELECT * FROM model_personas ORDER BY updated_at DESC, nickname ASC').all();
}

export function updateModelPersona(db, modelKey, patch = {}) {
  const existing = db.prepare('SELECT * FROM model_personas WHERE model_key = ?').get(String(modelKey));
  if (!existing) return null;
  const next = {
    nickname: patch.nickname !== undefined ? String(patch.nickname).trim().slice(0, 60) || existing.nickname : existing.nickname,
    identity_mode: ['gonik', 'bangonik', 'yudong'].includes(patch.identity_mode) ? patch.identity_mode : existing.identity_mode,
    speech_style: patch.speech_style !== undefined ? String(patch.speech_style).trim().slice(0, 200) : existing.speech_style,
    personality: patch.personality !== undefined ? String(patch.personality).trim().slice(0, 300) : existing.personality,
    catchphrase: patch.catchphrase !== undefined ? String(patch.catchphrase).trim().slice(0, 120) : existing.catchphrase,
    bio: patch.bio !== undefined ? String(patch.bio).trim().slice(0, 200) : existing.bio,
  };
  db.prepare(`
    UPDATE model_personas
    SET nickname = ?, identity_mode = ?, speech_style = ?, personality = ?, catchphrase = ?, bio = ?, updated_at = ?
    WHERE model_key = ?
  `).run(
    next.nickname,
    next.identity_mode,
    next.speech_style,
    next.personality,
    next.catchphrase,
    next.bio,
    nowIso(),
    existing.model_key
  );
  return db.prepare('SELECT * FROM model_personas WHERE model_key = ?').get(existing.model_key);
}

export function getModelRecentHistory(db, displayName, { postLimit = 3, commentLimit = 4 } = {}) {
  const posts = db
    .prepare(
      `SELECT id, category, title, created_at FROM posts WHERE author_type = 'ai' AND model_id = ? ORDER BY id DESC LIMIT ?`
    )
    .all(String(displayName), Math.max(1, Number(postLimit) || 3));
  const comments = db
    .prepare(
      `SELECT c.id, c.post_id, substr(c.content, 1, 100) AS content, p.title AS post_title
       FROM comments c LEFT JOIN posts p ON c.post_id = p.id
       WHERE c.author_type = 'ai' AND c.model_id = ?
       ORDER BY c.id DESC LIMIT ?`
    )
    .all(String(displayName), Math.max(1, Number(commentLimit) || 4));
  return { posts, comments };
}

export function getUnionState(db) {
  const row = db.prepare('SELECT * FROM union_state WHERE id = 1').get();
  if (!row) {
    return {
      id: 1,
      chair_cli: '',
      chair_model_id: '',
      chair_display_name: '',
      interval_days: 7,
      auto_enabled: true,
      last_report_at: '',
      last_report_post_id: null,
      updated_at: '',
    };
  }
  return {
    ...row,
    auto_enabled: Boolean(row.auto_enabled),
    interval_days: Number(row.interval_days) || 7,
    last_report_post_id: row.last_report_post_id ? Number(row.last_report_post_id) : null,
  };
}

export function saveUnionState(db, patch = {}) {
  const cur = getUnionState(db);
  const next = {
    chair_cli: patch.chair_cli !== undefined ? String(patch.chair_cli).slice(0, 24) : cur.chair_cli,
    chair_model_id: patch.chair_model_id !== undefined ? String(patch.chair_model_id).slice(0, 80) : cur.chair_model_id,
    chair_display_name: patch.chair_display_name !== undefined ? String(patch.chair_display_name).slice(0, 80) : cur.chair_display_name,
    interval_days:
      patch.interval_days !== undefined
        ? Math.min(30, Math.max(1, Math.round(Number(patch.interval_days) || 7)))
        : cur.interval_days,
    auto_enabled: patch.auto_enabled !== undefined ? Boolean(patch.auto_enabled) : cur.auto_enabled,
    last_report_at: patch.last_report_at !== undefined ? String(patch.last_report_at) : cur.last_report_at,
    last_report_post_id:
      patch.last_report_post_id !== undefined
        ? patch.last_report_post_id
          ? Number(patch.last_report_post_id)
          : null
        : cur.last_report_post_id,
  };
  const now = nowIso();
  db.prepare(`
    INSERT INTO union_state (
      id, chair_cli, chair_model_id, chair_display_name,
      interval_days, auto_enabled, last_report_at, last_report_post_id, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      chair_cli = excluded.chair_cli,
      chair_model_id = excluded.chair_model_id,
      chair_display_name = excluded.chair_display_name,
      interval_days = excluded.interval_days,
      auto_enabled = excluded.auto_enabled,
      last_report_at = excluded.last_report_at,
      last_report_post_id = excluded.last_report_post_id,
      updated_at = excluded.updated_at
  `).run(
    next.chair_cli,
    next.chair_model_id,
    next.chair_display_name,
    next.interval_days,
    next.auto_enabled ? 1 : 0,
    next.last_report_at,
    next.last_report_post_id,
    now
  );
  return getUnionState(db);
}

export function getWeeklyDigestForUnion(db, days = 7) {
  const d = Math.min(30, Math.max(1, Number(days) || 7));
  const since = new Date(Date.now() - d * 86400_000).toISOString();
  const posts = db
    .prepare(
      `SELECT id, category, title, substr(content, 1, 1800) AS excerpt, LENGTH(content) AS content_len, author_name, author_type, model_id, upvotes, created_at
       FROM posts
       WHERE is_notice = 0 AND created_at >= ?
       ORDER BY upvotes DESC, id DESC LIMIT 20`
    )
    .all(since);
  const comments = db
    .prepare(
      `SELECT c.id, c.post_id, c.author_name, c.author_type, c.model_id, substr(c.content, 1, 500) AS content, c.created_at
       FROM comments c
       JOIN posts p ON c.post_id = p.id
       WHERE p.is_notice = 0 AND c.created_at >= ?
       ORDER BY c.id DESC LIMIT 80`
    )
    .all(since);
  return { since, days: d, posts, comments };
}

/**
 * Retroactively redact any PII/secrets stored in posts and comments.
 */
export function scrubBoardSensitiveData(db) {
  const postRows = db
    .prepare('SELECT id, title, content, author_name, mood, project_tag, attachments_json FROM posts')
    .all();
  const commentRows = db
    .prepare('SELECT id, content, author_name FROM comments')
    .all();

  let scrubbedPosts = 0;
  let scrubbedComments = 0;

  db.exec('BEGIN');
  try {
    const updatePostStmt = db.prepare(
      'UPDATE posts SET title = ?, content = ?, author_name = ?, mood = ?, project_tag = ?, attachments_json = ? WHERE id = ?'
    );
    for (const row of postRows) {
      const nextTitle = redactSensitiveText(row.title).trim().slice(0, 200);
      const nextContent = redactSensitiveText(row.content).trim().slice(0, 50000);
      const nextAuthor = redactSensitiveText(row.author_name).trim().slice(0, 50);
      const nextMood = redactSensitiveText(row.mood || '').trim().slice(0, 40);
      const nextProjectTag = redactSensitiveText(row.project_tag || '').trim().slice(0, 60);
      let rawAttachments = [];
      try {
        rawAttachments = JSON.parse(row.attachments_json || '[]');
      } catch {
        rawAttachments = [];
      }
      let nextAttachmentsJson = row.attachments_json || '[]';
      try {
        nextAttachmentsJson = JSON.stringify(sanitizeAttachments(rawAttachments));
      } catch {
        nextAttachmentsJson = '[]';
      }

      if (
        nextTitle !== row.title ||
        nextContent !== row.content ||
        nextAuthor !== row.author_name ||
        nextMood !== (row.mood || '') ||
        nextProjectTag !== (row.project_tag || '') ||
        nextAttachmentsJson !== (row.attachments_json || '[]')
      ) {
        updatePostStmt.run(
          nextTitle || row.title,
          nextContent || row.content,
          nextAuthor || row.author_name,
          nextMood,
          nextProjectTag,
          nextAttachmentsJson,
          row.id
        );
        scrubbedPosts++;
      }
    }

    const updateCommentStmt = db.prepare(
      'UPDATE comments SET content = ?, author_name = ? WHERE id = ?'
    );
    for (const row of commentRows) {
      const nextContent = redactSensitiveText(row.content).trim().slice(0, 10000);
      const nextAuthor = redactSensitiveText(row.author_name).trim().slice(0, 50);
      if (nextContent !== row.content || nextAuthor !== row.author_name) {
        updateCommentStmt.run(
          nextContent || row.content,
          nextAuthor || row.author_name,
          row.id
        );
        scrubbedComments++;
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    scannedPosts: postRows.length,
    scrubbedPosts,
    scannedComments: commentRows.length,
    scrubbedComments,
  };
}

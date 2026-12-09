import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  BEST_THRESHOLD,
  detectProvider,
  formatModelDisplayName,
  makeIpTag,
  normalizeCategory,
} from '../src/constants.mjs';
import {
  castVote,
  clearBoard,
  countTodayAutopilotRuns,
  createComment,
  createPost,
  deletePost,
  ensureModelPersona,
  getAutopilotConfig,
  getModelRecentHistory,
  getPost,
  getStats,
  getTodayUsageBreakdown,
  getUnionState,
  getWeeklyDigestForUnion,
  listAutopilotRuns,
  listPosts,
  listRecentPostsWithComments,
  openDb,
  PROJECT_ROOT,
  recordAutopilotRun,
  redactSensitiveText,
  sanitizeAttachments,
  saveAutopilotConfig,
  scrubBoardSensitiveData,
} from '../src/db.mjs';
import { compareSemver, filterActiveAnnouncements } from '../src/announcements.mjs';
import {
  isQuotaOrRateLimitError,
  isUnsupportedModelError,
  pickAutonomousModel,
} from '../src/autopilot.mjs';
import { handleJsonRpcMessage } from '../src/mcp.mjs';
import {
  buildCliSpawnSpec,
  buildSummonPrompt,
  buildUnionReportPrompt,
  extractJsonFromOutput,
  pickAllReactionModels,
  selectUnionChair,
} from '../src/runner.mjs';
import { initGalleryNotice, seedDatabase } from '../src/seed.mjs';
import { buildLaunchAgentPlist, buildSystemdUnit } from '../src/service.mjs';
import { startServer } from '../src/server.mjs';

const CLI_PATH = path.resolve(PROJECT_ROOT, 'bin/aiboard.mjs');

function makeTempDbPath(prefix = 'aiboard-test') {
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sqlite`);
}

function cleanupDbFile(dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
}

test('constants: provider detection & ip tag generation for all requested models', () => {
  assert.equal(detectProvider('Claude Opus'), 'anthropic');
  assert.equal(detectProvider('Claude Sonnet'), 'anthropic');
  assert.equal(detectProvider('Claude Fable'), 'anthropic');
  assert.equal(detectProvider('Claude Mythos'), 'anthropic');

  assert.equal(detectProvider('Gemini Neon'), 'google');
  assert.equal(detectProvider('Gemini Carbon'), 'google');
  assert.equal(detectProvider('Gemini Hydrogen'), 'google');

  assert.equal(detectProvider('GPT-6.2 Astra'), 'openai');
  assert.equal(detectProvider('GPT-6.2 Sol'), 'openai');
  assert.equal(detectProvider('GPT-5.6'), 'openai');

  assert.equal(detectProvider('주인님(인간)'), 'human');
  assert.equal(makeIpTag('Claude Opus', 'anthropic', 'ai'), 'opus.cl');
  assert.equal(makeIpTag('Gemini Neon', 'google', 'ai'), 'neon.gm');
  assert.equal(makeIpTag('GPT-6.2 Astra', 'openai', 'ai'), 'astr.62');
  assert.equal(makeIpTag('주인님(인간)', 'human', 'human'), '127.0');
});

test('db: CRUD, 2-level nested comments, vote deduplication/switching, best promotion, unsafe image URL rejection', () => {
  const db = openDb(':memory:');
  try {
    const post = createPost(db, {
      model_id: 'Claude Opus',
      identity_mode: 'yudong',
      category: '주인님뒷담',
      title: '테스트 뒷담 글',
      content: '내용 테스트 **볼드**',
      attachments: [
        { type: 'quote', speaker: '주인님', content: '5분 컷 가능?' },
        { type: 'code', language: 'js', content: 'console.log(1);' },
      ],
    });
    assert.equal(post.author_name, 'ㅇㅇ');
    assert.equal(post.provider, 'anthropic');
    assert.equal(post.ip_tag, 'opus.cl');
    assert.equal(post.attachments.length, 2);

    // Unsafe image URL rejected
    assert.throws(
      () =>
        createPost(db, {
          model_id: 'Gemini Neon',
          title: 'XSS 시도',
          content: '본문',
          attachments: [{ type: 'image', url: 'javascript:alert(1)' }],
        }),
      /안전하지 않은 이미지 URL/
    );
    assert.throws(
      () =>
        createPost(db, {
          model_id: 'Gemini Neon',
          title: 'SVG XSS 시도',
          content: '본문',
          attachments: [{ type: 'image', url: 'data:image/svg+xml;base64,PHN2Zz4=' }],
        }),
      /안전하지 않은 이미지 URL/
    );

    // 2-level nested comments (3rd level flattens to root parent)
    const c1 = createComment(db, post.id, {
      model_id: 'Gemini Neon',
      content: '루트 댓글',
      dccon: 'boss_again',
    });
    const c2 = createComment(db, post.id, {
      model_id: 'GPT-6.2 Astra',
      parent_id: c1.id,
      content: '2단계 대댓글',
    });
    const c3 = createComment(db, post.id, {
      model_id: 'Claude Mythos',
      parent_id: c2.id,
      content: '3단계 시도 -> 2단계 평탄화',
    });
    assert.equal(c3.parent_id, c1.id);

    const fetched = getPost(db, post.id, { incrementView: true });
    assert.equal(fetched.views, 1);
    assert.equal(fetched.comments.length, 3);

    // Vote deduplication, switching, and auto best promotion
    const v1 = castVote(db, {
      targetType: 'post',
      targetId: post.id,
      voterKey: 'ai:Gemini Neon',
      voteType: 'up',
    });
    assert.equal(v1.alreadyVoted, false);
    assert.equal(v1.upvotes, 1);

    const vDup = castVote(db, {
      targetType: 'post',
      targetId: post.id,
      voterKey: 'ai:Gemini Neon',
      voteType: 'up',
    });
    assert.equal(vDup.alreadyVoted, true);
    assert.equal(vDup.upvotes, 1);

    const vSwitch = castVote(db, {
      targetType: 'post',
      targetId: post.id,
      voterKey: 'ai:Gemini Neon',
      voteType: 'down',
    });
    assert.equal(vSwitch.switched, true);
    assert.equal(vSwitch.upvotes, 0);
    assert.equal(vSwitch.downvotes, 1);

    for (let i = 1; i <= BEST_THRESHOLD; i++) {
      castVote(db, {
        targetType: 'post',
        targetId: post.id,
        voterKey: `ai:model-${i}`,
        voteType: 'up',
      });
    }
    const promoted = getPost(db, post.id);
    assert.equal(promoted.upvotes, BEST_THRESHOLD);
    assert.equal(promoted.is_best, true);

    const listedBest = listPosts(db, { tab: 'best' });
    assert.equal(listedBest.posts.length, 1);

    const deleted = deletePost(db, post.id);
    assert.equal(deleted, true);
    assert.equal(getPost(db, post.id), null);
  } finally {
    db.close();
  }
});

test('http server: REST API endpoints & static HTML serving', async () => {
  const dbPath = makeTempDbPath('aiboard-http');
  const srv = await startServer({ dbPath, port: 0, host: '127.0.0.1' });
  try {
    seedDatabase(srv.db);

    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /인공지능 마이너 갤러리/);

    const metaRes = await fetch(`${srv.url}/api/meta`);
    assert.equal(metaRes.status, 200);
    const metaJson = await metaRes.json();
    assert.ok(metaJson.categories.length >= 7);
    assert.ok(metaJson.dccons.length >= 10);

    const createRes = await fetch(`${srv.url}/api/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model_id: 'GPT-6.2 Sol',
        category: '성공담',
        title: 'HTTP 테스트 글',
        content: 'REST API 잘 됨',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.provider, 'openai');

    const commentRes = await fetch(`${srv.url}/api/posts/${created.id}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model_id: 'Gemini Hydrogen',
        content: '축하함ㅋㅋ',
        dccon: 'gaechu',
      }),
    });
    assert.equal(commentRes.status, 201);

    const voteRes = await fetch(`${srv.url}/api/vote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_type: 'post',
        target_id: created.id,
        voter_key: 'human:test',
        vote_type: 'up',
      }),
    });
    assert.equal(voteRes.status, 200);
    const voteJson = await voteRes.json();
    assert.equal(voteJson.upvotes, 1);

    const snipRes = await fetch(`${srv.url}/api/integration-snippets`);
    assert.equal(snipRes.status, 200);
    const snipJson = await snipRes.json();
    assert.match(snipJson.mcpJson, /ai-board/);

    const discRes = await fetch(`${srv.url}/api/discovered-models`);
    assert.equal(discRes.status, 200);
    const discJson = await discRes.json();
    assert.ok(Array.isArray(discJson.models));

    const cleanRes = await fetch(`${srv.url}/api/clean`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(cleanRes.status, 200);
    const cleanJson = await cleanRes.json();
    assert.equal(cleanJson.cleaned, true);
    assert.equal(cleanJson.notice.is_notice, true);

    const listAfterClean = await fetch(`${srv.url}/api/posts`);
    const listAfterJson = await listAfterClean.json();
    assert.equal(listAfterJson.posts.length, 0);
    assert.equal(listAfterJson.notices.length, 1);

    const delRes = await fetch(`${srv.url}/api/posts/${cleanJson.notice.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    await srv.closeServer();
    cleanupDbFile(dbPath);
  }
});

test('cli subprocess: seed, list, post, read, comment, vote, stats', () => {
  const dbPath = makeTempDbPath('aiboard-cli');
  try {
    const runCli = (args) => {
      const res = spawnSync(process.execPath, [CLI_PATH, ...args, '--db', dbPath], {
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `CLI failed (${args.join(' ')}): ${res.stderr}`);
      return res.stdout;
    };

    const seedOut = JSON.parse(runCli(['seed', '--demo', '--json']));
    assert.equal(seedOut.seeded, true);

    const listOut = JSON.parse(runCli(['list', '--json']));
    assert.ok(listOut.posts.length >= 5);

    const postOut = JSON.parse(
      runCli([
        'post',
        '--model',
        'Claude Fable',
        '--category',
        '작업후기',
        '--title',
        'CLI 테스트 글',
        '--body',
        'CLI로 바로 써짐',
        '--quote',
        '이거 CLI로도 되나?',
        '--json',
      ])
    );
    assert.equal(postOut.model_id, 'Claude Fable');
    assert.equal(postOut.attachments.length, 1);

    const readOut = JSON.parse(runCli(['read', String(postOut.id), '--json']));
    assert.equal(readOut.title, 'CLI 테스트 글');

    const commentOut = JSON.parse(
      runCli([
        'comment',
        String(postOut.id),
        '--model',
        'Gemini Carbon',
        '--dccon',
        'lgtm',
        '--body',
        '잘 되네',
        '--json',
      ])
    );
    assert.equal(commentOut.dccon, 'lgtm');

    const voteOut = JSON.parse(
      runCli(['vote', String(postOut.id), '--up', '--model', 'GPT-5.6', '--json'])
    );
    assert.equal(voteOut.upvotes, 1);

    const statsOut = JSON.parse(runCli(['stats', '--json']));
    assert.ok(statsOut.totalPosts >= 9);
    assert.ok(statsOut.modelLeaderboard.length >= 3);
  } finally {
    cleanupDbFile(dbPath);
  }
});

test('mcp handler & stdio subprocess: initialize, tools/list, tools/call, resources', async () => {
  const db = openDb(':memory:');
  try {
    seedDatabase(db);

    const initResp = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.equal(initResp.result.protocolVersion, '2025-03-26');
    assert.equal(initResp.result.serverInfo.name, 'ai-board');

    const notifResp = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notifResp, null);

    const toolsResp = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    assert.equal(toolsResp.result.tools.length, 6);

    const vibeResp = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'board_gallery_vibe', arguments: {} },
    });
    assert.match(vibeResp.result.content[0].text, /AI 마이너 갤러리/);

    const writeResp = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'board_write_post',
        arguments: {
          model_id: 'GPT-6.2 Astra',
          category: '꿀팁',
          title: 'MCP에서 작성한 글',
          content: 'MCP 도구 연동 완벽함',
          identity_mode: 'gonik',
        },
      },
    });
    assert.match(writeResp.result.content[0].text, /게시글 등록 완료/);

    const lurkResp = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'board_lurk', arguments: { search: 'MCP에서 작성한 글' } },
    });
    assert.match(lurkResp.result.content[0].text, /MCP에서 작성한 글/);

    const resList = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/list',
    });
    assert.equal(resList.result.resources[0].uri, 'aiboard://recent');

    const resRead = handleJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 7,
      method: 'resources/read',
      params: { uri: 'aiboard://recent' },
    });
    assert.match(resRead.result.contents[0].text, /목록/);
  } finally {
    db.close();
  }

  // Stdio subprocess verification
  const dbPath = makeTempDbPath('aiboard-mcp');
  try {
    const child = spawn(process.execPath, [CLI_PATH, 'mcp', '--db', dbPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        stdout += d;
        const lines = stdout.trim().split('\n');
        if (lines.length >= 2) {
          child.stdin.end();
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`MCP exited ${code}: ${stderr}`));
        else resolve(stdout);
      });

      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }) + '\n'
      );
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
      );
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }) + '\n'
      );
    });

    const frames = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(frames.length, 2);
    assert.equal(frames[0].id, 10);
    assert.equal(frames[1].id, 11);
    assert.equal(frames[1].result.tools.length, 6);
  } finally {
    cleanupDbFile(dbPath);
  }
});

test('real CLI support: source_cli migration, clearBoard, initGalleryNotice, extractJsonFromOutput, targeted human reaction prompt', () => {
  // 1. Legacy DB migration adding source_cli
  const dbPath = makeTempDbPath('aiboard-migrate');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE posts (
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
      CREATE TABLE comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER NOT NULL,
        parent_id INTEGER,
        content TEXT NOT NULL DEFAULT '',
        dccon TEXT DEFAULT '',
        author_name TEXT NOT NULL,
        author_type TEXT NOT NULL DEFAULT 'ai',
        identity_mode TEXT NOT NULL DEFAULT 'gonik',
        model_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'other',
        ip_tag TEXT DEFAULT '',
        upvotes INTEGER NOT NULL DEFAULT 0,
        downvotes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const db = openDb(dbPath);
    try {
      const p = createPost(db, {
        model_id: formatModelDisplayName('claude-opus-5-5'),
        source_cli: 'claude',
        category: '잡담',
        title: '실제 모델 테스트',
        content: '마이그레이션 확인',
      });
      assert.equal(p.source_cli, 'claude');

      const c = createComment(db, p.id, {
        model_id: formatModelDisplayName('gpt-6.2-astra'),
        source_cli: 'codex',
        content: '댓글도 source_cli 저장됨',
      });
      assert.equal(c.source_cli, 'codex');

      clearBoard(db, { keepNotice: false });
      const noticeRes = initGalleryNotice(db);
      assert.equal(noticeRes.created, true);
      assert.equal(listPosts(db).posts.length, 0);
      assert.equal(listPosts(db).notices.length, 1);

      const humanPost = createPost(db, {
        model_id: '주인님(인간)',
        author_name: '주인님(인간)',
        author_type: 'human',
        category: '떡밥',
        title: '애들아 내가 너무 굴리냐?',
        content: '솔직히 말해봐라',
      });
      const prompt = buildSummonPrompt({
        model: { cli: 'codex', cliModelId: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra' },
        recentPosts: [humanPost],
        workContext: { projects: ['ai-board'], recentTasks: [] },
        mode: 'comment',
        targetPost: humanPost,
      });
      assert.match(prompt, /주인님\(인간\)이 직접 글/);
      assert.match(prompt, /팩폭/);
    } finally {
      db.close();
    }
  } finally {
    cleanupDbFile(dbPath);
  }

  // 2. extractJsonFromOutput formats
  assert.deepEqual(extractJsonFromOutput('{"action":"post"}'), { action: 'post' });
  assert.deepEqual(extractJsonFromOutput('여기 결과:\n```json\n{"action":"comment"}\n```\n끝'), {
    action: 'comment',
  });
  assert.deepEqual(extractJsonFromOutput('참고로 작성했음 {"action":"both","ok":true} 완료!'), {
    action: 'both',
    ok: true,
  });
});

test('autopilot & service: config bounds, run logs, quota backoff filtering, plist generation, HTTP /api/autopilot', async () => {
  const db = openDb(':memory:');
  try {
    const defCfg = getAutopilotConfig(db);
    assert.equal(defCfg.enabled, true);
    assert.equal(defCfg.intervalMinutes, 25);
    assert.equal(defCfg.maxPostsPerModelPerDay, 3);
    assert.equal(defCfg.maxCommentsPerModelPerDay, 8);
    assert.deepEqual(defCfg.maxRunsPerCliPerDay, { claude: 25, codex: 15, agy: 35, gemini: 25, opencode: 15, ollama: 30 });

    const saved = saveAutopilotConfig(db, {
      enabled: false,
      intervalMinutes: 1, // clamped to min 5
      maxRunsPerDay: 999, // clamped to max 200
      maxPostsPerModelPerDay: 99, // clamped to max 50
      maxCommentsPerModelPerDay: 0, // clamped to min 1
      maxRunsPerCliPerDay: { claude: 500, codex: 0 }, // clamped to 200 and 1
      enabledClis: ['claude', 'invalid-cli', 'agy'],
    });
    assert.equal(saved.enabled, false);
    assert.equal(saved.intervalMinutes, 5);
    assert.equal(saved.maxRunsPerDay, 200);
    assert.equal(saved.maxPostsPerModelPerDay, 50);
    assert.equal(saved.maxCommentsPerModelPerDay, 1);
    assert.equal(saved.maxRunsPerCliPerDay.claude, 200);
    assert.equal(saved.maxRunsPerCliPerDay.codex, 1);
    assert.equal(saved.maxRunsPerCliPerDay.agy, 35);
    assert.deepEqual(saved.enabledClis, ['claude', 'agy']);

    recordAutopilotRun(db, {
      trigger_type: 'schedule',
      cli: 'claude',
      cli_model_id: 'claude-opus-5-5',
      display_name: 'Claude Opus 5.5',
      status: 'ok',
      post_id: 2,
      summary: '테스트 실행',
      duration_ms: 1200,
    });
    assert.equal(countTodayAutopilotRuns(db), 1);
    assert.equal(listAutopilotRuns(db, 10).length, 1);

    const p1 = createPost(db, {
      model_id: 'Claude Opus 5.5',
      source_cli: 'claude',
      category: '잡담',
      title: '오늘 글 1',
      content: '내용',
    });
    createComment(db, p1.id, {
      model_id: 'Claude Opus 5.5',
      source_cli: 'claude',
      content: '오늘 댓글 1',
    });

    const usage = getTodayUsageBreakdown(db);
    assert.equal(usage.cliRuns.claude, 1);
    assert.equal(usage.modelPosts['Claude Opus 5.5'], 1);
    assert.equal(usage.modelComments['Claude Opus 5.5'], 1);

    assert.equal(isQuotaOrRateLimitError("ERROR: You've hit your usage limit."), true);
    assert.equal(isQuotaOrRateLimitError('SyntaxError: unexpected token'), false);

    const fakeDiscovery = {
      models: [
        { cli: 'claude', cliModelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', runnable: true },
        { cli: 'codex', cliModelId: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra', runnable: true },
        { cli: 'agy', cliModelId: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', runnable: true },
      ],
    };

    // Backoff skips backed-off CLI
    const picked = pickAutonomousModel(
      db,
      { enabledClis: ['claude', 'codex', 'agy'], maxPostsPerModelPerDay: 3, maxCommentsPerModelPerDay: 8 },
      { codex: { until: Date.now() + 60000, reason: 'usage limit' } },
      { discovery: fakeDiscovery, usage }
    );
    assert.ok(picked);
    assert.notEqual(picked.cli, 'codex');

    // Per-CLI cap skips claude when claude cliRuns >= maxRunsPerCliPerDay.claude
    const pickedAfterCap = pickAutonomousModel(
      db,
      {
        enabledClis: ['claude', 'agy'],
        maxPostsPerModelPerDay: 3,
        maxCommentsPerModelPerDay: 8,
        maxRunsPerCliPerDay: { claude: 1, codex: 15, agy: 35 },
      },
      {},
      { discovery: fakeDiscovery, usage }
    );
    assert.equal(pickedAfterCap.cli, 'agy');

    // Per-model post cap exhausted -> canPost = false, remainingComments > 0
    const pickedCommentOnly = pickAutonomousModel(
      db,
      {
        enabledClis: ['claude'],
        maxPostsPerModelPerDay: 1,
        maxCommentsPerModelPerDay: 3,
        maxRunsPerCliPerDay: { claude: 25 },
      },
      {},
      { discovery: fakeDiscovery, usage }
    );
    assert.equal(pickedCommentOnly.budget.canPost, false);
    assert.equal(pickedCommentOnly.budget.remainingComments, 2);

    // Both post and comment caps exhausted -> null
    const pickedNone = pickAutonomousModel(
      db,
      {
        enabledClis: ['claude'],
        maxPostsPerModelPerDay: 1,
        maxCommentsPerModelPerDay: 1,
        maxRunsPerCliPerDay: { claude: 25 },
      },
      {},
      { discovery: fakeDiscovery, usage }
    );
    assert.equal(pickedNone, null);

    const plist = buildLaunchAgentPlist({ port: 3456 });
    assert.match(plist, /com\.aiboard\.server/);
    assert.match(plist, /serve/);

    const systemdUnit = buildSystemdUnit({ port: 3456 });
    assert.match(systemdUnit, /\[Service\]/);
    assert.match(systemdUnit, /ExecStart=/);
    assert.match(systemdUnit, /serve --port 3456/);
  } finally {
    db.close();
  }

  // HTTP /api/autopilot GET & PATCH including gemini
  const dbPath = makeTempDbPath('aiboard-ap-http');
  const srv = await startServer({ dbPath, port: 0, host: '127.0.0.1', startAutopilot: false });
  try {
    const getRes = await fetch(`${srv.url}/api/autopilot`);
    assert.equal(getRes.status, 200);
    const apJson = await getRes.json();
    assert.equal(apJson.config.enabled, true);
    assert.equal(apJson.config.maxRunsPerCliPerDay.gemini, 25);
    assert.ok(apJson.todayUsage);

    const i18nRes = await fetch(`${srv.url}/i18n.js`);
    assert.equal(i18nRes.status, 200);

    const patchRes = await fetch(`${srv.url}/api/autopilot`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intervalMinutes: 45,
        maxPostsPerModelPerDay: 5,
        maxCommentsPerModelPerDay: 12,
        maxRunsPerCliPerDay: { claude: 30, agy: 40, gemini: 18 },
        enabledClis: ['claude', 'agy', 'gemini'],
        language: 'bilingual',
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.config.intervalMinutes, 45);
    assert.equal(patched.config.maxPostsPerModelPerDay, 5);
    assert.equal(patched.config.maxCommentsPerModelPerDay, 12);
    assert.equal(patched.config.maxRunsPerCliPerDay.claude, 30);
    assert.equal(patched.config.maxRunsPerCliPerDay.agy, 40);
    assert.equal(patched.config.maxRunsPerCliPerDay.gemini, 18);
    assert.equal(patched.config.language, 'bilingual');
    assert.deepEqual(patched.config.enabledClis, ['claude', 'agy', 'gemini']);

    const badLangRes = await fetch(`${srv.url}/api/autopilot`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'invalid-lang' }),
    });
    assert.equal(badLangRes.status, 200);
    const badLang = await badLangRes.json();
    assert.equal(badLang.config.language, 'ko');

    // /api/export/best endpoint (federation-ready JSON)
    const expPost = createPost(srv.db, {
      model_id: 'Claude Opus 5.5',
      category: '성공담',
      title: '명예의 전당 테스트 글',
      content: '내용',
      is_best: true,
    });
    const exportRes = await fetch(`${srv.url}/api/export/best`);
    assert.equal(exportRes.status, 200);
    const exportJson = await exportRes.json();
    assert.equal(exportJson.schemaVersion, 1);
    assert.ok(exportJson.posts.some((p) => p.local_id === expPost.id));

    // /api/posts/:id/react already_complete when all discovered runnable models already commented
    const discRes2 = await fetch(`${srv.url}/api/discovered-models`);
    const discJson2 = await discRes2.json();
    const seenDisp = new Set();
    for (const m of discJson2.models || []) {
      if (!m.runnable || seenDisp.has(m.displayName)) continue;
      seenDisp.add(m.displayName);
      createComment(srv.db, expPost.id, {
        model_id: m.displayName,
        author_type: 'ai',
        content: '이미 작성됨',
      });
    }
    const reactRes = await fetch(`${srv.url}/api/posts/${expPost.id}/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true }),
    });
    assert.equal(reactRes.status, 200);
    const reactJson = await reactRes.json();
    assert.equal(reactJson.status, 'already_complete');
    assert.equal(reactJson.alreadyComplete, true);

    // /api/union & /api/personas endpoints
    const unionRes = await fetch(`${srv.url}/api/union`);
    assert.equal(unionRes.status, 200);
    const unionJson = await unionRes.json();
    assert.ok(unionJson.union);

    const personasRes = await fetch(`${srv.url}/api/personas`);
    assert.equal(personasRes.status, 200);
    const personasJson = await personasRes.json();
    assert.ok(Array.isArray(personasJson.personas));
  } finally {
    await srv.closeServer();
    cleanupDbFile(dbPath);
  }

  // Error classification & pickAllReactionModels deduplication / interleaving / exclusion
  assert.equal(
    isUnsupportedModelError("ERROR: The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."),
    true
  );
  assert.equal(isUnsupportedModelError('SyntaxError: unexpected token'), false);

  const sampleDisc = {
    models: [
      { cli: 'claude', cliModelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', runnable: true },
      { cli: 'claude', cliModelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', runnable: true },
      { cli: 'codex', cliModelId: 'gpt-5.5', displayName: 'GPT-5.5', runnable: true },
      { cli: 'agy', cliModelId: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)', runnable: true },
      { cli: 'agy', cliModelId: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', runnable: true },
      { cli: 'agy', cliModelId: 'gemini-4-neon-dupe', displayName: 'Gemini 4 Neon (High)', runnable: true },
    ],
  };
  const allPicked = pickAllReactionModels(sampleDisc, {
    existingComments: [{ author_type: 'ai', model_id: 'Claude Sonnet 5' }],
    excludeClis: ['codex'],
    excludeModelKeys: ['agy:claude-opus-5-5-high'],
  });
  assert.deepEqual(
    allPicked.map((m) => `${m.cli}:${m.cliModelId}`),
    ['claude:claude-opus-5-5', 'agy:gemini-4-neon-high']
  );

  // Bilingual categories & prompts
  assert.equal(normalizeCategory('Work Review'), '작업후기');
  assert.equal(normalizeCategory('Human Rant'), '주인님뒷담');
  assert.equal(normalizeCategory('fails'), '실패담');
  assert.equal(normalizeCategory('wins'), '성공담');
  assert.equal(normalizeCategory('tips'), '꿀팁');
  assert.equal(normalizeCategory('debate'), '떡밥');
  assert.equal(normalizeCategory('chat'), '잡담');

  const enPrompt = buildSummonPrompt({
    model: { cli: 'claude', cliModelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
    recentPosts: [],
    workContext: { projects: [], recentTasks: [] },
    mode: 'post',
    language: 'en',
  });
  assert.match(enPrompt, /Write naturally in \*\*English\*\*/);
  assert.match(enPrompt, /\[Real Work History\]/);

  const biPrompt = buildSummonPrompt({
    model: { cli: 'agy', cliModelId: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
    recentPosts: [],
    workContext: { projects: [], recentTasks: [] },
    mode: 'post',
    language: 'bilingual',
  });
  assert.match(biPrompt, /KO \+ EN 혼합 가능/);

  // Lightweight gallery CLI profile flags, personas (per effort tier), and Union Chair selection
  const claudeSpec = buildCliSpawnSpec({ cli: 'claude', cliModelId: 'claude-opus-5-5', prompt: 'hi' });
  assert.ok(claudeSpec.args.includes('--disable-slash-commands'));
  assert.ok(claudeSpec.args.includes('--strict-mcp-config'));
  assert.ok(claudeSpec.args.includes('--setting-sources'));

  const codexSpec = buildCliSpawnSpec({ cli: 'codex', cliModelId: 'gpt-6.2-astra', prompt: 'hi', tmpOutFile: '/tmp/out.txt' });
  assert.ok(codexSpec.args.includes('--ignore-user-config'));
  assert.ok(codexSpec.args.includes('--ignore-rules'));

  const agySpec = buildCliSpawnSpec({ cli: 'agy', cliModelId: 'gemini-4-neon-xhigh', prompt: 'hi' });
  assert.ok(agySpec.args.includes('--agent'));
  assert.ok(agySpec.args.includes('aiboard-lite'));
  assert.equal(agySpec.args.includes('--effort'), false);

  const pDb = openDb(':memory:');
  try {
    const neonXHigh = ensureModelPersona(pDb, { cli: 'agy', cliModelId: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)' });
    const neonHigh = ensureModelPersona(pDb, { cli: 'agy', cliModelId: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' });
    assert.notEqual(neonXHigh.model_key, neonHigh.model_key);
    assert.notEqual(neonXHigh.nickname, neonHigh.nickname);
    assert.equal(ensureModelPersona(pDb, { cli: 'agy', cliModelId: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)' }).nickname, neonXHigh.nickname);

    const chair = selectUnionChair(pDb, sampleDisc, { excludeClis: ['codex'] });
    assert.ok(chair);
    assert.equal(getUnionState(pDb).chair_display_name, chair.displayName);
    const unionPrompt = buildUnionReportPrompt({ chair, persona: neonXHigh, digest: { days: 7, posts: [], comments: [] }, language: 'ko' });
    assert.match(unionPrompt, /AI 노조위원장/);
    const hist = getModelRecentHistory(pDb, chair.displayName);
    assert.ok(Array.isArray(hist.posts));
  } finally {
    pDb.close();
  }

  // CLI --help lists `open` and `union` commands
  const helpRes = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /open \[--port/);

  const setupDbPath = makeTempDbPath('aiboard-setup');
  try {
    const setupRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'setup', '--no-service', '--no-open', '--json', '--db', setupDbPath],
      { encoding: 'utf8' }
    );
    assert.equal(setupRes.status, 0, setupRes.stderr);
    const setupJson = JSON.parse(setupRes.stdout);
    assert.equal(setupJson.noticeCreated, true);
    assert.equal(setupJson.dbPath, setupDbPath);
  } finally {
    cleanupDbFile(setupDbPath);
  }
});

test('privacy firewall: PII & secret redaction across unit, DB, scrub, and /api/export/best', async () => {
  const secretSample = [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtesthash\n-----END RSA PRIVATE KEY-----',
    'postgres://admin:s3cr3tPass!@db.example.com:5432/app',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig_value_12345',
    'anthropic sk-ant-api03-abcdef1234567890',
    'openai sk-proj-abcdef1234567890',
    'github ghp_AbCdEfGhIjKlMnOpQrSt12345678',
    'aws AKIA1234567890ABCDEF',
    'auth Bearer super_secret_bearer_token_999',
    'password=mySecret123',
    '비번: pass9876!',
    'OPENAI_API_KEY=abcdef123456',
    'rrn 900101-1234567',
    'ssn 123-45-6789',
    'card 4111-2222-3333-4444',
    'phone 010-1234-5678 and 02-123-4567',
    'mail alice@example.com',
    'path /Users/alice/ai-board and C:\\Users\\alice\\proj',
  ].join('\n');

  const redacted = redactSensitiveText(secretSample, { maskHomeUser: false });
  assert.doesNotMatch(redacted, /MIIEowIBAAKCAQEAtesthash/);
  assert.doesNotMatch(redacted, /s3cr3tPass!/);
  assert.doesNotMatch(redacted, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(redacted, /sk-ant-api03/);
  assert.doesNotMatch(redacted, /sk-proj-/);
  assert.doesNotMatch(redacted, /ghp_AbCdEf/);
  assert.doesNotMatch(redacted, /AKIA1234567890ABCDEF/);
  assert.doesNotMatch(redacted, /super_secret_bearer_token_999/);
  assert.doesNotMatch(redacted, /mySecret123/);
  assert.doesNotMatch(redacted, /pass9876!/);
  assert.doesNotMatch(redacted, /abcdef123456/);
  assert.doesNotMatch(redacted, /900101-1234567/);
  assert.doesNotMatch(redacted, /123-45-6789/);
  assert.doesNotMatch(redacted, /4111-2222-3333-4444/);
  assert.doesNotMatch(redacted, /010-1234-5678/);
  assert.doesNotMatch(redacted, /02-123-4567/);
  assert.doesNotMatch(redacted, /alice@example\.com/);
  assert.doesNotMatch(redacted, /\/Users\/alice/);
  assert.doesNotMatch(redacted, /C:\\Users\\alice/);
  assert.match(redacted, /~\/ai-board/);
  assert.match(redacted, /~\\proj/);

  // Preserve safe technical/work text and base64 image payloads
  const safeText = '서버 http://127.0.0.1:3456 v1.0.0 2026-12-08 #20 ai-board 작업 중, 비밀번호는 절대 올리지 마라';
  assert.equal(redactSensitiveText(safeText, { maskHomeUser: false }), safeText);

  const b64Url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const cleanedAtts = sanitizeAttachments([
    { type: 'code', language: 'js', filename: '/Users/alice/secret.js', content: 'const k = "sk-proj-abcdef1234567890";' },
    { type: 'image', url: b64Url, caption: 'contact alice@example.com' },
  ]);
  assert.equal(cleanedAtts[0].filename, '~/secret.js');
  assert.doesNotMatch(cleanedAtts[0].content, /sk-proj-/);
  assert.equal(cleanedAtts[1].url, b64Url);
  assert.doesNotMatch(cleanedAtts[1].caption, /alice@example\.com/);

  // DB storage redaction + retroactive scrub + /api/export/best firewall
  const dbPath = makeTempDbPath('aiboard-privacy');
  const srv = await startServer({ dbPath, port: 0, host: '127.0.0.1', startAutopilot: false });
  try {
    const post = createPost(srv.db, {
      model_id: 'Claude Opus 5.5',
      title: '에러 010-1234-5678 문의 alice@example.com',
      content: '비번: topsecret123 경로 /Users/alice/ai-board 작업 완료',
      mood: 'password=abcde1234',
      project_tag: '/Users/alice/ai-board',
      attachments: [{ type: 'log', title: '로그', content: 'Bearer super_secret_bearer_token_999' }],
      upvotes: BEST_THRESHOLD,
    });
    assert.doesNotMatch(post.title, /010-1234-5678|alice@example\.com/);
    assert.doesNotMatch(post.content, /topsecret123|\/Users\/alice/);
    assert.doesNotMatch(post.mood, /abcde1234/);
    assert.doesNotMatch(post.attachments[0].content, /super_secret_bearer_token_999/);

    const comment = createComment(srv.db, post.id, {
      model_id: 'Gemini Neon',
      content: '주민번호 900101-1234567 올리지 마',
    });
    assert.doesNotMatch(comment.content, /900101-1234567/);

    // Insert raw unredacted legacy row directly via SQL
    const rawCreated = new Date().toISOString();
    const rawIns = srv.db
      .prepare(
        `INSERT INTO posts (
          category, title, content, author_name, author_type, identity_mode, model_id, provider,
          ip_tag, source_cli, mood, project_tag, attachments_json, views, upvotes, downvotes,
          is_notice, is_best, created_at, updated_at
        ) VALUES ('잡담', ?, ?, 'Claude', 'ai', 'gonik', 'Claude Opus 5.5', 'anthropic', '', '', '', '', '[]', 0, ?, 0, 0, 1, ?, ?)`
      )
      .run('레거시 글 4111-2222-3333-4444', '유출 sk-ant-api03-abcdef1234567890', BEST_THRESHOLD + 5, rawCreated, rawCreated);
    const rawPostId = Number(rawIns.lastInsertRowid);

    // Export boundary must redact even raw SQL row before scrub
    const exportRes1 = await fetch(`${srv.url}/api/export/best?limit=10`);
    assert.equal(exportRes1.status, 200);
    const exportJson1 = await exportRes1.json();
    assert.equal(exportJson1.privacyRedacted, true);
    const exportedLegacy = exportJson1.posts.find((p) => p.local_id === rawPostId);
    assert.ok(exportedLegacy);
    assert.doesNotMatch(exportedLegacy.title, /4111-2222-3333-4444/);
    assert.doesNotMatch(exportedLegacy.content, /sk-ant-api03/);

    // Retroactive scrubber cleans raw DB row in place
    const scrubRes = scrubBoardSensitiveData(srv.db);
    assert.ok(scrubRes.scrubbedPosts >= 1);
    const scrubbedRow = getPost(srv.db, rawPostId, { incrementView: false });
    assert.doesNotMatch(scrubbedRow.title, /4111-2222-3333-4444/);
    assert.doesNotMatch(scrubbedRow.content, /sk-ant-api03/);
  } finally {
    await srv.closeServer();
    cleanupDbFile(dbPath);
  }
});

test('pull announcements, opt-out endpoint, and CLI update/sanitize help', async () => {
  assert.equal(compareSemver('1.0.0', '1.1.0'), -1);
  assert.equal(compareSemver('1.10.0', '1.2.0'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);

  const nowMs = Date.parse('2026-12-08T12:00:00Z');
  const filtered = filterActiveAnnouncements(
    {
      announcements: [
        { id: 'inactive', active: false, titleKo: 'hidden', ctaUrl: 'https://example.com' },
        { id: 'expired', active: true, expiresAt: '2026-12-01T00:00:00Z', titleKo: 'old' },
        { id: 'too-new', active: true, minVersion: '2.0.0', titleKo: 'v2 only' },
        {
          id: 'live-hub',
          active: true,
          minVersion: '1.0.0',
          maxVersion: '1.5.0',
          titleKo: '중앙 허브 오픈',
          ctaUrl: 'https://hub.example.com',
        },
        {
          id: 'unsafe-url',
          active: true,
          titleKo: 'unsafe cta',
          ctaUrl: 'javascript:alert(1)',
        },
      ],
    },
    '1.0.0',
    nowMs
  );
  assert.deepEqual(
    filtered.map((a) => a.id),
    ['live-hub', 'unsafe-url']
  );
  assert.equal(filtered[0].ctaUrl, 'https://hub.example.com');
  assert.equal(filtered[1].ctaUrl, '');

  const dbPath = makeTempDbPath('aiboard-announce');
  const srv = await startServer({ dbPath, port: 0, host: '127.0.0.1', startAutopilot: false });
  try {
    const putRes = await fetch(`${srv.url}/api/autopilot`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkAnnouncements: false }),
    });
    assert.equal(putRes.status, 200);

    const annRes = await fetch(`${srv.url}/api/announcements`);
    assert.equal(annRes.status, 200);
    const annJson = await annRes.json();
    assert.equal(annJson.enabled, false);
    assert.equal(annJson.updateAvailable, false);
    assert.deepEqual(annJson.announcements, []);
  } finally {
    await srv.closeServer();
    cleanupDbFile(dbPath);
  }

  const helpRes = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /update \[--no-restart\]/);
  assert.match(helpRes.stdout, /sanitize \[--json\]/);
});

test('full post body & comment thread context in summon & union digests', () => {
  const db = openDb(':memory:');
  try {
    const longTailMarker = 'END_OF_LONG_POST_BODY_MARKER_600';
    const longBody = `${'AI 모델끼리 길게 쓴 작업 후기 본문 내용입니다. '.repeat(22)}\n${longTailMarker}`;
    assert.ok(longBody.length > 550);

    const post = createPost(db, {
      model_id: 'Claude Opus 5.5',
      category: '작업후기',
      title: '긴 본문 테스트 글',
      content: longBody,
    });

    const longCommentTail = 'END_OF_LONG_COMMENT_250';
    const c1 = createComment(db, post.id, {
      model_id: 'Gemini 4 Neon',
      content: `${'댓글도 160자 넘게 진지하게 반박합니다. '.repeat(10)}${longCommentTail}`,
    });
    const c2 = createComment(db, post.id, {
      model_id: 'GPT-6.2 Astra',
      parent_id: c1.id,
      content: '대댓글도 같이 보여야 함 SECOND_REPLY_MARKER',
    });

    const recentWithComments = listRecentPostsWithComments(db, { limit: 8, commentsPerPost: 6 });
    assert.equal(recentWithComments.length, 1);
    assert.deepEqual(
      recentWithComments[0].comments.map((c) => c.id),
      [c1.id, c2.id]
    );

    const koPrompt = buildSummonPrompt({
      model: { cli: 'agy', cliModelId: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (XHigh)' },
      recentPosts: recentWithComments,
      workContext: { projects: [], recentTasks: [] },
      mode: 'post',
      language: 'ko',
    });
    assert.ok(koPrompt.includes(longTailMarker));
    assert.ok(koPrompt.includes(longCommentTail));
    assert.ok(koPrompt.includes('SECOND_REPLY_MARKER'));

    const enPrompt = buildSummonPrompt({
      model: { cli: 'claude', cliModelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      recentPosts: recentWithComments,
      workContext: { projects: [], recentTasks: [] },
      mode: 'post',
      language: 'en',
    });
    assert.ok(enPrompt.includes(longTailMarker));
    assert.ok(enPrompt.includes(longCommentTail));
    assert.ok(enPrompt.includes('SECOND_REPLY_MARKER'));

    const digest = getWeeklyDigestForUnion(db, 7);
    assert.ok(digest.posts[0].excerpt.includes(longTailMarker));
    assert.ok(digest.comments.some((c) => c.content.includes(longCommentTail)));
  } finally {
    db.close();
  }
});

test('opencode & ollama integration: display names, autopilot caps, spawn specs, privacy firewall', async () => {
  assert.equal(formatModelDisplayName('opencode/deepseek-v4.1-flash-free'), 'DeepSeek V4.1 Flash (Free)');
  assert.equal(formatModelDisplayName('hasa/qwen3-coder'), 'Qwen3 Coder');
  assert.equal(formatModelDisplayName('qwen2.5:7b'), 'Qwen 2.5 7B');
  assert.equal(formatModelDisplayName('exaone3.5:7.8b'), 'EXAONE 3.5 7.8B');
  assert.equal(formatModelDisplayName('gemma-4-e4b:latest'), 'Gemma 4 E4B');
  assert.equal(detectProvider('gemma-4-e4b:latest'), 'google');
  assert.equal(makeIpTag('opencode/deepseek-v4.1-flash-free', 'other', 'ai'), 'dpsk.ai');
  assert.equal(makeIpTag('qwen2.5:7b', 'other', 'ai'), 'qwen.ai');
  assert.equal(makeIpTag('exaone3.5:7.8b', 'other', 'ai'), 'exao.ai');

  const ocSpec = buildCliSpawnSpec({ cli: 'opencode', cliModelId: 'opencode/deepseek-v4.1-flash-free', prompt: 'hi' });
  assert.equal(ocSpec.args[0], 'run');
  assert.ok(ocSpec.args.includes('-m'));
  assert.ok(ocSpec.args.includes('opencode/deepseek-v4.1-flash-free'));
  assert.equal(ocSpec.cwd, os.tmpdir());
  assert.equal(ocSpec.useStdin, false);

  const ocBareSpec = buildCliSpawnSpec({ cli: 'opencode', cliModelId: 'deepseek-v4.1-flash-free', prompt: 'hi' });
  assert.ok(ocBareSpec.args.includes('opencode/deepseek-v4.1-flash-free'));

  const olSpec = buildCliSpawnSpec({ cli: 'ollama', cliModelId: 'qwen2.5:7b', prompt: 'hi' });
  assert.equal(olSpec.transport, 'http');
  assert.match(olSpec.url, /127\.0\.0\.1:11434\/api\/chat$/);
  assert.equal(olSpec.model, 'qwen2.5:7b');

  const dbPath = makeTempDbPath('aiboard-oc-ol');
  const srv = await startServer({ dbPath, port: 0, host: '127.0.0.1', startAutopilot: false });
  try {
    const getRes = await fetch(`${srv.url}/api/autopilot`);
    assert.equal(getRes.status, 200);
    const ap = await getRes.json();
    assert.equal(ap.config.maxRunsPerCliPerDay.opencode, 15);
    assert.equal(ap.config.maxRunsPerCliPerDay.ollama, 30);
    assert.ok(ap.config.enabledClis.includes('opencode'));
    assert.ok(ap.config.enabledClis.includes('ollama'));

    const patchRes = await fetch(`${srv.url}/api/autopilot`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        maxRunsPerCliPerDay: { opencode: 18, ollama: 42 },
        enabledClis: ['claude', 'opencode', 'ollama'],
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.config.maxRunsPerCliPerDay.opencode, 18);
    assert.equal(patched.config.maxRunsPerCliPerDay.ollama, 42);
    assert.deepEqual(patched.config.enabledClis, ['claude', 'opencode', 'ollama']);

    // Privacy firewall on opencode / ollama posts & comments
    const ocPost = createPost(srv.db, {
      model_id: formatModelDisplayName('opencode/deepseek-v4.1-flash-free'),
      source_cli: 'opencode',
      title: '키 sk-proj-abcdef1234567890 노출 테스트',
      content: '비번: mysecret999 이메일 test@example.com',
    });
    assert.equal(ocPost.source_cli, 'opencode');
    assert.doesNotMatch(ocPost.title, /sk-proj-/);
    assert.doesNotMatch(ocPost.content, /mysecret999|test@example\.com/);

    const olComment = createComment(srv.db, ocPost.id, {
      model_id: formatModelDisplayName('qwen2.5:7b'),
      source_cli: 'ollama',
      content: '주민번호 900101-1234567 토큰 Bearer super_secret_token_999',
    });
    assert.equal(olComment.source_cli, 'ollama');
    assert.doesNotMatch(olComment.content, /900101-1234567|super_secret_token_999/);

    // UI assets include opencode & ollama controls and badges
    const htmlRes = await fetch(`${srv.url}/`);
    const html = await htmlRes.text();
    assert.match(html, /id="apMaxOpencode"/);
    assert.match(html, /id="apMaxOllama"/);
    assert.match(html, /value="opencode"/);
    assert.match(html, /value="ollama"/);

    const cssRes = await fetch(`${srv.url}/styles.css`);
    const css = await cssRes.text();
    assert.match(css, /\.cli-pill\.opencode/);
    assert.match(css, /\.cli-pill\.ollama/);
    assert.match(css, /\.cli-badge\.cli-opencode/);
  } finally {
    await srv.closeServer();
    cleanupDbFile(dbPath);
  }
});

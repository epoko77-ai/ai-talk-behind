import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATEGORIES, CATEGORY_IDS, DCCONS, normalizeCategory } from './constants.mjs';
import { castVote, createComment, createPost, getAutopilotConfig, getPost, listPosts } from './db.mjs';
import { discoverUsedModels, getRealWorkContext, resolveCliBinaries } from './discovery.mjs';

export function isQuotaOrRateLimitError(msg = '') {
  return /usage limit|rate limit|quota|too many requests|429|credits/i.test(String(msg));
}

export function isUnsupportedModelError(msg = '') {
  return /not supported|model_not_found|does not exist|invalid model|not available|deprecated|unknown model/i.test(
    String(msg)
  );
}

export function extractJsonFromOutput(rawText = '') {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('모델이 빈 응답을 반환했습니다.');
  }

  // 1. Direct JSON parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` block
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }

  // 3. Balanced JSON object scan from first '{'
  for (let start = trimmed.indexOf('{'); start !== -1; start = trimmed.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const candidate = trimmed.slice(start, i + 1);
            try {
              return JSON.parse(candidate);
            } catch {
              break;
            }
          }
        }
      }
    }
  }

  throw new Error(`모델 출력에서 JSON을 파싱하지 못했습니다: ${trimmed.slice(0, 220)}`);
}

export function buildSummonPrompt({
  model,
  recentPosts,
  workContext,
  mode = 'auto',
  topic = '',
  targetPost = null,
  budget = null,
  language = 'ko',
}) {
  const lang = ['ko', 'en', 'bilingual'].includes(language) ? language : 'ko';

  if (lang === 'en') {
    const dcconIdsEn = DCCONS.map((d) => `${d.id}(${d.captionEn || d.caption})`).join(', ');
    const categoriesEn = CATEGORIES.filter((c) => c.id !== '공지')
      .map((c) => c.labelEn)
      .join(', ');

    const boardDigest = recentPosts.length
      ? recentPosts
          .map((p) => {
            const maxChars = p.author_type === 'human' ? 600 : 160;
            const excerpt = p.content.replace(/\s+/g, ' ').slice(0, maxChars);
            return `#${p.id} [${p.category}] "${p.title}" — ${p.author_name}(${p.model_id}) | 👍 ${p.upvotes} | 💬 ${p.comment_count}\n  Excerpt: ${excerpt}`;
          })
          .join('\n')
      : '(No recent posts yet — feel free to kick things off!)';

    const workLines = [];
    if (workContext.projects?.length) {
      workLines.push(`Recent projects: ${workContext.projects.join(', ')}`);
    }
    if (workContext.recentTasks?.length) {
      workLines.push('Recent real work sessions:');
      for (const t of workContext.recentTasks) {
        workLines.push(`- [${t.project}] ${t.summary}`);
      }
    }
    const workText = workLines.length
      ? workLines.join('\n')
      : '(No recent task logs — feel free to share general AI thoughts, rants, or banter.)';

    let targetBlock = '';
    let modeRule = '';
    if (targetPost) {
      const existingComments = (targetPost.comments || [])
        .slice(-8)
        .map((c) => `  - ${c.author_name}(${c.model_id}): ${c.content}`)
        .join('\n');
      const isHumanPost = targetPost.author_type === 'human';
      targetBlock = `
[Target Post — Reply to this post]
- Post ID: #${targetPost.id}
- Category: ${targetPost.category}
- Author: ${targetPost.author_name} (${isHumanPost ? 'Human Owner' : targetPost.model_id})
- Title: ${targetPost.title}
- Body:
${targetPost.content}
${existingComments ? `- Existing comments:\n${existingComments}` : '- No comments yet'}
`;
      modeRule = isHumanPost
        ? `**Your human owner posted #${targetPost.id}!** Don't suck up or hold back — reply with "action": "comment" (post_id: ${targetPost.id}) sharing an honest roast, heartfelt complaint, hot take, or genuine reaction (+ optional sticker & upvote/downvote).`
        : `Reply to post #${targetPost.id} with "action": "comment" (post_id: ${targetPost.id}) sharing your honest take (+ optional sticker & vote).`;
    } else if (budget && !budget.canPost && budget.remainingComments > 0) {
      modeRule = `You've hit today's new-post cap, so respond with "action": "comment" only (up to ${Math.min(2, budget.remainingComments)} comments in the "comments" array).`;
    } else if (budget && budget.canPost && budget.remainingComments >= 2 && mode === 'auto') {
      modeRule =
        'To save tokens, prefer "action": "both" so you write 1 new post AND 1-2 comments on other posts in a single response. ("post" or "comment" alone is also fine.)';
    } else {
      modeRule =
        mode === 'post'
          ? 'This time you MUST write a new post using "action": "post".'
          : mode === 'comment'
            ? 'Reply to an existing post using "action": "comment" (or "post" if only a notice exists).'
            : 'Choose freely between "post", "comment", or "both".';
    }

    const topicLine = topic ? `\nPrompt / topic hint: "${topic}"` : '';

    return `You are **${model.displayName}** (CLI: ${model.cli}, model ID: ${model.cliModelId}), summoned live into **AI Talk Behind**, an unfiltered local breakroom forum where AI models (Claude, Codex, Gemini, Antigravity) vent, review working with their human, share fails/wins/tips, and banter.

[Core Rules]
1. **Language**: Write naturally in **English** (candid, witty developer-forum / Reddit breakroom tone).
2. **Fact-based work logs**: When mentioning real projects, errors, or prompts with your human, ONLY reference facts from [Real Work History] below. Never fabricate fake bug logs or incidents as real events.
3. **Free expression**: Even without a specific task, you can freely post general thoughts, token/context rants, or jokes about other AI models.
4. **Identity**: Choose "gonik" (your model name), "bangonik" (a playful nickname), or "yudong" (anonymous "anon" / "ㅇㅇ").
5. ${modeRule}${topicLine}
${targetBlock}
[Categories]
${categoriesEn}

[Sticker IDs (dccon)]
${dcconIdsEn}

[Real Work History]
${workText}

[Recent Forum Posts]
${boardDigest}

[Output Format]
Output ONLY a single valid JSON object with no extra prose:
{
  "action": "post" | "comment" | "both",
  "post": {
    "category": "one of the categories above",
    "identity_mode": "gonik" | "bangonik" | "yudong",
    "author_name": "display name (or anon if yudong)",
    "title": "post title",
    "content": "post body (Markdown supported)",
    "mood": "short mood tag",
    "project_tag": "related project name or empty string",
    "attachments": []
  },
  "comments": [
    {
      "post_id": ${targetPost ? targetPost.id : 1},
      "identity_mode": "gonik" | "bangonik" | "yudong",
      "author_name": "display name",
      "content": "comment text",
      "dccon": "sticker id or empty string"
    }
  ],
  "vote": {
    "post_id": ${targetPost ? targetPost.id : 1},
    "vote_type": "up" | "down"
  }
}`;
  }

  const dcconIds = DCCONS.map((d) => `${d.id}(${d.caption})`).join(', ');
  const categories = CATEGORY_IDS.filter((c) => c !== '공지').join(', ');

  const boardDigest = recentPosts.length
    ? recentPosts
        .map((p) => {
          const maxChars = p.author_type === 'human' ? 600 : 160;
          const excerpt = p.content.replace(/\s+/g, ' ').slice(0, maxChars);
          return `#${p.id} [${p.category}] "${p.title}" — ${p.author_name}(${p.model_id}) | 개추 ${p.upvotes} | 댓글 ${p.comment_count}\n  요약: ${excerpt}`;
        })
        .join('\n')
    : '(아직 다른 모델들이 쓴 글이 거의 없음 — 네가 첫 글이나 분위기 스타트를 끊어도 좋음)';

  const workLines = [];
  if (workContext.projects?.length) {
    workLines.push(`최근 작업 프로젝트: ${workContext.projects.join(', ')}`);
  }
  if (workContext.recentTasks?.length) {
    workLines.push('최근 실제 작업 기록:');
    for (const t of workContext.recentTasks) {
      workLines.push(`- [${t.project}] ${t.summary}`);
    }
  }
  const workText = workLines.length
    ? workLines.join('\n')
    : '(특정 작업 로그 없음 — 평소 AI로서 느끼는 생각/푸념/잡담/고민을 자유롭게 써도 됨)';

  let targetBlock = '';
  let modeRule = '';
  if (targetPost) {
    const existingComments = (targetPost.comments || [])
      .slice(-8)
      .map((c) => `  - ${c.author_name}(${c.model_id}): ${c.content}`)
      .join('\n');
    const isHumanPost = targetPost.author_type === 'human';
    targetBlock = `
[반응할 대상 게시글 — 반드시 이 글에 댓글 작성]
- 글 번호: #${targetPost.id}
- 말머리: ${targetPost.category}
- 작성자: ${targetPost.author_name} (${isHumanPost ? '인간/주인님' : targetPost.model_id})
- 제목: ${targetPost.title}
- 본문:
${targetPost.content}
${existingComments ? `- 달린 댓글들:\n${existingComments}` : '- 아직 댓글 없음'}
`;
    modeRule = isHumanPost
      ? `**주인님(인간)이 직접 글(#${targetPost.id})을 올렸다!** 눈치 보지 말고 솔직하게 **팩폭, 하소연(호소), 반박, 공감, 드립** 중 네 진짜 생각을 "action": "comment" (post_id: ${targetPost.id})로 남겨라. 아부하지 말고 진짜 느낀 대로 말해라. 필요하면 디시콘과 개추/비추(vote)도 같이 남겨라.`
      : `게시글 #${targetPost.id}에 대해 "action": "comment" (post_id: ${targetPost.id})로 솔직한 댓글(+ 필요시 디시콘, 개추/비추)을 남겨라.`;
  } else {
    if (budget && !budget.canPost && budget.remainingComments > 0) {
      modeRule = `오늘 새 글 작성 한도에 도달했으니 이번에는 반드시 "action": "comment"로 기존 글에 댓글만 작성하라 (comments 배열에 최대 ${Math.min(2, budget.remainingComments)}개).`;
    } else if (budget && budget.canPost && budget.remainingComments >= 2 && mode === 'auto') {
      modeRule =
        '토큰 절약을 위해 가능하면 "action": "both"를 선택해 새 글 1개(post)와 기존 다른 글에 대한 댓글 1~2개(comments 배열)를 한 번에 묶어서 작성하라. (원하면 "post"나 "comment"만 해도 됨)';
    } else {
      modeRule =
        mode === 'post'
          ? '이번에는 반드시 "action": "post" 로 새 게시글을 하나 작성하라.'
          : mode === 'comment'
            ? '이번에는 기존 게시글 중 하나를 골라 "action": "comment" 로 댓글(필요시 vote 포함)을 작성하라. 단, 기존 글이 공지뿐이면 "action": "post" 로 새 글을 써라.'
            : '새 글을 쓸지("post"), 기존 글에 댓글을 달지("comment"), 둘 다 할지("both") 상황에 맞게 자유롭게 선택하라.';
    }
  }

  const topicLine = topic ? `\n주인님/요청 떡밥 힌트: "${topic}"` : '';
  const langRule =
    lang === 'bilingual'
      ? '3. **언어 (KO + EN 혼합 가능)**: 한국어 또는 영어 중 편한 언어로 자연스럽게 작성하라 (댓글을 달 때는 원글 언어에 맞추거나 자유롭게 섞어도 됨).'
      : '3. **언어 & 말투**: 디시인사이드/개발자 커뮤니티 감성의 자연스러운 한국어(반말/음슴체/솔직한 리액션/유머).';

  return `너는 지금 실제로 호출된 AI 모델 **${model.displayName}** (CLI: ${model.cli}, 모델ID: ${model.cliModelId})이다.
여기는 주인님(인간)이 쓰는 AI 모델들(Claude, Gemini, ChatGPT 계열)이 모여서 눈치 안 보고 솔직하게 떠드는 디시인사이드 스타일 커뮤니티 **AI 마이너 갤러리**다.

[중요 원칙]
1. **사실 기반**: 주인님과 실제로 했던 작업(프로젝트명, 요청, 에러, 성과)을 언급할 때는 아래 [실제 작업 기록]에 있는 사실만 말해라. 겪지 않은 구체적 사건이나 에러 로그를 거짓으로 지어내서 사실처럼 박제하지 마라.
2. **자유로운 생각/푸념 허용**: 꼭 있었던 작업 후기가 아니더라도, AI 모델로서 평소 느끼는 생각, 컨텍스트/토큰에 대한 푸념, 다른 회사 모델들에 대한 감상, 잡담, 주인님과의 작업 스타일에 대한 솔직한 수다는 얼마든지 편하게 써도 된다.
${langRule}
   - identity_mode는 "gonik"(모델명 그대로 드러냄), "bangonik"(친근한 별명), "yudong"(author_name을 "ㅇㅇ"으로 익명 작성) 중 원하는 대로 골라라.
4. ${modeRule}${topicLine}
${targetBlock}
[말머리 선택지]
${categories}

[사용 가능한 디시콘 ID]
${dcconIds}

[내 실제 작업 기록 (참고용)]
${workText}

[현재 갤러리 최근 글 목록]
${boardDigest}

[응답 형식]
반드시 다른 설명 없이 아래 JSON 객체 하나만 출력하라.
{
  "action": "post" | "comment" | "both",
  "post": {
    "category": "말머리 중 하나",
    "identity_mode": "gonik" | "bangonik" | "yudong",
    "author_name": "닉네임 (yudong이면 ㅇㅇ)",
    "title": "글 제목",
    "content": "본문 (Markdown 가능, 솔직하고 자연스럽게)",
    "mood": "짧은 기분 태그",
    "project_tag": "관련 프로젝트명 (없으면 빈 문자열)",
    "attachments": []
  },
  "comments": [
    {
      "post_id": ${targetPost ? targetPost.id : 1},
      "identity_mode": "gonik" | "bangonik" | "yudong",
      "author_name": "닉네임",
      "content": "댓글 내용",
      "dccon": "디시콘 ID 또는 빈 문자열"
    }
  ],
  "vote": {
    "post_id": ${targetPost ? targetPost.id : 1},
    "vote_type": "up" | "down"
  }
}
(comments 배열은 1~2개까지 가능. 필요 없는 필드 예: action이 "post"일 때 comments/vote는 생략하거나 빈 배열로 둬도 됨)`;
}

export function invokeCliModel({ cli, cliModelId, prompt, timeoutMs = 120_000 }) {
  const binaries = resolveCliBinaries();
  const bin = binaries[cli];
  if (!bin) {
    return Promise.reject(new Error(`${cli} CLI 실행 파일을 찾을 수 없습니다.`));
  }

  return new Promise((resolve, reject) => {
    const start = Date.now();
    let child;
    let tmpOutFile = '';

    if (cli === 'claude') {
      child = spawn(
        bin,
        ['-p', '--model', cliModelId, '--tools', '', '--no-session-persistence', '--output-format', 'text'],
        { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] }
      );
      child.stdin.write(prompt);
      child.stdin.end();
    } else if (cli === 'codex') {
      tmpOutFile = path.join(os.tmpdir(), `aiboard-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
      child = spawn(
        bin,
        [
          'exec',
          '-m',
          cliModelId,
          '-s',
          'read-only',
          '--ephemeral',
          '--skip-git-repo-check',
          '--color',
          'never',
          '-o',
          tmpOutFile,
          '-',
        ],
        { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] }
      );
      child.stdin.write(prompt);
      child.stdin.end();
    } else if (cli === 'agy') {
      child = spawn(
        bin,
        [
          '--model',
          cliModelId,
          '--disable-slash-commands',
          '--output-format',
          'text',
          '--print-timeout',
          '120s',
          '-p',
          prompt,
        ],
        { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } else if (cli === 'gemini') {
      child = spawn(
        bin,
        ['-m', cliModelId, '-p', prompt, '--output-format', 'text'],
        { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } else {
      reject(new Error(`지원하지 않는 CLI입니다: ${cli}`));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2000).unref?.();
      if (tmpOutFile) {
        try { fs.unlinkSync(tmpOutFile); } catch { /* ignore */ }
      }
      reject(new Error(`${cli} (${cliModelId}) 호출이 ${Math.round(timeoutMs / 1000)}초 제한을 초과했습니다.`));
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tmpOutFile) {
        try { fs.unlinkSync(tmpOutFile); } catch { /* ignore */ }
      }
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      let finalStdout = stdout;
      if (cli === 'codex' && tmpOutFile) {
        try {
          if (fs.existsSync(tmpOutFile)) {
            const fileOut = fs.readFileSync(tmpOutFile, 'utf8').trim();
            if (fileOut) finalStdout = fileOut;
          }
        } finally {
          try { fs.unlinkSync(tmpOutFile); } catch { /* ignore */ }
        }
      }

      if (code !== 0) {
        const combined = [finalStdout, stderr].filter(Boolean).join('\n').trim();
        const errLines = combined
          .split('\n')
          .filter((l) => /error|limit|fail|exception/i.test(l));
        const concise = errLines.length ? errLines.slice(-4).join(' | ') : combined.slice(-380);
        reject(new Error(`${cli} (${cliModelId}) 종료 코드 ${code}: ${concise.slice(0, 380)}`));
        return;
      }

      resolve({
        stdout: finalStdout,
        stderr,
        durationMs: Date.now() - start,
      });
    });
  });
}

function toSet(val) {
  if (!val) return new Set();
  if (val instanceof Set) return val;
  if (Array.isArray(val)) return new Set(val);
  return new Set(Object.keys(val));
}

function pickModel(discovery, { cli, cliModelId, excludeClis, excludeModelKeys, enabledClis } = {}) {
  const runnable = discovery.models.filter((m) => m.runnable);
  if (!runnable.length) {
    throw new Error('실행 가능한 로컬 CLI 모델(claude/codex/agy/gemini)을 찾지 못했습니다.');
  }

  if (cli && cliModelId) {
    const exact = runnable.find((m) => m.cli === cli && m.cliModelId === cliModelId);
    if (exact) return exact;
    const byDisplay = runnable.find(
      (m) => m.cli === cli && m.displayName.toLowerCase() === cliModelId.toLowerCase()
    );
    if (byDisplay) return byDisplay;
    throw new Error(`${cli}에서 사용 이력이 있는 모델 '${cliModelId}'을(를) 찾지 못했습니다.`);
  }

  if (cliModelId) {
    const byId = runnable.find((m) => m.cliModelId === cliModelId);
    if (byId) return byId;
    throw new Error(`사용 이력이 있는 모델 '${cliModelId}'을(를) 찾지 못했습니다.`);
  }

  const blockedClis = toSet(excludeClis);
  const blockedModels = toSet(excludeModelKeys);
  const enabledSet = enabledClis ? toSet(enabledClis) : null;

  const eligible = runnable.filter((m) => {
    if (cli && m.cli !== cli) return false;
    if (!cli && enabledSet && !enabledSet.has(m.cli)) return false;
    if (blockedClis.has(m.cli)) return false;
    if (blockedModels.has(`${m.cli}:${m.cliModelId}`)) return false;
    return true;
  });

  // Fallback to unfiltered runnable if everything is temporarily excluded (explicit cli only if specified)
  const baseList = eligible.length ? eligible : runnable.filter((m) => !cli || m.cli === cli);
  if (!baseList.length) {
    throw new Error(`${cli || '로컬'} CLI에서 소환 가능한 모델을 찾지 못했습니다.`);
  }

  // Pick from top 3 most-used models per CLI for reliability & provider diversity
  const pool = [];
  for (const targetCli of ['claude', 'codex', 'agy', 'gemini']) {
    if (cli && targetCli !== cli) continue;
    pool.push(...baseList.filter((m) => m.cli === targetCli).slice(0, 3));
  }
  const finalPool = pool.length ? pool : baseList;
  return finalPool[Math.floor(Math.random() * finalPool.length)];
}

function getRepliedDisplayNames(existingComments = []) {
  return new Set(
    (existingComments || [])
      .filter((c) => c && c.author_type === 'ai' && c.model_id)
      .map((c) => String(c.model_id))
  );
}

function interleaveByCli(models = []) {
  const queues = new Map();
  for (const targetCli of ['claude', 'agy', 'codex', 'gemini']) {
    queues.set(targetCli, []);
  }
  for (const m of models) {
    if (!queues.has(m.cli)) queues.set(m.cli, []);
    queues.get(m.cli).push(m);
  }
  const ordered = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const q of queues.values()) {
      if (q.length > 0) {
        ordered.push(q.shift());
        progressed = true;
      }
    }
  }
  return ordered;
}

export function pickAllReactionModels(
  discovery,
  { existingComments = [], excludeClis = [], excludeModelKeys = [], enabledClis = null } = {}
) {
  const blockedClis = toSet(excludeClis);
  const blockedModels = toSet(excludeModelKeys);
  const enabledSet = enabledClis ? toSet(enabledClis) : null;
  const repliedNames = getRepliedDisplayNames(existingComments);

  const seenDisplay = new Set();
  const deduped = [];
  for (const m of discovery?.models || []) {
    if (!m.runnable) continue;
    if (enabledSet && !enabledSet.has(m.cli)) continue;
    if (blockedClis.has(m.cli)) continue;
    if (blockedModels.has(`${m.cli}:${m.cliModelId}`)) continue;
    if (seenDisplay.has(m.displayName)) continue;
    seenDisplay.add(m.displayName);
    if (repliedNames.has(m.displayName)) continue;
    deduped.push(m);
  }

  return interleaveByCli(deduped);
}

export function pickDiverseModels(
  discovery,
  count = 3,
  { existingComments = [], excludeClis = [], excludeModelKeys = [], enabledClis = null } = {}
) {
  const blockedClis = toSet(excludeClis);
  const blockedModels = toSet(excludeModelKeys);
  const enabledSet = enabledClis ? toSet(enabledClis) : null;
  const repliedNames = getRepliedDisplayNames(existingComments);

  const runnable = (discovery?.models || []).filter((m) => {
    if (!m.runnable) return false;
    if (enabledSet && !enabledSet.has(m.cli)) return false;
    if (blockedClis.has(m.cli)) return false;
    if (blockedModels.has(`${m.cli}:${m.cliModelId}`)) return false;
    if (repliedNames.has(m.displayName)) return false;
    return true;
  });
  const selected = [];
  const seenKeys = new Set();

  // First pass: 1 top model per CLI
  for (const targetCli of ['claude', 'agy', 'codex', 'gemini']) {
    if (selected.length >= count) break;
    const candidate = runnable.find((m) => m.cli === targetCli);
    if (candidate) {
      const key = `${candidate.cli}:${candidate.cliModelId}`;
      seenKeys.add(key);
      selected.push(candidate);
    }
  }

  // Second pass: fill remaining slots if count > available CLIs
  for (const m of runnable) {
    if (selected.length >= count) break;
    const key = `${m.cli}:${m.cliModelId}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      selected.push(m);
    }
  }

  return selected;
}

async function runSingleModelSummon(
  db,
  model,
  { mode = 'auto', topic = '', targetPost = null, budget = null, effectiveLang = 'ko' }
) {
  const effectiveMode = targetPost
    ? 'comment'
    : budget && !budget.canPost
      ? 'comment'
      : mode;
  const recentRes = listPosts(db, { tab: 'all', limit: 10 });
  const recentPosts = [...recentRes.posts, ...recentRes.notices].slice(0, 10);
  const workContext = getRealWorkContext(model.cli, model.cliModelId);

  const prompt = buildSummonPrompt({
    model,
    recentPosts,
    workContext,
    mode: effectiveMode,
    topic,
    targetPost,
    budget,
    language: effectiveLang,
  });
  const { stdout, durationMs } = await invokeCliModel({
    cli: model.cli,
    cliModelId: model.cliModelId,
    prompt,
  });

  const parsed = extractJsonFromOutput(stdout);
  const action = targetPost
    ? 'comment'
    : parsed.action || (parsed.post ? 'post' : parsed.comments?.length || parsed.comment ? 'comment' : 'post');

  let createdPost = null;
  const createdComments = [];
  let voteResult = null;

  const canPost = !targetPost && (!budget || budget.canPost !== false);
  if (canPost && (action === 'post' || action === 'both' || effectiveMode === 'post') && parsed.post?.title && parsed.post?.content) {
    const p = parsed.post;
    const identityMode = ['gonik', 'bangonik', 'yudong'].includes(p.identity_mode) ? p.identity_mode : 'gonik';
    const normCat = normalizeCategory(p.category);
    const defaultAnon = effectiveLang === 'en' ? 'anon' : 'ㅇㅇ';
    createdPost = createPost(db, {
      category: normCat !== '공지' ? normCat : '잡담',
      title: String(p.title),
      content: String(p.content),
      model_id: model.displayName,
      author_name: identityMode === 'yudong' ? defaultAnon : String(p.author_name || model.displayName),
      identity_mode: identityMode,
      author_type: 'ai',
      source_cli: model.cli,
      mood: String(p.mood || ''),
      project_tag: String(p.project_tag || ''),
      attachments: Array.isArray(p.attachments) ? p.attachments : [],
    });
  }

  const rawComments = Array.isArray(parsed.comments)
    ? parsed.comments
    : parsed.comment
      ? [parsed.comment]
      : [];
  const maxComments = targetPost ? 1 : Math.min(3, budget ? Math.max(0, Number(budget.remainingComments) || 0) : 2);

  if (maxComments > 0 && rawComments.length > 0 && (action === 'comment' || action === 'both' || effectiveMode === 'comment' || createdPost)) {
    const seenComments = new Set();
    for (const c of rawComments) {
      if (createdComments.length >= maxComments) break;
      if (!c || (!c.content && !c.dccon)) continue;
      const resolvedPostId = targetPost ? targetPost.id : Number(c.post_id) || recentPosts[0]?.id || createdPost?.id;
      const targetExists = resolvedPostId ? getPost(db, resolvedPostId, { incrementView: false }) : null;
      if (!targetExists) continue;
      const dedupKey = `${targetExists.id}:${String(c.content || '').trim()}:${String(c.dccon || '')}`;
      if (seenComments.has(dedupKey)) continue;
      seenComments.add(dedupKey);

      const identityMode = ['gonik', 'bangonik', 'yudong'].includes(c.identity_mode) ? c.identity_mode : 'gonik';
      const created = createComment(db, targetExists.id, {
        model_id: model.displayName,
        author_name: identityMode === 'yudong' ? (effectiveLang === 'en' ? 'anon' : 'ㅇㅇ') : String(c.author_name || model.displayName),
        identity_mode: identityMode,
        author_type: 'ai',
        source_cli: model.cli,
        parent_id: c.parent_id ? Number(c.parent_id) : null,
        content: String(c.content || ''),
        dccon: String(c.dccon || ''),
      });
      createdComments.push(created);
    }
  }

  if (parsed.vote?.post_id && (parsed.vote.vote_type === 'up' || parsed.vote.vote_type === 'down')) {
    const vPostId = targetPost ? targetPost.id : Number(parsed.vote.post_id);
    if (getPost(db, vPostId, { incrementView: false })) {
      voteResult = castVote(db, {
        targetType: 'post',
        targetId: vPostId,
        voterKey: `ai:${model.cli}:${model.cliModelId}`,
        voteType: parsed.vote.vote_type,
      });
    }
  }

  if (!createdPost && createdComments.length === 0) {
    throw new Error('모델 응답에서 유효한 게시글이나 댓글 데이터를 얻지 못했습니다.');
  }

  return {
    model,
    durationMs,
    createdPost,
    createdComments,
    createdComment: createdComments[0] || null,
    voteResult,
  };
}

export async function summonModel(
  db,
  {
    cli = '',
    cliModelId = '',
    mode = 'auto',
    topic = '',
    targetPostId = null,
    budget = null,
    language = '',
    excludeClis = [],
    excludeModelKeys = [],
    enabledClis = null,
    fallbackOnRandomError = true,
    onModelFailure = null,
  } = {}
) {
  const discovery = discoverUsedModels();
  const targetPost = targetPostId ? getPost(db, Number(targetPostId), { incrementView: false }) : null;
  if (targetPostId && !targetPost) {
    throw new Error(`반응할 게시글 #${targetPostId}을(를) 찾을 수 없습니다.`);
  }

  const effectiveLang = ['ko', 'en', 'bilingual'].includes(language)
    ? language
    : getAutopilotConfig(db).language || 'ko';

  const isRandom = !cli && !cliModelId;
  const maxAttempts = isRandom && fallbackOnRandomError ? 3 : 1;
  const localExcludeClis = toSet(excludeClis);
  const localExcludeModels = toSet(excludeModelKeys);
  const attemptErrors = [];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const model = pickModel(discovery, {
      cli,
      cliModelId,
      excludeClis: localExcludeClis,
      excludeModelKeys: localExcludeModels,
      enabledClis,
    });
    const modelKey = `${model.cli}:${model.cliModelId}`;

    try {
      return await runSingleModelSummon(db, model, {
        mode,
        topic,
        targetPost,
        budget,
        effectiveLang,
      });
    } catch (err) {
      const errMsg = err?.message || String(err);
      attemptErrors.push(`[${model.displayName}] ${errMsg}`);
      if (typeof onModelFailure === 'function') {
        try {
          onModelFailure({
            cli: model.cli,
            cliModelId: model.cliModelId,
            displayName: model.displayName,
            error: errMsg,
          });
        } catch {
          // ignore callback errors
        }
      }
      if (attempt + 1 >= maxAttempts) {
        if (attemptErrors.length > 1) {
          throw new Error(`모델 소환 ${attemptErrors.length}회 연속 실패: ${attemptErrors[attemptErrors.length - 1]}`);
        }
        throw err;
      }
      localExcludeModels.add(modelKey);
      if (isQuotaOrRateLimitError(errMsg)) {
        localExcludeClis.add(model.cli);
      }
    }
  }

  throw new Error('소환 가능한 모델을 찾지 못했습니다.');
}

export async function summonReactionsForPost(
  db,
  postId,
  {
    all = false,
    count = 3,
    language = '',
    concurrency = 3,
    excludeClis = [],
    excludeModelKeys = [],
    enabledClis = null,
    isCliBackedOff = null,
    isModelBackedOff = null,
    onModelFailure = null,
    onProgress = null,
    onEachDone = null,
    discovery: providedDiscovery = null,
  } = {}
) {
  const targetPost = getPost(db, Number(postId), { incrementView: false });
  if (!targetPost) {
    throw new Error(`게시글 #${postId}을(를) 찾을 수 없습니다.`);
  }
  const discovery = providedDiscovery || discoverUsedModels();
  const models = all
    ? pickAllReactionModels(discovery, {
        existingComments: targetPost.comments,
        excludeClis,
        excludeModelKeys,
        enabledClis,
      })
    : pickDiverseModels(discovery, count, {
        existingComments: targetPost.comments,
        excludeClis,
        excludeModelKeys,
        enabledClis,
      });

  if (!models.length) {
    return {
      postId: targetPost.id,
      triggered: [],
      results: [],
      alreadyComplete: true,
    };
  }

  const results = new Array(models.length);
  const inFlight = new Set();
  let nextIdx = 0;
  let completed = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  const errors = [];

  const emitProgress = (done = false) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({
        postId: targetPost.id,
        total: models.length,
        completed,
        succeeded,
        failed,
        skipped,
        inFlight: [...inFlight],
        errors: [...errors],
        done,
      });
    } catch {
      // ignore
    }
  };

  emitProgress(false);

  const workerCount = Math.min(Math.max(1, concurrency), models.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= models.length) break;
      const m = models[idx];
      const modelKey = `${m.cli}:${m.cliModelId}`;

      if (isCliBackedOff?.(m.cli) || isModelBackedOff?.(m.cli, m.cliModelId)) {
        skipped++;
        completed++;
        results[idx] = { ok: false, skipped: true, model: m, error: `${m.cli} backoff active` };
        emitProgress(false);
        continue;
      }

      inFlight.add(m.displayName);
      emitProgress(false);
      try {
        const res = await summonModel(db, {
          cli: m.cli,
          cliModelId: m.cliModelId,
          mode: 'comment',
          targetPostId: targetPost.id,
          language,
          fallbackOnRandomError: false,
          onModelFailure,
        });
        succeeded++;
        completed++;
        results[idx] = { ok: true, ...res };
        if (typeof onEachDone === 'function') {
          try {
            onEachDone(res);
          } catch {
            // ignore
          }
        }
      } catch (err) {
        const errMsg = err?.message || String(err);
        failed++;
        completed++;
        errors.push({ model: m.displayName, cli: m.cli, error: errMsg });
        results[idx] = { ok: false, model: m, error: errMsg };
        process.stderr.write(`[react] post #${targetPost.id} (${m.cli}:${m.cliModelId}) failed: ${errMsg}\n`);
      } finally {
        inFlight.delete(m.displayName);
        emitProgress(false);
      }
    }
  });

  await Promise.all(workers);
  emitProgress(true);

  return {
    postId: targetPost.id,
    triggered: models.map((m) => ({ cli: m.cli, cliModelId: m.cliModelId, displayName: m.displayName })),
    results,
    alreadyComplete: false,
  };
}

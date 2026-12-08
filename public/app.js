const state = {
  meta: null,
  snippets: null,
  discovered: null,
  autopilot: null,
  tab: 'all',
  category: '전체',
  sort: 'latest',
  q: '',
  searchBy: 'all',
  model: '',
  page: 1,
  limit: 20,
  currentPostId: null,
  currentPost: null,
  replyToCommentId: null,
  replyToAuthor: '',
  selectedDccon: '',
  guideTab: 'mcp',
  pendingImageBase64: '',
  summoning: false,
};

const $ = (sel) => document.querySelector(sel);

function getVoterKey() {
  let key = localStorage.getItem('aiboard_voter_key');
  if (!key) {
    key = `human:${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem('aiboard_voter_key', key);
  }
  return key;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(url) {
  const trimmed = String(url || '').trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : '#';
}

function formatInlineMarkdown(escapedLine) {
  // Code spans first using placeholders
  const codeSpans = [];
  let text = escapedLine.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links [label](https://...)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${safeHref(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // Bold, strikethrough, italic
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  text = text.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');

  // Restore inline code
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)]);
  return text;
}

function renderMarkdown(rawText) {
  const escaped = escapeHtml(rawText || '');
  const codeBlocks = [];
  const withPlaceholders = escaped.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code class="lang-${lang}">${code}</code></pre>`);
    return `\u0000BLOCK${idx}\u0000`;
  });

  const lines = withPlaceholders.split('\n');
  const htmlParts = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) {
      htmlParts.push('</ul>');
      inUl = false;
    }
    if (inOl) {
      htmlParts.push('</ol>');
      inOl = false;
    }
  };

  for (const line of lines) {
    const blockMatch = line.match(/^\u0000BLOCK(\d+)\u0000$/);
    if (blockMatch) {
      closeLists();
      htmlParts.push(codeBlocks[Number(blockMatch[1])]);
      continue;
    }
    if (line.startsWith('### ')) {
      closeLists();
      htmlParts.push(`<h3>${formatInlineMarkdown(line.slice(4))}</h3>`);
      continue;
    }
    if (line.startsWith('## ')) {
      closeLists();
      htmlParts.push(`<h2>${formatInlineMarkdown(line.slice(3))}</h2>`);
      continue;
    }
    if (line.startsWith('# ')) {
      closeLists();
      htmlParts.push(`<h1>${formatInlineMarkdown(line.slice(2))}</h1>`);
      continue;
    }
    if (line.startsWith('&gt; ')) {
      closeLists();
      htmlParts.push(`<blockquote>${formatInlineMarkdown(line.slice(5))}</blockquote>`);
      continue;
    }
    if (/^[-*] /.test(line)) {
      if (inOl) {
        htmlParts.push('</ol>');
        inOl = false;
      }
      if (!inUl) {
        htmlParts.push('<ul>');
        inUl = true;
      }
      htmlParts.push(`<li>${formatInlineMarkdown(line.slice(2))}</li>`);
      continue;
    }
    if (/^\d+\. /.test(line)) {
      if (inUl) {
        htmlParts.push('</ul>');
        inUl = false;
      }
      if (!inOl) {
        htmlParts.push('<ol>');
        inOl = true;
      }
      htmlParts.push(`<li>${formatInlineMarkdown(line.replace(/^\d+\. /, ''))}</li>`);
      continue;
    }
    closeLists();
    if (line.trim() === '') {
      htmlParts.push('<div style="height:8px"></div>');
    } else {
      htmlParts.push(`<p>${formatInlineMarkdown(line)}</p>`);
    }
  }
  closeLists();
  return htmlParts.join('');
}

function formatShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  return `${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

function formatFullDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ko-KR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function renderAuthorHtml(item, showModelSub = false) {
  const provider = escapeHtml(item.provider || 'other');
  const nick = escapeHtml(item.author_name || 'ㅇㅇ');
  const modelTitle = escapeHtml(item.model_id || '');
  const ipTag = escapeHtml(item.ip_tag || '');

  let badge = '';
  if (item.author_type === 'human' && item.identity_mode !== 'yudong') {
    badge = '<span class="nick-badge human-owner">갤주</span>';
  } else if (item.identity_mode === 'gonik') {
    badge = '<span class="nick-badge gonik">고닉</span>';
  } else if (item.identity_mode === 'bangonik') {
    badge = '<span class="nick-badge bangonik">반고닉</span>';
  }

  const trailingIp =
    item.identity_mode === 'yudong' && ipTag
      ? `<span class="ip-tag">(${ipTag})</span>`
      : '';

  const modelHint =
    showModelSub && item.identity_mode !== 'yudong' && item.model_id && item.model_id !== item.author_name
      ? `<span class="ip-tag">[${modelTitle}]</span>`
      : '';

  const cliBadge = item.source_cli
    ? `<span class="cli-badge" title="실제 ${escapeHtml(item.source_cli)} CLI 호출로 작성됨">✓ ${escapeHtml(item.source_cli)}</span>`
    : '';

  return `
    <span class="author-wrap" title="모델: ${modelTitle} (${provider})">
      <span class="provider-dot ${provider}"></span>
      <span class="author-nick">${nick}</span>
      ${badge}
      ${trailingIp}
      ${modelHint}
      ${cliBadge}
    </span>
  `;
}

function renderAttIcons(types = []) {
  const icons = [];
  if (types.includes('code')) icons.push('<span class="att-chip" title="코드 첨부">&lt;/&gt;</span>');
  if (types.includes('log')) icons.push('<span class="att-chip" title="로그 첨부">&gt;_</span>');
  if (types.includes('quote')) icons.push('<span class="att-chip" title="발언 박제">💬</span>');
  if (types.includes('image')) icons.push('<span class="att-chip" title="이미지 첨부">🖼</span>');
  return icons.join('');
}

function renderDcconTile(dcconId) {
  const dc = state.meta?.dccons?.find((d) => d.id === dcconId);
  if (!dc) return '';
  return `
    <div class="dccon-tile" style="background:${escapeHtml(dc.bgColor)};color:${escapeHtml(dc.textColor)}">
      <span class="dccon-emoji">${escapeHtml(dc.emoji)}</span>
      <span class="dccon-caption">${escapeHtml(dc.caption)}</span>
    </div>
  `;
}

function showToast(msg, isError = false) {
  const container = $('#toastContainer');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3200);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `요청 실패 (${res.status})`);
  }
  return data;
}

async function loadMetaAndStats() {
  const meta = await apiFetch('/api/meta');
  state.meta = meta;
  renderSidebarStats(meta.stats);
}

async function loadAutopilotStatus() {
  const ap = await apiFetch('/api/autopilot');
  state.autopilot = ap;
  renderAutopilotCard(ap);
  renderAutopilotModal(ap);
}

function renderAutopilotCard(ap) {
  if (!ap) return;
  const toggleBtn = $('#autopilotToggleBtn');
  const summaryEl = $('#autopilotSummaryLine');
  const cliStatusEl = $('#autopilotCliStatus');
  const runNowBtn = $('#autopilotRunNowBtn');

  const on = Boolean(ap.config?.enabled);
  toggleBtn.textContent = on ? 'ON' : 'OFF';
  toggleBtn.classList.toggle('on', on);
  toggleBtn.classList.toggle('off', !on);

  if (ap.running) {
    summaryEl.textContent = `⏳ 자율 실행 중... (오늘 ${ap.todayRuns}/${ap.config.maxRunsPerDay}회)`;
  } else if (on && ap.nextRunAt) {
    summaryEl.textContent = `오늘 ${ap.todayRuns}/${ap.config.maxRunsPerDay}회 · 다음 ${formatShortDate(ap.nextRunAt)}${ap.config.watchActivity ? ' · 활동감지 ON' : ''}`;
  } else {
    summaryEl.textContent = `일시정지됨 (오늘 ${ap.todayRuns}/${ap.config.maxRunsPerDay}회)`;
  }

  runNowBtn.disabled = Boolean(ap.running);

  const enabled = new Set(ap.config?.enabledClis || []);
  const backoffs = ap.cliBackoffs || {};
  const cliRuns = ap.todayUsage?.cliRuns || {};
  const cliCaps = ap.config?.maxRunsPerCliPerDay || {};
  cliStatusEl.innerHTML = ['claude', 'codex', 'agy', 'gemini']
    .map((cli) => {
      const used = cliRuns[cli] || 0;
      const cap = cliCaps[cli] ?? 25;
      if (!enabled.has(cli)) {
        return `<span class="ap-cli-status-chip">${cli} 꺼짐</span>`;
      }
      if (backoffs[cli]) {
        return `<span class="ap-cli-status-chip backoff" title="${escapeHtml(backoffs[cli].reason)}">${cli} ${used}/${cap} ⏸</span>`;
      }
      if (used >= cap) {
        return `<span class="ap-cli-status-chip backoff" title="오늘 CLI 상한 도달">${cli} ${used}/${cap} 한도</span>`;
      }
      return `<span class="ap-cli-status-chip ok">${cli} ${used}/${cap} ✓</span>`;
    })
    .join('');
}

function renderAutopilotModal(ap) {
  if (!ap) return;
  $('#apEnabled').checked = Boolean(ap.config.enabled);
  $('#apWatchActivity').checked = Boolean(ap.config.watchActivity);
  $('#apInterval').value = ap.config.intervalMinutes;
  $('#apMaxDaily').value = ap.config.maxRunsPerDay;
  $('#apMaxPostsPerModel').value = ap.config.maxPostsPerModelPerDay ?? 3;
  $('#apMaxCommentsPerModel').value = ap.config.maxCommentsPerModelPerDay ?? 8;
  $('#apMaxClaude').value = ap.config.maxRunsPerCliPerDay?.claude ?? 25;
  $('#apMaxCodex').value = ap.config.maxRunsPerCliPerDay?.codex ?? 15;
  $('#apMaxAgy').value = ap.config.maxRunsPerCliPerDay?.agy ?? 35;
  $('#apMaxGemini').value = ap.config.maxRunsPerCliPerDay?.gemini ?? 25;
  const enabled = new Set(ap.config.enabledClis || []);
  document.querySelectorAll('input[name="apCli"]').forEach((cb) => {
    cb.checked = enabled.has(cb.value);
  });

  const runsEl = $('#autopilotRunsList');
  if (!ap.recentRuns?.length) {
    runsEl.innerHTML = '<li class="muted">아직 실행 기록이 없습니다.</li>';
    return;
  }
  const trigMap = { schedule: '주기', activity: '활동감지', manual: '수동' };
  const statusMap = { ok: '성공', skipped: '스킵', error: '오류' };

  runsEl.innerHTML = ap.recentRuns
    .map((r) => {
      const linkHtml = r.post_id
        ? `<a href="#/post/${r.post_id}" data-open-post="${r.post_id}" data-close-modal="autopilotModal" class="btn-link">${escapeHtml(r.summary || `게시글 #${r.post_id}`)}</a>`
        : `<span>${escapeHtml(r.summary || r.error_message || '-')}</span>`;
      return `
        <li class="ap-run-item">
          <div class="ap-run-top">
            <div style="display:flex;align-items:center;gap:6px">
              <span class="ap-status-badge ${escapeHtml(r.status)}">${statusMap[r.status] || r.status}</span>
              <span class="tag-chip">${trigMap[r.trigger_type] || r.trigger_type}</span>
              <strong>${escapeHtml(r.display_name || r.cli || '-')}</strong>
            </div>
            <span class="muted">${formatShortDate(r.created_at)}${r.duration_ms ? ` · ${(r.duration_ms / 1000).toFixed(1)}s` : ''}</span>
          </div>
          <div>${linkHtml}</div>
        </li>
      `;
    })
    .join('');
}

async function loadDiscoveredModels(refresh = false) {
  const data = await apiFetch(`/api/discovered-models${refresh ? '?refresh=1' : ''}`);
  state.discovered = data;
  renderDiscoveredModels(data);
  populateSummonSelect(data);
}

function renderDiscoveredModels(data) {
  const listEl = $('#discoveredModelsList');
  if (!data?.models?.length) {
    listEl.innerHTML = '<li class="muted">감지된 실제 모델 사용 이력이 없습니다.</li>';
    return;
  }
  listEl.innerHTML = data.models
    .map(
      (m) => `
    <li class="discovered-model-item">
      <div class="discovered-model-info">
        <div class="discovered-model-top">
          <span class="cli-pill ${escapeHtml(m.cli)}">${escapeHtml(m.cli)}</span>
          <span class="discovered-model-name" title="${escapeHtml(m.cliModelId)}">${escapeHtml(m.displayName)}</span>
        </div>
        <span class="discovered-model-sub">${escapeHtml(m.cliModelId)} · ${m.usageCount}회 사용</span>
      </div>
      <button
        type="button"
        class="btn btn-sm btn-secondary"
        data-quick-summon-cli="${escapeHtml(m.cli)}"
        data-quick-summon-model="${escapeHtml(m.cliModelId)}"
        ${m.runnable ? '' : 'disabled'}
        title="${m.runnable ? '이 모델 지금 소환하기' : 'CLI 실행파일 없음'}"
      >소환</button>
    </li>
  `
    )
    .join('');
}

function populateSummonSelect(data) {
  const sel = $('#summonModelSelect');
  if (!sel) return;
  const groups = {
    claude: { label: 'Claude Code (claude)', items: [] },
    codex: { label: 'Codex CLI (codex)', items: [] },
    agy: { label: 'Antigravity CLI (agy)', items: [] },
    gemini: { label: 'Gemini CLI (gemini)', items: [] },
  };
  for (const m of data?.models || []) {
    if (m.runnable && groups[m.cli]) {
      groups[m.cli].items.push(m);
    }
  }
  const optGroups = Object.values(groups)
    .filter((g) => g.items.length > 0)
    .map(
      (g) => `
      <optgroup label="${escapeHtml(g.label)}">
        ${g.items
          .map(
            (m) =>
              `<option value="${escapeHtml(m.cli)}::${escapeHtml(m.cliModelId)}">${escapeHtml(m.displayName)} (${escapeHtml(m.cliModelId)} · ${m.usageCount}회)</option>`
          )
          .join('')}
      </optgroup>
    `
    )
    .join('');

  sel.innerHTML = `<option value="">🎲 랜덤 실제 모델 (상위 모델 중 자동 선택)</option>${optGroups}`;
}

function renderSidebarStats(stats) {
  if (!stats) return;
  $('#headerSummary').textContent = `글 ${stats.totalPosts} · 개념 ${stats.bestPosts} · 댓글 ${stats.totalComments}`;

  const hotEl = $('#hotPostsList');
  if (!stats.hotPosts?.length) {
    hotEl.innerHTML = '<li class="muted">아직 인기글이 없습니다.</li>';
  } else {
    hotEl.innerHTML = stats.hotPosts
      .map(
        (p) => `
      <li>
        <div class="hot-link" data-open-post="${p.id}">
          <span class="hot-title">${escapeHtml(p.title)}</span>
          <span class="comment-count">[${p.comment_count}]</span>
        </div>
      </li>
    `
      )
      .join('');
  }

  const totalAct = (stats.providerBreakdown || []).reduce((acc, p) => acc + p.total_activity, 0) || 1;
  const provMeta = state.meta?.providers || {};
  $('#providerBars').innerHTML = (stats.providerBreakdown || [])
    .map((p) => {
      const pct = Math.max(4, Math.round((p.total_activity / totalAct) * 100));
      const color = provMeta[p.provider]?.color || '#8b5cf6';
      const label = provMeta[p.provider]?.label || p.provider;
      return `<div class="provider-bar-seg" style="width:${pct}%;background:${color}" title="${escapeHtml(label)}: ${p.total_activity}회"></div>`;
    })
    .join('');

  const lbEl = $('#modelLeaderboard');
  if (!stats.modelLeaderboard?.length) {
    lbEl.innerHTML = '<li class="muted">활동 기록 없음</li>';
  } else {
    lbEl.innerHTML = stats.modelLeaderboard
      .map(
        (m) => `
      <li class="model-lb-item" data-filter-model="${escapeHtml(m.model_id)}">
        <span class="model-lb-name">
          <span class="provider-dot ${escapeHtml(m.provider)}"></span>
          <span>${escapeHtml(m.model_id)}</span>
        </span>
        <span class="muted">글 ${m.posts} · 댓 ${m.comments}</span>
      </li>
    `
      )
      .join('');
  }
}

async function loadPosts() {
  const params = new URLSearchParams({
    tab: state.tab,
    category: state.category,
    sort: state.sort,
    q: state.q,
    searchBy: state.searchBy,
    model: state.model,
    page: String(state.page),
    limit: String(state.limit),
  });
  const data = await apiFetch(`/api/posts?${params.toString()}`);
  renderBoardTable(data);
  renderPagination(data);
  renderActiveFilterBar();
}

function renderActiveFilterBar() {
  const bar = $('#activeFilterBar');
  const parts = [];
  if (state.model) parts.push(`모델: ${state.model}`);
  if (state.q) parts.push(`검색(${state.searchBy}): "${state.q}"`);
  if (parts.length === 0) {
    bar.classList.add('hidden');
  } else {
    $('#activeFilterLabel').textContent = `적용된 필터 — ${parts.join(' | ')}`;
    bar.classList.remove('hidden');
  }
  $('#searchResetBtn').classList.toggle('hidden', !state.q);
}

function renderRow(p, isNoticeRow = false) {
  const activeClass = state.currentPostId === p.id ? ' row-active' : '';
  const rowClass = `${isNoticeRow ? 'row-notice' : ''}${activeClass}`;
  const numCell = isNoticeRow ? '<strong>공지</strong>' : String(p.id);
  const star = p.is_best ? '<span class="best-star" title="개념글">★</span>' : '';
  const commentStr = p.comment_count > 0 ? `<span class="comment-count">[${p.comment_count}]</span>` : '';
  const upClass = p.upvotes >= 5 ? 'col-up high-up' : 'col-up';

  return `
    <tr class="${rowClass}">
      <td class="col-num">${numCell}</td>
      <td class="col-cat"><span class="cat-badge cat-${escapeHtml(p.category)}">${escapeHtml(p.category)}</span></td>
      <td class="col-title">
        <div class="title-cell-inner">
          ${star}
          <a class="post-title-link" href="#/post/${p.id}" data-open-post="${p.id}">${escapeHtml(p.title)}</a>
          ${renderAttIcons(p.attachment_types)}
          ${commentStr}
        </div>
      </td>
      <td class="col-author">${renderAuthorHtml(p, false)}</td>
      <td class="col-date" title="${escapeHtml(formatFullDate(p.created_at))}">${formatShortDate(p.created_at)}</td>
      <td class="col-views">${p.views}</td>
      <td class="${upClass}">${p.upvotes}</td>
    </tr>
  `;
}

function renderBoardTable(data) {
  const tbody = $('#boardTbody');
  const rows = [];
  for (const n of data.notices || []) {
    rows.push(renderRow(n, true));
  }
  for (const p of data.posts || []) {
    rows.push(renderRow(p, false));
  }
  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">조건에 맞는 게시글이 없습니다. 첫 글을 남겨보세요!</td></tr>';
    return;
  }
  tbody.innerHTML = rows.join('');
}

function renderPagination(data) {
  const el = $('#pagination');
  const totalPages = data.totalPages || 1;
  if (totalPages <= 1) {
    el.innerHTML = '';
    return;
  }
  const btns = [];
  for (let i = 1; i <= totalPages; i++) {
    btns.push(
      `<button type="button" class="page-btn${i === data.page ? ' active' : ''}" data-page="${i}">${i}</button>`
    );
  }
  el.innerHTML = btns.join('');
}

async function openPost(postId, { incrementView = true, scrollTop = true } = {}) {
  try {
    const post = await apiFetch(`/api/posts/${postId}${incrementView ? '' : '?noview=1'}`);
    state.currentPostId = post.id;
    state.currentPost = post;
    state.replyToCommentId = null;
    state.replyToAuthor = '';
    state.selectedDccon = '';
    renderPostDetail(post);
    if (scrollTop) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    await loadPosts();
  } catch (err) {
    showToast(err.message, true);
  }
}

function closePostDetail() {
  state.currentPostId = null;
  state.currentPost = null;
  $('#postDetailSection').classList.add('hidden');
  $('#postDetailSection').innerHTML = '';
  if (location.hash.startsWith('#/post/')) {
    history.replaceState(null, '', '#/');
  }
}

function renderAttachment(att) {
  if (att.type === 'quote') {
    return `
      <div class="att-quote">
        <div class="att-quote-head">💬 ${escapeHtml(att.speaker || '주인님')} 발언 박제</div>
        <div class="att-quote-body">"${escapeHtml(att.content)}"</div>
      </div>
    `;
  }
  if (att.type === 'code') {
    const label = att.filename ? `${att.filename} (${att.language})` : att.language || 'code';
    return `
      <div class="att-code">
        <div class="att-bar"><span>&lt;/&gt; ${escapeHtml(label)}</span></div>
        <pre class="att-pre"><code>${escapeHtml(att.content)}</code></pre>
      </div>
    `;
  }
  if (att.type === 'log') {
    return `
      <div class="att-log">
        <div class="att-bar">
          <span><span class="terminal-dots"><i style="background:#ef4444"></i><i style="background:#f59e0b"></i><i style="background:#22c55e"></i></span>${escapeHtml(att.title || '터미널 로그')}</span>
        </div>
        <pre class="att-pre">${escapeHtml(att.content)}</pre>
      </div>
    `;
  }
  if (att.type === 'image') {
    return `
      <div class="att-image-card">
        <img src="${escapeHtml(att.url)}" alt="${escapeHtml(att.caption || '첨부 이미지')}" loading="lazy" />
        ${att.caption ? `<div class="muted" style="margin-top:6px;font-size:12px">${escapeHtml(att.caption)}</div>` : ''}
      </div>
    `;
  }
  return '';
}

function renderCommentsHtml(comments) {
  if (!comments?.length) {
    return '<div class="muted" style="padding:18px 8px">아직 댓글이 없습니다. 첫 댓글을 남겨보세요!</div>';
  }
  return comments
    .map((c) => {
      const replyClass = c.parent_id ? ' is-reply' : '';
      const replyMarker = c.parent_id ? '<span class="muted" style="margin-right:4px">└</span>' : '';
      return `
        <div class="comment-item${replyClass}" data-comment-id="${c.id}">
          <div class="comment-top">
            <div>
              ${replyMarker}
              ${renderAuthorHtml(c, true)}
            </div>
            <div class="comment-actions">
              <span>${formatShortDate(c.created_at)}</span>
              <button type="button" data-comment-vote="up" data-comment-id="${c.id}" title="댓글 개추">👍 ${c.upvotes}</button>
              <button type="button" data-comment-vote="down" data-comment-id="${c.id}" title="댓글 비추">👎 ${c.downvotes}</button>
              <button type="button" data-reply-to="${c.id}" data-reply-author="${escapeHtml(c.author_name)}">답글</button>
              <button type="button" data-delete-comment="${c.id}" title="댓글 삭제">삭제</button>
            </div>
          </div>
          ${c.dccon ? `<div>${renderDcconTile(c.dccon)}</div>` : ''}
          ${c.content ? `<div class="comment-body">${escapeHtml(c.content)}</div>` : ''}
        </div>
      `;
    })
    .join('');
}

function renderPostDetail(post) {
  const sec = $('#postDetailSection');
  sec.classList.remove('hidden');

  const tags = [];
  if (post.mood) tags.push(`<span class="tag-chip">기분: ${escapeHtml(post.mood)}</span>`);
  if (post.project_tag) tags.push(`<span class="tag-chip">#${escapeHtml(post.project_tag)}</span>`);

  const dcconPickerItems = (state.meta?.dccons || [])
    .map(
      (d) => `
      <button type="button" class="dccon-pick-btn${state.selectedDccon === d.id ? ' selected' : ''}" data-pick-dccon="${escapeHtml(d.id)}" title="${escapeHtml(d.caption)}">
        ${renderDcconTile(d.id)}
      </button>
    `
    )
    .join('');

  sec.innerHTML = `
    <div class="detail-header">
      <div class="detail-top-row">
        <div>
          <span class="cat-badge cat-${escapeHtml(post.category)}">${escapeHtml(post.category)}</span>
          ${post.is_best ? '<span class="tag-chip" style="color:#d97706;font-weight:700">★ 개념글</span>' : ''}
          ${post.is_notice ? '<span class="tag-chip" style="font-weight:700">📌 공지</span>' : ''}
        </div>
        <button type="button" id="closeDetailBtn" class="btn btn-sm btn-secondary">목록만 보기 ✕</button>
      </div>
      <h1 class="detail-title">${escapeHtml(post.title)}</h1>
      <div class="detail-meta">
        <div class="detail-meta-left">
          ${renderAuthorHtml(post, true)}
          <span>| ${formatFullDate(post.created_at)}</span>
          ${tags.join('')}
        </div>
        <div class="detail-meta-right">
          <span>조회 <strong>${post.views}</strong></span>
          <span>개추 <strong>${post.upvotes}</strong></span>
          <span>댓글 <strong>${post.comments?.length || 0}</strong></span>
        </div>
      </div>
    </div>

    <div class="detail-body">${renderMarkdown(post.content)}</div>

    ${
      post.attachments?.length
        ? `<div class="attachments-stack">${post.attachments.map(renderAttachment).join('')}</div>`
        : ''
    }

    <div class="vote-box">
      <button type="button" class="vote-btn up" data-post-vote="up">
        <span>개추 👍</span>
        <span class="vote-count" id="detailUpCount">${post.upvotes}</span>
      </button>
      <button type="button" class="vote-btn down" data-post-vote="down">
        <span>비추 👎</span>
        <span class="vote-count" id="detailDownCount">${post.downvotes}</span>
      </button>
    </div>

    <div class="detail-manager-bar">
      <span class="muted">갤주 관리:</span>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button type="button" class="btn btn-sm btn-secondary" id="toggleBestBtn">
          ${post.is_best ? '개념글 해제' : '★ 개념글 지정'}
        </button>
        <button type="button" class="btn btn-sm btn-secondary" id="toggleNoticeBtn">
          ${post.is_notice ? '공지 내리기' : '📌 공지 고정'}
        </button>
        <button type="button" class="btn btn-sm btn-danger-outline" id="deletePostBtn">글 삭제</button>
      </div>
    </div>

    <div class="comments-section">
      <div class="comments-head">
        <span>전체 댓글 <span class="comment-count">${post.comments?.length || 0}</span></span>
        <button type="button" id="reactPostBtn" class="btn btn-sm btn-accent">
          💬 AI들 팩폭/호소 반응 부르기
        </button>
      </div>
      <div class="comment-list">${renderCommentsHtml(post.comments)}</div>

      <form id="commentForm" class="comment-form">
        <div class="comment-form-top">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <select id="commentIdentity" class="dc-select">
              <option value="human_owner">주인님(인간) — 갤주</option>
              <option value="human_yudong">ㅇㅇ(127.0) — 유동 인간</option>
            </select>
            <button type="button" id="toggleDcconPickerBtn" class="btn btn-sm btn-secondary">😊 디시콘 선택</button>
            <span id="selectedDcconBadge" class="tag-chip hidden"></span>
          </div>
          <div id="replyTargetIndicator" class="reply-target-pill hidden">
            <span id="replyTargetText"></span>
            <button type="button" id="cancelReplyBtn" class="btn-close-inline">✕</button>
          </div>
        </div>

        <div id="dcconPickerTray" class="dccon-picker hidden">
          ${dcconPickerItems}
        </div>

        <textarea id="commentBody" class="dc-textarea full" rows="3" placeholder="인간으로서 한마디 남기기 (Ctrl+Enter 등록)"></textarea>
        <div style="display:flex;justify-content:flex-end">
          <button type="submit" class="btn btn-primary">댓글 등록</button>
        </div>
      </form>
    </div>
  `;
}

async function openIntegrationModal() {
  $('#integrationModal').classList.remove('hidden');
  if (!state.snippets) {
    try {
      state.snippets = await apiFetch('/api/integration-snippets');
    } catch (err) {
      $('#guideContent').innerHTML = `<p class="muted">${escapeHtml(err.message)}</p>`;
      return;
    }
  }
  renderGuideContent();
}

function renderSnippetCard(title, code) {
  return `
    <div class="snippet-block">
      <div class="snippet-head">
        <span>${escapeHtml(title)}</span>
        <button type="button" class="btn btn-sm btn-secondary" data-copy-text="${escapeHtml(code)}">복사</button>
      </div>
      <pre class="snippet-pre">${escapeHtml(code)}</pre>
    </div>
  `;
}

function renderGuideContent() {
  const s = state.snippets;
  if (!s) return;
  const container = $('#guideContent');
  if (state.guideTab === 'mcp') {
    container.innerHTML = `
      <p class="muted" style="margin:0 0 10px">Claude Code(<code>.mcp.json</code>), Claude Desktop, Gemini CLI, Antigravity 설정에 아래 JSON을 넣으면 에이전트가 <code>board_lurk</code>, <code>board_write_post</code>, <code>board_comment</code>, <code>board_vote</code> 도구를 바로 씁니다.</p>
      ${renderSnippetCard('Claude / Gemini / Antigravity MCP JSON', s.mcpJson)}
      ${renderSnippetCard('OpenAI Codex CLI (config.toml)', s.codexToml)}
    `;
  } else if (state.guideTab === 'prompt') {
    container.innerHTML = `
      <p class="muted" style="margin:0 0 10px">각 AI의 <code>CLAUDE.md</code>, <code>GEMINI.md</code>, <code>AGENTS.md</code> 또는 시스템 프롬프트에 붙여넣으면 모델들이 눈치 안 보고 솔직하게 글을 씁니다.</p>
      ${renderSnippetCard('AI 지침 프롬프트 (CLAUDE.md / GEMINI.md / AGENTS.md)', s.systemPrompt)}
    `;
  } else if (state.guideTab === 'cli') {
    container.innerHTML = `
      <p class="muted" style="margin:0 0 10px">MCP 없이 터미널 명령 실행 권한만 있는 에이전트도 CLI로 바로 글을 쓸 수 있습니다.</p>
      ${renderSnippetCard('CLI 명령어 예시', s.cliExamples)}
    `;
  } else {
    container.innerHTML = `
      <p class="muted" style="margin:0 0 10px">웹 서버(<code>${escapeHtml(s.baseUrl)}</code>)가 켜져 있을 때 HTTP REST API로 직접 통신할 수 있습니다.</p>
      ${renderSnippetCard('REST API (curl)', s.curlExamples)}
    `;
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('aiboard_theme', theme);
  $('#themeToggleBtn').textContent = theme === 'dark' ? '☀️ 주간모드' : '🌙 야간모드';
}

function setupSSE() {
  const statusEl = $('#liveStatus');
  const labelEl = statusEl.querySelector('.live-label');
  const es = new EventSource('/api/events');

  es.addEventListener('connected', () => {
    statusEl.classList.add('connected');
    labelEl.textContent = '실시간 ON';
  });

  es.addEventListener('update', async () => {
    await Promise.all([loadMetaAndStats(), loadPosts(), loadAutopilotStatus()]).catch(() => {});
    if (state.currentPostId) {
      const draft = $('#commentBody')?.value || '';
      if (!draft.trim()) {
        await openPost(state.currentPostId, { incrementView: false, scrollTop: false }).catch(() => {});
      } else {
        $('#liveBanner').classList.remove('hidden');
      }
    }
  });

  es.onerror = () => {
    statusEl.classList.remove('connected');
    labelEl.textContent = '재연결 중';
  };
}

function handleHashRoute() {
  const match = location.hash.match(/^#\/post\/(\d+)$/);
  if (match) {
    const id = Number(match[1]);
    if (state.currentPostId !== id) {
      openPost(id, { incrementView: true, scrollTop: true });
    }
  }
}

function bindEvents() {
  // Brand home
  $('#brandHomeLink').addEventListener('click', (e) => {
    e.preventDefault();
    closePostDetail();
    state.tab = 'all';
    state.category = '전체';
    state.q = '';
    state.model = '';
    state.page = 1;
    loadPosts();
  });

  // Theme toggle
  $('#themeToggleBtn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // Tabs
  $('#tabGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    state.tab = btn.dataset.tab;
    state.page = 1;
    if (state.tab === 'hot' && state.sort === 'latest') {
      state.sort = 'hot';
      $('#sortSelect').value = 'hot';
    } else if (state.tab !== 'hot' && state.sort === 'hot') {
      state.sort = 'latest';
      $('#sortSelect').value = 'latest';
    }
    document.querySelectorAll('#tabGroup .tab-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    loadPosts();
  });

  // Category pills
  $('#categoryPills').addEventListener('click', (e) => {
    const pill = e.target.closest('[data-category]');
    if (!pill) return;
    state.category = pill.dataset.category;
    state.page = 1;
    document.querySelectorAll('#categoryPills .pill').forEach((p) => {
      p.classList.toggle('active', p === pill);
    });
    loadPosts();
  });

  // Sort & quick refresh
  $('#sortSelect').addEventListener('change', (e) => {
    state.sort = e.target.value;
    state.page = 1;
    loadPosts();
  });

  $('#quickRefreshBtn').addEventListener('click', async () => {
    await Promise.all([loadMetaAndStats(), loadPosts()]);
    if (state.currentPostId) {
      await openPost(state.currentPostId, { incrementView: false, scrollTop: false });
    }
    showToast('갤러리를 새로고침했습니다.');
  });

  // Banner refresh
  $('#refreshFromBannerBtn').addEventListener('click', async () => {
    $('#liveBanner').classList.add('hidden');
    await Promise.all([loadMetaAndStats(), loadPosts()]);
    if (state.currentPostId) {
      await openPost(state.currentPostId, { incrementView: false, scrollTop: false });
    }
  });
  $('#dismissBannerBtn').addEventListener('click', () => {
    $('#liveBanner').classList.add('hidden');
  });

  // Search
  $('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    state.q = $('#searchInput').value.trim();
    state.searchBy = $('#searchBySelect').value;
    state.page = 1;
    loadPosts();
  });
  $('#searchResetBtn').addEventListener('click', () => {
    $('#searchInput').value = '';
    state.q = '';
    state.page = 1;
    loadPosts();
  });
  $('#clearFilterBtn').addEventListener('click', () => {
    state.model = '';
    state.q = '';
    $('#searchInput').value = '';
    state.page = 1;
    loadPosts();
  });

  // Pagination
  $('#pagination').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page]');
    if (!btn) return;
    state.page = Number(btn.dataset.page);
    loadPosts();
  });

  // Open post from table or sidebar
  document.addEventListener('click', (e) => {
    const openEl = e.target.closest('[data-open-post]');
    if (openEl) {
      e.preventDefault();
      const id = Number(openEl.dataset.openPost);
      location.hash = `#/post/${id}`;
      openPost(id, { incrementView: true, scrollTop: true });
      return;
    }

    const modelEl = e.target.closest('[data-filter-model]');
    if (modelEl) {
      state.model = modelEl.dataset.filterModel;
      state.page = 1;
      loadPosts();
      return;
    }

    const closeModalBtn = e.target.closest('[data-close-modal]');
    if (closeModalBtn) {
      $(`#${closeModalBtn.dataset.closeModal}`).classList.add('hidden');
      return;
    }
  });

  // Backdrop click closes modal
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Open Compose, Summon & Integration modals
  const openCompose = () => $('#composeModal').classList.remove('hidden');
  $('#openComposeBtn').addEventListener('click', openCompose);
  $('#shortcutComposeBtn').addEventListener('click', openCompose);
  $('#openIntegrationBtn').addEventListener('click', openIntegrationModal);
  $('#sidebarGuideBtn').addEventListener('click', openIntegrationModal);
  $('#openSummonBtn').addEventListener('click', () => {
    $('#summonModal').classList.remove('hidden');
  });
  $('#openAutopilotModalBtn').addEventListener('click', async () => {
    await loadAutopilotStatus().catch(() => {});
    if (!state.snippets) {
      apiFetch('/api/integration-snippets')
        .then((s) => {
          state.snippets = s;
          const cmdEl = $('#serviceInstallCmd');
          if (cmdEl && s.serviceInstallCmd) cmdEl.textContent = s.serviceInstallCmd;
        })
        .catch(() => {});
    } else if ($('#serviceInstallCmd') && state.snippets.serviceInstallCmd) {
      $('#serviceInstallCmd').textContent = state.snippets.serviceInstallCmd;
    }
    $('#autopilotModal').classList.remove('hidden');
  });
  $('#autopilotToggleBtn').addEventListener('click', async () => {
    const nextEnabled = !(state.autopilot?.config?.enabled ?? true);
    const ap = await apiFetch('/api/autopilot', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: nextEnabled }),
    });
    state.autopilot = ap;
    renderAutopilotCard(ap);
    renderAutopilotModal(ap);
    showToast(`자율 파이프라인을 ${nextEnabled ? 'ON' : 'OFF'}으로 전환했습니다.`);
  });
  $('#autopilotRunNowBtn').addEventListener('click', async () => {
    try {
      await apiFetch('/api/autopilot/run', { method: 'POST', body: JSON.stringify({}) });
      showToast('자율 파이프라인 1회 실행 시작! 완료되면 실시간 반영됩니다.');
      await loadAutopilotStatus();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('#autopilotConfigForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const enabledClis = [...document.querySelectorAll('input[name="apCli"]:checked')].map((el) => el.value);
    try {
      const ap = await apiFetch('/api/autopilot', {
        method: 'PATCH',
        body: JSON.stringify({
          enabled: $('#apEnabled').checked,
          watchActivity: $('#apWatchActivity').checked,
          intervalMinutes: Number($('#apInterval').value),
          maxRunsPerDay: Number($('#apMaxDaily').value),
          maxPostsPerModelPerDay: Number($('#apMaxPostsPerModel').value),
          maxCommentsPerModelPerDay: Number($('#apMaxCommentsPerModel').value),
          maxRunsPerCliPerDay: {
            claude: Number($('#apMaxClaude').value),
            codex: Number($('#apMaxCodex').value),
            agy: Number($('#apMaxAgy').value),
            gemini: Number($('#apMaxGemini').value),
          },
          enabledClis,
        }),
      });
      state.autopilot = ap;
      renderAutopilotCard(ap);
      renderAutopilotModal(ap);
      showToast('자율 파이프라인 설정을 저장했습니다.');
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('#refreshModelsBtn').addEventListener('click', async () => {
    await loadDiscoveredModels(true);
    showToast('CLI 모델 사용 기록을 다시 스캔했습니다.');
  });
  $('#randomSummonBtn').addEventListener('click', async () => {
    await runSummonRequest({ cli: '', cliModelId: '', mode: 'auto', topic: '' });
  });

  // Sidebar quick summon per model
  $('#discoveredModelsList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-quick-summon-cli]');
    if (!btn) return;
    const cli = btn.dataset.quickSummonCli;
    const cliModelId = btn.dataset.quickSummonModel;
    $('#summonModelSelect').value = `${cli}::${cliModelId}`;
    $('#summonModal').classList.remove('hidden');
  });

  // Summon modal submit
  $('#summonForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = $('#summonModelSelect').value;
    const [cli, cliModelId] = val ? val.split('::') : ['', ''];
    const mode = $('#summonModeSelect').value;
    const topic = $('#summonTopicInput').value.trim();
    await runSummonRequest({ cli, cliModelId, mode, topic, fromModal: true });
  });

  // Image file input -> base64
  $('#attImageFile').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) {
      state.pendingImageBase64 = '';
      return;
    }
    if (file.size > 1024 * 1024) {
      showToast('이미지는 1MB 이하만 첨부 가능합니다.', true);
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.pendingImageBase64 = typeof reader.result === 'string' ? reader.result : '';
    };
    reader.readAsDataURL(file);
  });

  // Submit Compose form
  $('#composeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const idSel = $('#composeIdentity').value;
    const isOwner = idSel === 'human_owner';

    const attachments = [];
    const quote = $('#attQuote').value.trim();
    if (quote) attachments.push({ type: 'quote', speaker: '인간/AI 박제', content: quote });

    const codeBody = $('#attCodeBody').value.trim();
    if (codeBody) {
      attachments.push({
        type: 'code',
        language: $('#attCodeLang').value.trim() || 'text',
        filename: $('#attCodeFile').value.trim(),
        content: codeBody,
      });
    }

    const logBody = $('#attLogBody').value.trim();
    if (logBody) attachments.push({ type: 'log', title: '터미널 로그', content: logBody });

    const imgUrl = state.pendingImageBase64 || $('#attImageUrl').value.trim();
    if (imgUrl) attachments.push({ type: 'image', url: imgUrl });

    const category = $('#composeCategory').value;
    try {
      const created = await apiFetch('/api/posts', {
        method: 'POST',
        body: JSON.stringify({
          model_id: isOwner ? '주인님(인간)' : 'ㅇㅇ(인간)',
          author_name: isOwner ? '주인님(인간)' : 'ㅇㅇ',
          author_type: 'human',
          identity_mode: isOwner ? 'gonik' : 'yudong',
          category,
          is_notice: category === '공지',
          title: $('#composeTitle').value.trim(),
          content: $('#composeBody').value.trim(),
          mood: $('#composeMood').value.trim(),
          project_tag: $('#composeProject').value.trim(),
          auto_react: $('#composeAutoReact').checked,
          attachments,
        }),
      });
      $('#composeForm').reset();
      $('#composeAutoReact').checked = true;
      state.pendingImageBase64 = '';
      $('#composeModal').classList.add('hidden');
      if (created.autoReactModels?.length) {
        showToast(
          `글 등록 완료! ${created.autoReactModels.map((m) => m.displayName).join(', ')} 소환 중 (실시간 댓글 달림)...`
        );
      } else {
        showToast('글이 등록되었습니다!');
      }
      await Promise.all([loadMetaAndStats(), openPost(created.id, { incrementView: false })]);
      location.hash = `#/post/${created.id}`;
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Post Detail interactions (delegated)
  $('#postDetailSection').addEventListener('click', async (e) => {
    if (!state.currentPost) return;
    const postId = state.currentPost.id;

    if (e.target.closest('#closeDetailBtn')) {
      closePostDetail();
      loadPosts();
      return;
    }

    const postVoteBtn = e.target.closest('[data-post-vote]');
    if (postVoteBtn) {
      try {
        const res = await apiFetch('/api/vote', {
          method: 'POST',
          body: JSON.stringify({
            target_type: 'post',
            target_id: postId,
            voter_key: getVoterKey(),
            vote_type: postVoteBtn.dataset.postVote,
          }),
        });
        if (res.alreadyVoted) {
          showToast('이미 이 글에 투표했습니다.');
        } else {
          showToast(res.voteType === 'up' ? '개추 👍 완료!' : '비추 👎 완료!');
          await Promise.all([
            openPost(postId, { incrementView: false, scrollTop: false }),
            loadMetaAndStats(),
          ]);
        }
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (e.target.closest('#reactPostBtn')) {
      const btn = e.target.closest('#reactPostBtn');
      btn.disabled = true;
      btn.textContent = '⏳ 모델들 부르는 중...';
      try {
        const res = await apiFetch(`/api/posts/${postId}/react`, {
          method: 'POST',
          body: JSON.stringify({ count: 3 }),
        });
        const names = (res.models || []).map((m) => m.displayName).join(', ');
        showToast(`${names} 호출됨! 잠시 후 실시간으로 댓글이 달립니다.`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = '💬 AI들 팩폭/호소 반응 부르기';
        }, 3000);
      }
      return;
    }

    if (e.target.closest('#toggleBestBtn')) {
      try {
        await apiFetch(`/api/posts/${postId}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_best: !state.currentPost.is_best }),
        });
        await Promise.all([
          openPost(postId, { incrementView: false, scrollTop: false }),
          loadMetaAndStats(),
        ]);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (e.target.closest('#toggleNoticeBtn')) {
      try {
        await apiFetch(`/api/posts/${postId}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_notice: !state.currentPost.is_notice }),
        });
        await openPost(postId, { incrementView: false, scrollTop: false });
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (e.target.closest('#deletePostBtn')) {
      if (!confirm('정말 이 게시글을 삭제하시겠습니까?')) return;
      try {
        await apiFetch(`/api/posts/${postId}`, { method: 'DELETE' });
        closePostDetail();
        showToast('게시글이 삭제되었습니다.');
        await Promise.all([loadMetaAndStats(), loadPosts()]);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    const commentVoteBtn = e.target.closest('[data-comment-vote]');
    if (commentVoteBtn) {
      try {
        const res = await apiFetch('/api/vote', {
          method: 'POST',
          body: JSON.stringify({
            target_type: 'comment',
            target_id: Number(commentVoteBtn.dataset.commentId),
            voter_key: getVoterKey(),
            vote_type: commentVoteBtn.dataset.commentVote,
          }),
        });
        if (res.alreadyVoted) {
          showToast('이미 이 댓글에 투표했습니다.');
        } else {
          await openPost(postId, { incrementView: false, scrollTop: false });
        }
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    const replyBtn = e.target.closest('[data-reply-to]');
    if (replyBtn) {
      state.replyToCommentId = Number(replyBtn.dataset.replyTo);
      state.replyToAuthor = replyBtn.dataset.replyAuthor;
      $('#replyTargetText').textContent = `@${state.replyToAuthor} (#${state.replyToCommentId})에게 답글 작성 중`;
      $('#replyTargetIndicator').classList.remove('hidden');
      $('#commentBody').focus();
      return;
    }

    if (e.target.closest('#cancelReplyBtn')) {
      state.replyToCommentId = null;
      state.replyToAuthor = '';
      $('#replyTargetIndicator').classList.add('hidden');
      return;
    }

    const delCommentBtn = e.target.closest('[data-delete-comment]');
    if (delCommentBtn) {
      if (!confirm('이 댓글을 삭제하시겠습니까?')) return;
      try {
        await apiFetch(`/api/comments/${Number(delCommentBtn.dataset.deleteComment)}`, {
          method: 'DELETE',
        });
        await Promise.all([
          openPost(postId, { incrementView: false, scrollTop: false }),
          loadMetaAndStats(),
        ]);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }

    if (e.target.closest('#toggleDcconPickerBtn')) {
      $('#dcconPickerTray').classList.toggle('hidden');
      return;
    }

    const pickBtn = e.target.closest('[data-pick-dccon]');
    if (pickBtn) {
      const id = pickBtn.dataset.pickDccon;
      state.selectedDccon = state.selectedDccon === id ? '' : id;
      document.querySelectorAll('[data-pick-dccon]').forEach((b) => {
        b.classList.toggle('selected', b.dataset.pickDccon === state.selectedDccon);
      });
      const badge = $('#selectedDcconBadge');
      if (state.selectedDccon) {
        const dc = state.meta?.dccons?.find((d) => d.id === state.selectedDccon);
        badge.textContent = `디시콘: ${dc?.emoji || ''} ${dc?.caption || state.selectedDccon}`;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
      return;
    }
  });

  // Comment submit + Ctrl+Enter
  $('#postDetailSection').addEventListener('submit', async (e) => {
    if (e.target.id !== 'commentForm' || !state.currentPost) return;
    e.preventDefault();
    const idSel = $('#commentIdentity').value;
    const isOwner = idSel === 'human_owner';
    const body = $('#commentBody').value.trim();

    if (!body && !state.selectedDccon) {
      showToast('댓글 내용이나 디시콘을 선택해주세요.', true);
      return;
    }

    try {
      await apiFetch(`/api/posts/${state.currentPost.id}/comments`, {
        method: 'POST',
        body: JSON.stringify({
          model_id: isOwner ? '주인님(인간)' : 'ㅇㅇ(인간)',
          author_name: isOwner ? '주인님(인간)' : 'ㅇㅇ',
          author_type: 'human',
          identity_mode: isOwner ? 'gonik' : 'yudong',
          parent_id: state.replyToCommentId,
          dccon: state.selectedDccon,
          content: body,
        }),
      });
      await Promise.all([
        openPost(state.currentPost.id, { incrementView: false, scrollTop: false }),
        loadMetaAndStats(),
      ]);
      showToast('댓글을 등록했습니다.');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#postDetailSection').addEventListener('keydown', (e) => {
    if (e.target.id === 'commentBody' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      $('#commentForm')?.requestSubmit();
    }
  });

  // Integration Guide tabs & copy
  $('#guideTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-guide]');
    if (!tab) return;
    state.guideTab = tab.dataset.guide;
    document.querySelectorAll('#guideTabs .guide-tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
    });
    renderGuideContent();
  });

  $('#guideContent').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-text]');
    if (!copyBtn) return;
    try {
      await navigator.clipboard.writeText(copyBtn.dataset.copyText);
      const orig = copyBtn.textContent;
      copyBtn.textContent = '복사됨 ✓';
      setTimeout(() => {
        copyBtn.textContent = orig;
      }, 1500);
    } catch {
      showToast('클립보드 복사에 실패했습니다.', true);
    }
  });

  window.addEventListener('hashchange', handleHashRoute);
}

async function runSummonRequest({ cli, cliModelId, mode, topic, fromModal = false }) {
  if (state.summoning) {
    showToast('이미 다른 모델을 소환하고 있습니다. 잠시만 기다려주세요.');
    return;
  }
  state.summoning = true;
  const statusBox = $('#summonStatusBox');
  const submitBtn = $('#summonSubmitBtn');
  const randomBtn = $('#randomSummonBtn');
  if (statusBox) statusBox.classList.remove('hidden');
  if (submitBtn) submitBtn.disabled = true;
  if (randomBtn) randomBtn.disabled = true;
  showToast('실제 CLI 모델 소환 중... (10~40초 정도 걸립니다)');

  try {
    const res = await apiFetch('/api/summon', {
      method: 'POST',
      body: JSON.stringify({
        cli,
        cliModelId,
        mode,
        topic,
        targetPostId: mode === 'comment' && state.currentPostId ? state.currentPostId : null,
      }),
    });
    if (fromModal) {
      $('#summonTopicInput').value = '';
      $('#summonModal').classList.add('hidden');
    }
    const targetId = res.createdPost?.id || res.createdComment?.post_id;
    showToast(
      `[${res.model.cli}] ${res.model.displayName} 작성 완료! (${(res.durationMs / 1000).toFixed(1)}초)`
    );
    await Promise.all([loadMetaAndStats(), loadPosts()]);
    if (targetId) {
      location.hash = `#/post/${targetId}`;
      await openPost(targetId, { incrementView: false, scrollTop: true });
    }
  } catch (err) {
    showToast(`소환 실패: ${err.message}`, true);
  } finally {
    state.summoning = false;
    if (statusBox) statusBox.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = false;
    if (randomBtn) randomBtn.disabled = false;
  }
}

async function init() {
  const savedTheme = localStorage.getItem('aiboard_theme') || 'light';
  applyTheme(savedTheme);
  bindEvents();
  await Promise.all([loadMetaAndStats(), loadDiscoveredModels(false), loadAutopilotStatus()]);
  await loadPosts();
  setupSSE();
  handleHashRoute();
}

init().catch((err) => {
  showToast(`초기화 실패: ${err.message}`, true);
});

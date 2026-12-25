let appState = null;
let recentTraces = [];
let diskHistory = [];
let activePresence = [];
let selectedTraceId = null;
let selectedProjectFilter = 'all';
let searchQuery = '';
let priorityFilter = 'all';
let activeWorkspaceView = 'kanban';
let activeFeedTab = 'notifications';
let activeInspectorTab = 'pipeline';
let activeRawTable = 'projects';
let connectedClients = 1;
let lastPingMs = null;
let lastSyncedAt = Date.now();
let lastNotifSeenId = 0;
let editingTaskId = null;
let inlineEditingTaskId = null;
let draggedTaskId = null;
let recentlySyncedTaskId = null;

// Real-time user handle & ephemeral client ID
const clientId = `tab_${Math.random().toString(36).slice(2, 9)}`;
let currentUserName = localStorage.getItem('activedb_user') || 'Amina';
let currentTheme = localStorage.getItem('activedb_theme') || 'cyber';

function applyTheme(themeName) {
  currentTheme = themeName;
  document.documentElement.dataset.theme = themeName;
  localStorage.setItem('activedb_theme', themeName);
  document.querySelectorAll('.theme-dot').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themePick === themeName);
  });
}

// Packet animation & Guided Demo state
let animSpeedMultiplier = 1;
let animRunToken = 0;
let soundEnabled = false;
let audioCtx = null;
let demoRunning = false;
let demoAbort = false;

// Command palette state
let cmdOpen = false;
let cmdSelectedIndex = 0;
let cmdResults = [];

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(bytes) {
  if (bytes === 0) return '0 B';
  if (Math.abs(bytes) < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function fmtDelta(bytes) {
  if (bytes === 0) return '±0 B';
  const sign = bytes > 0 ? '+' : '';
  return `${sign}${fmtBytes(bytes)}`;
}

function fmtTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString();
  } catch {
    return iso;
  }
}

function fmtRelative(msOrIso) {
  const ts = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (!ts || Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 3) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

// ======================= OPTIONAL WEB AUDIO SYNTHESIZER =======================

function playTone(freq, duration = 0.08, type = 'sine', gainVal = 0.045) {
  if (!soundEnabled) return;
  try {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, audioCtx.currentTime);
    gain.gain.setValueAtTime(gainVal, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0008, audioCtx.currentTime + duration);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration);
  } catch {
    // Audio unavailable
  }
}

function playChime(kind) {
  if (!soundEnabled) return;
  if (kind === 'success') {
    playTone(523.25, 0.12, 'triangle', 0.05);
    setTimeout(() => playTone(659.25, 0.14, 'triangle', 0.05), 85);
    setTimeout(() => playTone(783.99, 0.2, 'triangle', 0.05), 170);
  } else if (kind === 'critical') {
    playTone(440, 0.12, 'sawtooth', 0.035);
    setTimeout(() => playTone(349.23, 0.18, 'sawtooth', 0.035), 120);
  }
}

// ======================= TOASTS WITH 1-CLICK UNDO =======================

function showToast(title, message, severity = 'success', undoAction = null) {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${severity}`;

  const titleRow = document.createElement('div');
  titleRow.className = 'toast-title';
  const span = document.createElement('span');
  span.textContent = title;
  titleRow.appendChild(span);

  if (typeof undoAction === 'function') {
    const undoBtn = document.createElement('button');
    undoBtn.className = 'toast-undo-btn';
    undoBtn.textContent = '↺ Undo';
    undoBtn.addEventListener('click', async () => {
      undoBtn.disabled = true;
      undoBtn.textContent = 'Undoing...';
      try {
        await undoAction();
        el.remove();
      } catch (err) {
        showToast('Undo Failed', err.message, 'critical');
      }
    });
    titleRow.appendChild(undoBtn);
  }

  const msgDiv = document.createElement('div');
  msgDiv.className = 'toast-msg';
  msgDiv.textContent = message;

  el.appendChild(titleRow);
  el.appendChild(msgDiv);
  stack.appendChild(el);

  const ttl = undoAction ? 7000 : 4500;
  setTimeout(() => el.remove(), ttl);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ======================= LIVE PRESENCE & RTT PING =======================

function sendPresence(activity, taskId = null, clear = false) {
  fetch('/api/presence', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId,
      userName: currentUserName,
      activity,
      taskId,
      clear,
    }),
    keepalive: clear,
  }).catch(() => {});
}

async function measurePing() {
  const t0 = performance.now();
  try {
    const res = await fetch('/api/ping', { cache: 'no-store' });
    if (res.ok) {
      lastPingMs = Math.max(1, Math.round(performance.now() - t0));
      updateSsePill();
    }
  } catch {
    // ignore transient error
  }
}

function updateSsePill() {
  const el = document.getElementById('sseStatusText');
  const pingStr = lastPingMs !== null ? ` · ${lastPingMs}ms` : '';
  el.textContent = `Live SSE · ${connectedClients} tab${connectedClients === 1 ? '' : 's'}${pingStr}`;
}

function renderPresencePill() {
  const others = activePresence.filter((p) => p.clientId !== clientId);
  const pill = document.getElementById('presenceText');
  if (others.length > 0) {
    pill.textContent = `${currentUserName} (+${others.length} active)`;
  } else {
    pill.textContent = currentUserName;
  }
}

// ======================= ANIMATED PHYSICAL PACKET VISUALIZER =======================

function resetPacketStageVisuals() {
  document.querySelectorAll('.pnode').forEach((n) => n.classList.remove('active', 'visited'));
  document.querySelectorAll('.spark-pill').forEach((s) => s.classList.remove('lit'));
  document.querySelectorAll('.step-card').forEach((c) => c.classList.remove('step-highlight'));
}

async function playPacketAnimation(trace) {
  if (!trace) return;
  const myToken = ++animRunToken;

  const orb = document.getElementById('signalOrb');
  const orbLabel = document.getElementById('orbLabel');
  const wireProgress = document.getElementById('wireProgress');
  const ticker = document.getElementById('packetTickerText');
  const dot = document.getElementById('stageStatusDot');
  const replayBtn = document.getElementById('btnReplayPacket');
  replayBtn.disabled = false;

  resetPacketStageVisuals();
  dot.className = 'stage-dot running';
  orb.classList.add('visible');

  const s1 = trace.step1_client;
  const s2 = trace.step2_serverSql;
  const s3 = trace.step3_activeTriggers;
  const s4 = trace.step4_physicalDisk;
  const s5 = trace.step5_realtimeBroadcast;

  document.getElementById('nodeBadge1').textContent = `${s1.method} ${s1.endpoint}`;
  document.getElementById('nodeBadge2').textContent = s2.sql.split(' ').slice(0, 3).join(' ');
  document.getElementById('nodeBadge3').textContent =
    s3.firedCount > 0 ? `⚡ ${s3.firedCount} trigger${s3.firedCount === 1 ? '' : 's'} fired` : '0 triggers fired';
  document.getElementById('nodeBadge4').textContent =
    s4.walDeltaBytes < 0
      ? `FLUSH ${fmtDelta(s4.dbDeltaBytes)} .db`
      : `WAL ${fmtDelta(s4.walDeltaBytes)} (${s4.walFramesAfter}f)`;
  document.getElementById('nodeBadge5').textContent = `${s5.clientsNotified} tab${s5.clientsNotified === 1 ? '' : 's'} pushed`;

  const hopFreqs = [330, 392, 493.88, 587.33, 659.25];
  const hops = [
    {
      step: 1,
      pct: 0,
      orbText: `${s1.method} JSON`,
      msg: `Step 1/5 · Browser DOM dispatched ${s1.method} ${s1.endpoint} over loopback TCP`,
    },
    {
      step: 2,
      pct: 25,
      orbText: 'SQL TXN',
      msg: `Step 2/5 · Node.js API opened SQLite transaction (${s2.transaction})`,
    },
    {
      step: 3,
      pct: 50,
      orbText: s3.firedCount > 0 ? `⚡ ${s3.firedCount} ECA` : 'NO ECA',
      msg:
        s3.firedCount > 0
          ? `Step 3/5 · Active DB ECA engine fired ${s3.firedCount} trigger(s): ${s3.firedRules
              .map((r) => r.triggerSqlName)
              .join(' → ')}`
          : `Step 3/5 · Active DB evaluated ECA rules (0 triggers fired for this operation)`,
    },
    {
      step: 4,
      pct: 75,
      orbText: s4.walDeltaBytes < 0 ? 'CHECKPOINT' : '4KB WAL',
      msg: `Step 4/5 · NTFS Disk commit complete in ${trace.durationMs} ms (.db ${fmtBytes(
        s4.dbBytesAfter
      )}, -wal ${fmtBytes(s4.walBytesAfter)})`,
    },
    {
      step: 5,
      pct: 100,
      orbText: 'SSE PUSH',
      msg: `Step 5/5 · Broadcast fresh DB state via /api/events to ${s5.clientsNotified} connected browser tab(s)`,
    },
  ];

  const baseDelay = Math.round(410 * animSpeedMultiplier);

  for (let i = 0; i < hops.length; i++) {
    const hop = hops[i];
    if (myToken !== animRunToken) return;

    playTone(hopFreqs[i], 0.075, 'sine', 0.032);
    orb.style.left = `${hop.pct}%`;
    wireProgress.style.width = `${hop.pct}%`;
    orbLabel.textContent = hop.orbText;
    ticker.textContent = hop.msg;

    document.querySelectorAll('.pnode').forEach((n) => {
      const idx = Number(n.dataset.node);
      n.classList.toggle('active', idx === hop.step);
      if (idx < hop.step) n.classList.add('visited');
    });

    document.querySelectorAll('.step-card').forEach((c) => {
      c.classList.toggle('step-highlight', c.classList.contains(`step-${hop.step}`));
    });

    if (hop.step === 3 && s3.firedCount > 0) {
      const hasProjectTouch = s3.firedRules.some(
        (r) => r.ruleName.includes('sync') || r.ruleName.includes('project_auto')
      );
      if (hasProjectTouch) document.getElementById('sparkProjects')?.classList.add('lit');
      if (s3.newAudits.length > 0) document.getElementById('sparkAudit')?.classList.add('lit');
      if (s3.newNotifications.length > 0) document.getElementById('sparkNotif')?.classList.add('lit');
    }

    await sleep(baseDelay);
  }

  if (myToken !== animRunToken) return;
  document.querySelectorAll('.pnode').forEach((n) => {
    n.classList.remove('active');
    n.classList.add('visited');
  });
  document.querySelectorAll('.step-card').forEach((c) => c.classList.remove('step-highlight'));
  dot.className = 'stage-dot done';
  ticker.textContent = `Completed "${trace.actionLabel}" across all 5 physical layers in ${trace.durationMs} ms · Press R to replay or click any node.`;
  setTimeout(() => {
    if (myToken === animRunToken) orb.classList.remove('visible');
  }, 850);
}

// ======================= 1-CLICK LIVE GUIDED DEMO =======================

async function runLiveGuidedDemo() {
  const btn = document.getElementById('btnLiveDemo');
  if (demoRunning) {
    demoAbort = true;
    return;
  }

  demoRunning = true;
  demoAbort = false;
  btn.classList.add('running');
  btn.textContent = '■ Stop Demo';

  // Switch to Slow-Mo & Kanban so user sees every hop clearly
  const prevSpeed = animSpeedMultiplier;
  animSpeedMultiplier = 2.0;
  document.querySelectorAll('.speed-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) > 1));
  switchWorkspaceView('kanban');
  switchInspectorTab('pipeline');

  try {
    const projectId = appState?.projects[0]?.id || 1;
    showToast('▶ Live Demo (1/3)', 'Creating a CRITICAL task to trigger instant SQLite ECA escalation...', 'warning');
    const created = await api('POST', '/api/tasks', {
      project_id: projectId,
      title: 'Live Demo: Verify WAL Sync & ECA Escalation',
      assignee: currentUserName,
      priority: 'critical',
      status: 'in_progress',
      notes: 'Created automatically by Live Guided Demo to demonstrate active triggers.',
    });

    await sleep(4800);
    if (demoAbort) return;

    showToast('▶ Live Demo (2/3)', `Moving Task #${created.task.id} to Done — watch SQLite stamp completed_at & update progress!`, 'success');
    await api('PATCH', `/api/tasks/${created.task.id}`, { status: 'done' });

    await sleep(4800);
    if (demoAbort) return;

    showToast('▶ Live Demo (3/3)', 'Flushing pending WAL frames straight into active_tracker.db on NTFS disk!', 'success');
    switchInspectorTab('disk');
    await api('POST', '/api/db/checkpoint');

    await sleep(3200);
    if (!demoAbort) {
      showToast('✨ Live Guided Demo Complete', 'You just watched INSERT triggers, STATUS triggers, and a physical WAL disk flush live!', 'success');
    }
  } catch (err) {
    showToast('Demo Interrupted', err.message, 'critical');
  } finally {
    demoRunning = false;
    demoAbort = false;
    animSpeedMultiplier = prevSpeed;
    document.querySelectorAll('.speed-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) === prevSpeed));
    btn.classList.remove('running');
    btn.textContent = '▶ Live Guided Demo';
  }
}

// ======================= OPTIMISTIC MUTATIONS WITH UNDO =======================

async function moveTaskStatus(taskId, newStatus) {
  const existing = appState?.tasks.find((t) => t.id === taskId);
  if (!existing || existing.status === newStatus) return;
  const oldStatus = existing.status;

  // Instant optimistic feedback
  const card = document.querySelector(`[data-task-id="${taskId}"]`);
  card?.classList.add('optimistic');
  recentlySyncedTaskId = taskId;

  try {
    await api('PATCH', `/api/tasks/${taskId}`, { status: newStatus });
    showToast(
      `Task #${taskId} → ${newStatus.replace('_', ' ')}`,
      `SQLite updated status & fired ECA triggers.`,
      'success',
      async () => {
        recentlySyncedTaskId = taskId;
        await api('PATCH', `/api/tasks/${taskId}`, { status: oldStatus });
      }
    );
  } catch (err) {
    card?.classList.remove('optimistic');
    showToast('Move Failed', err.message, 'critical');
  }
}

async function deleteTaskWithUndo(taskId) {
  const existing = appState?.tasks.find((t) => t.id === taskId);
  if (!existing) return;
  const backup = { ...existing };

  document.querySelector(`[data-task-id="${taskId}"]`)?.classList.add('optimistic');
  try {
    await api('DELETE', `/api/tasks/${taskId}`);
    showToast(
      `Deleted Task #${taskId}`,
      `"${backup.title}" removed (DELETE trigger recalculated project).`,
      'warning',
      async () => {
        const res = await api('POST', '/api/tasks', {
          project_id: backup.project_id,
          title: backup.title,
          assignee: backup.assignee,
          priority: backup.priority,
          status: backup.status,
          due_date: backup.due_date || '',
          notes: backup.notes || '',
        });
        recentlySyncedTaskId = res.task?.id || null;
      }
    );
  } catch (err) {
    showToast('Delete Failed', err.message, 'critical');
  }
}

// ======================= INLINE DOUBLE-CLICK RENAME =======================

function startInlineRename(titleEl, taskId) {
  if (titleEl.querySelector('input')) return;
  const task = appState?.tasks.find((t) => t.id === taskId);
  if (!task) return;

  inlineEditingTaskId = taskId;
  const parentCard = titleEl.closest('.kcard');
  if (parentCard) parentCard.draggable = false;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-edit-input';
  input.value = task.title;

  const originalHtml = titleEl.innerHTML;
  titleEl.innerHTML = '';
  titleEl.appendChild(input);
  input.focus();
  input.select();

  sendPresence(`Renaming Task #${taskId}`, taskId);

  let committed = false;
  const finish = async (save) => {
    if (committed) return;
    committed = true;
    inlineEditingTaskId = null;
    if (parentCard) parentCard.draggable = true;
    sendPresence('Viewing workspace');
    const nextTitle = input.value.trim();
    if (save && nextTitle && nextTitle !== task.title) {
      recentlySyncedTaskId = taskId;
      try {
        await api('PATCH', `/api/tasks/${taskId}`, { title: nextTitle });
      } catch (err) {
        titleEl.innerHTML = originalHtml;
        showToast('Rename Failed', err.message, 'critical');
      }
    } else {
      titleEl.innerHTML = originalHtml;
    }
  };

  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

// ======================= FILTERING HELPER =======================

function getFilteredTasks() {
  if (!appState) return [];
  const q = searchQuery.trim().toLowerCase();
  return appState.tasks.filter((t) => {
    if (selectedProjectFilter !== 'all' && String(t.project_id) !== String(selectedProjectFilter)) {
      return false;
    }
    if (priorityFilter !== 'all' && t.priority !== priorityFilter) {
      return false;
    }
    if (q) {
      const hay = `#${t.id} ${t.title} ${t.assignee} ${t.notes || ''} ${t.priority} ${t.status}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// ======================= RENDERING =======================

function renderTopbar() {
  if (!appState) return;
  const { files, pragmas } = appState.storage;
  document.getElementById('diskMeterText').textContent =
    `DB: ${fmtBytes(files.dbBytes)} · WAL: ${fmtBytes(files.walBytes)} (${pragmas.walFrames}f)`;

  const unread = appState.notifications.filter((n) => n.is_read === 0).length;
  const badge = document.getElementById('unreadBadge');
  badge.textContent = unread;
  badge.className = unread === 0 ? 'badge zero' : 'badge';
  renderPresencePill();
}

function renderProjects() {
  const grid = document.getElementById('projectsGrid');
  const select = document.getElementById('taskProjectSelect');
  const filterBar = document.getElementById('projectFilterBar');

  const prevSelectedProject = select.value;

  grid.innerHTML = appState.projects
    .map(
      (p) => `
      <div class="project-card ${p.status === 'completed' ? 'completed' : ''} ${
        String(selectedProjectFilter) === String(p.id) ? 'selected' : ''
      }" data-project-id="${p.id}">
        <div class="project-top">
          <span class="project-name">${esc(p.name)}</span>
          <span class="status-chip ${p.status}">${esc(p.status)}</span>
        </div>
        <div class="project-desc">${esc(p.description || 'No description')}</div>
        <div class="progress-row">
          <span>${p.completed_tasks}/${p.total_tasks} tasks done</span>
          <strong>${p.progress_pct}%</strong>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width: ${p.progress_pct}%"></div>
        </div>
      </div>`
    )
    .join('');

  grid.querySelectorAll('.project-card').forEach((card) => {
    card.addEventListener('click', () => {
      const id = card.dataset.projectId;
      selectedProjectFilter = selectedProjectFilter === id ? 'all' : id;
      renderProjects();
      renderWorkspaceViews();
    });
  });

  select.innerHTML = appState.projects
    .map((p) => `<option value="${p.id}">${esc(p.name)}</option>`)
    .join('');
  if (prevSelectedProject && appState.projects.some((p) => String(p.id) === prevSelectedProject)) {
    select.value = prevSelectedProject;
  }

  filterBar.innerHTML = `
    <button class="filter-pill ${selectedProjectFilter === 'all' ? 'active' : ''}" data-filter="all">All Projects</button>
    ${appState.projects
      .map(
        (p) => `
      <button class="filter-pill ${String(selectedProjectFilter) === String(p.id) ? 'active' : ''}" data-filter="${p.id}">
        ${esc(p.name)}
      </button>`
      )
      .join('')}
  `;

  filterBar.querySelectorAll('.filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedProjectFilter = btn.dataset.filter;
      renderProjects();
      renderWorkspaceViews();
    });
  });
}

function getPresenceBadgeForTask(taskId) {
  const active = activePresence.find((p) => p.taskId === taskId);
  if (!active) return '';
  return `<div class="live-presence-tag">● ${esc(active.userName)}: ${esc(active.activity)}</div>`;
}

function renderKanban(filtered) {
  const projectMap = new Map(appState.projects.map((p) => [p.id, p]));
  const buckets = { todo: [], in_progress: [], done: [] };
  for (const t of filtered) {
    (buckets[t.status] || buckets.todo).push(t);
  }

  for (const status of ['todo', 'in_progress', 'done']) {
    document.getElementById(`count-${status}`).textContent = buckets[status].length;
    const zone = document.getElementById(`col-${status}`);
    if (buckets[status].length === 0) {
      zone.innerHTML = `<div class="kempty">Drop a card here</div>`;
      continue;
    }

    zone.innerHTML = buckets[status]
      .map((t) => {
        const proj = projectMap.get(t.project_id);
        const nextStatus = status === 'todo' ? 'in_progress' : status === 'in_progress' ? 'done' : 'todo';
        const nextLabel = status === 'todo' ? 'Start →' : status === 'in_progress' ? 'Done ✓' : '↺ Reopen';
        const flashClass = recentlySyncedTaskId === t.id ? 'just-synced' : '';
        return `
        <article class="kcard priority-${t.priority} status-${t.status} ${flashClass}" draggable="true" data-task-id="${t.id}">
          <div class="kcard-top">
            <span class="kcard-id">#${t.id}</span>
            <span class="prio-tag ${t.priority}">${esc(t.priority)}${t.priority === 'critical' ? ' ⚡' : ''}</span>
          </div>
          <div class="kcard-title" data-inline-title="${t.id}" title="Double-click to rename inline">${esc(t.title)}</div>
          <div class="kcard-meta">
            <span>📁 ${esc(proj ? proj.name : `#${t.project_id}`)}</span>
            <span>👤 ${esc(t.assignee)}</span>
            ${t.due_date ? `<span>📅 ${esc(t.due_date)}</span>` : ''}
          </div>
          ${getPresenceBadgeForTask(t.id)}
          <div class="kcard-foot">
            <button type="button" class="kmove-btn" data-open-drawer="${t.id}">Details</button>
            <button type="button" class="kmove-btn" data-quick-status="${nextStatus}" data-id="${t.id}">${nextLabel}</button>
          </div>
        </article>`;
      })
      .join('');

    zone.querySelectorAll('.kcard').forEach((card) => {
      card.addEventListener('dragstart', (e) => {
        draggedTaskId = Number(card.dataset.taskId);
        card.classList.add('dragging');
        sendPresence(`Dragging Task #${draggedTaskId}`, draggedTaskId);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(draggedTaskId));
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('dragging');
        draggedTaskId = null;
        sendPresence('Viewing workspace');
        document.querySelectorAll('.kanban-dropzone').forEach((z) => z.classList.remove('drag-over'));
      });
      card.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.closest('input')) return;
        if (e.detail === 1) {
          // Single-click opens drawer unless user double-clicks title
          if (e.target.closest('[data-inline-title]')) return;
          openTaskDrawer(Number(card.dataset.taskId));
        }
      });
    });

    zone.querySelectorAll('[data-inline-title]').forEach((titleEl) => {
      titleEl.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        startInlineRename(titleEl, Number(titleEl.dataset.inlineTitle));
      });
    });

    zone.querySelectorAll('[data-open-drawer]').forEach((btn) => {
      btn.addEventListener('click', () => openTaskDrawer(Number(btn.dataset.openDrawer)));
    });

    zone.querySelectorAll('[data-quick-status]').forEach((btn) => {
      btn.addEventListener('click', () => moveTaskStatus(Number(btn.dataset.id), btn.dataset.quickStatus));
    });
  }
}

function renderTasksList(filtered) {
  const list = document.getElementById('tasksList');
  const projectMap = new Map(appState.projects.map((p) => [p.id, p]));

  if (filtered.length === 0) {
    list.innerHTML = `<div class="pipeline-empty">No tasks match your current filters.</div>`;
    return;
  }

  list.innerHTML = filtered
    .map((t) => {
      const proj = projectMap.get(t.project_id);
      const flashClass = recentlySyncedTaskId === t.id ? 'just-synced' : '';
      return `
      <div class="task-item priority-${t.priority} status-${t.status} ${flashClass}" data-task-id="${t.id}">
        <div class="task-main">
          <div>
            <div class="task-title" data-inline-title="${t.id}" title="Double-click to rename inline">#${t.id} · ${esc(t.title)}</div>
            <div class="task-meta">
              <span>📁 ${esc(proj ? proj.name : `Project #${t.project_id}`)}</span>
              <span>👤 ${esc(t.assignee)}</span>
              ${t.due_date ? `<span>📅 Due ${esc(t.due_date)}</span>` : ''}
              ${t.completed_at ? `<span>✅ Trigger stamped: <span data-rel-ts="${esc(t.completed_at)}">${fmtRelative(t.completed_at)}</span></span>` : ''}
            </div>
            ${getPresenceBadgeForTask(t.id)}
          </div>
          <div style="display:flex;gap:6px">
            <button class="kmove-btn" data-open-drawer="${t.id}">Edit</button>
            <button class="btn-del" data-action="delete" data-id="${t.id}">Delete</button>
          </div>
        </div>

        <div class="task-controls">
          <div class="status-stepper">
            <button class="step-btn todo ${t.status === 'todo' ? 'active' : ''}" data-action="status" data-id="${t.id}" data-val="todo">Todo</button>
            <button class="step-btn in_progress ${t.status === 'in_progress' ? 'active' : ''}" data-action="status" data-id="${t.id}" data-val="in_progress">In Progress</button>
            <button class="step-btn done ${t.status === 'done' ? 'active' : ''}" data-action="status" data-id="${t.id}" data-val="done">Done</button>
          </div>

          <div class="task-right-actions">
            <label style="font-size:11px;color:var(--muted)">Priority:</label>
            <select class="mini-select" data-action="priority" data-id="${t.id}">
              <option value="low" ${t.priority === 'low' ? 'selected' : ''}>Low</option>
              <option value="medium" ${t.priority === 'medium' ? 'selected' : ''}>Medium</option>
              <option value="high" ${t.priority === 'high' ? 'selected' : ''}>High</option>
              <option value="critical" ${t.priority === 'critical' ? 'selected' : ''}>Critical ⚡</option>
            </select>
          </div>
        </div>
      </div>`;
    })
    .join('');

  list.querySelectorAll('[data-inline-title]').forEach((titleEl) => {
    titleEl.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startInlineRename(titleEl, Number(titleEl.dataset.inlineTitle));
    });
  });

  list.querySelectorAll('[data-open-drawer]').forEach((el) => {
    el.addEventListener('click', () => openTaskDrawer(Number(el.dataset.openDrawer)));
  });

  list.querySelectorAll('[data-action="status"]').forEach((btn) => {
    btn.addEventListener('click', () => moveTaskStatus(Number(btn.dataset.id), btn.dataset.val));
  });

  list.querySelectorAll('[data-action="priority"]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      recentlySyncedTaskId = Number(sel.dataset.id);
      try {
        await api('PATCH', `/api/tasks/${sel.dataset.id}`, { priority: sel.value });
      } catch (e) {
        showToast('Error', e.message, 'critical');
      }
    });
  });

  list.querySelectorAll('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener('click', () => deleteTaskWithUndo(Number(btn.dataset.id)));
  });
}

function renderAnalytics() {
  const el = document.getElementById('analyticsContainer');
  const tasks = appState.tasks;
  const total = Math.max(1, tasks.length);
  const cTodo = tasks.filter((t) => t.status === 'todo').length;
  const cProg = tasks.filter((t) => t.status === 'in_progress').length;
  const cDone = tasks.filter((t) => t.status === 'done').length;

  const C = 238.76;
  const segDone = (cDone / total) * C;
  const segProg = (cProg / total) * C;
  const segTodo = (cTodo / total) * C;

  const maxFire = Math.max(1, ...appState.ecaRules.map((r) => r.fire_count));

  const pts = diskHistory.length > 0 ? diskHistory : [{ dbBytes: appState.storage.files.dbBytes, walBytes: appState.storage.files.walBytes, time: 'Now' }];
  const maxBytes = Math.max(4096, ...pts.map((p) => Math.max(p.dbBytes, p.walBytes)));
  const W = 520;
  const H = 110;
  const pad = 10;

  const toCoords = (key) =>
    pts
      .map((p, i) => {
        const x = pts.length === 1 ? W / 2 : pad + (i / (pts.length - 1)) * (W - pad * 2);
        const y = H - pad - (p[key] / maxBytes) * (H - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  el.innerHTML = `
    <div class="chart-card">
      <h3><span>Task Status Distribution</span><span class="mono">${Math.round((cDone / total) * 100)}% Done</span></h3>
      <div class="donut-wrap">
        <svg width="98" height="98" viewBox="0 0 100 100" aria-label="Task status chart">
          <circle cx="50" cy="50" r="38" fill="none" stroke="#1e293b" stroke-width="13" />
          <circle cx="50" cy="50" r="38" fill="none" stroke="#10b981" stroke-width="13"
            stroke-dasharray="${segDone} ${C}" stroke-dashoffset="0" transform="rotate(-90 50 50)" />
          <circle cx="50" cy="50" r="38" fill="none" stroke="#06b6d4" stroke-width="13"
            stroke-dasharray="${segProg} ${C}" stroke-dashoffset="-${segDone}" transform="rotate(-90 50 50)" />
          <circle cx="50" cy="50" r="38" fill="none" stroke="#64748b" stroke-width="13"
            stroke-dasharray="${segTodo} ${C}" stroke-dashoffset="-${segDone + segProg}" transform="rotate(-90 50 50)" />
          <text x="50" y="54" text-anchor="middle" fill="#e2e8f0" font-size="16" font-weight="700">${tasks.length}</text>
        </svg>
        <div class="donut-legend">
          <div class="legend-item"><span class="legend-swatch" style="background:#10b981"></span> Done: <strong>${cDone}</strong></div>
          <div class="legend-item"><span class="legend-swatch" style="background:#06b6d4"></span> In Progress: <strong>${cProg}</strong></div>
          <div class="legend-item"><span class="legend-swatch" style="background:#64748b"></span> Todo: <strong>${cTodo}</strong></div>
        </div>
      </div>
    </div>

    <div class="chart-card">
      <h3><span>Active ECA Trigger Executions</span><span class="mono">SQLite Engine</span></h3>
      <div class="bar-list">
        ${appState.ecaRules
          .map(
            (r) => `
          <div class="bar-row">
            <div class="bar-row-head">
              <span>${esc(r.display_name.length > 28 ? `${r.display_name.slice(0, 27)}…` : r.display_name)}</span>
              <strong class="mono">${r.fire_count}</strong>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width:${Math.round((r.fire_count / maxFire) * 100)}%"></div>
            </div>
          </div>`
          )
          .join('')}
      </div>
    </div>

    <div class="chart-card full">
      <h3>
        <span>Physical Disk &amp; WAL Growth Over Time (${pts.length} samples)</span>
        <span class="mono" style="font-size:11px">
          <span style="color:#06b6d4">■ Main .db (${fmtBytes(appState.storage.files.dbBytes)})</span> &nbsp;
          <span style="color:#f59e0b">■ WAL (${fmtBytes(appState.storage.files.walBytes)})</span>
        </span>
      </h3>
      <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:115px;background:#080e1c;border-radius:8px;border:1px solid #1e293b">
        <polyline fill="none" stroke="#06b6d4" stroke-width="2.5" points="${toCoords('dbBytes')}" />
        <polyline fill="none" stroke="#f59e0b" stroke-width="2.5" points="${toCoords('walBytes')}" />
      </svg>
      <div class="hint" style="margin-top:5px">
        Watch the amber WAL line climb with every drag/edit, then snap to 0 B when you click <strong>Flush WAL → Disk</strong>!
      </div>
    </div>
  `;
}

function renderWorkspaceViews() {
  const filtered = getFilteredTasks();
  document.getElementById('taskCountLabel').textContent = `${filtered.length} of ${appState.tasks.length} task${appState.tasks.length === 1 ? '' : 's'}`;
  renderKanban(filtered);
  renderTasksList(filtered);
  renderAnalytics();
}

function renderFeed() {
  document.getElementById('notifCount').textContent = appState.notifications.length;
  document.getElementById('auditCount').textContent = appState.auditLog.length;

  const box = document.getElementById('feedContent');
  if (activeFeedTab === 'notifications') {
    if (appState.notifications.length === 0) {
      box.innerHTML = `<div class="hint">No trigger notifications yet. Drag a task or click ▶ Live Guided Demo!</div>`;
      return;
    }
    box.innerHTML = appState.notifications
      .map(
        (n) => `
      <div class="feed-row sev-${n.severity}">
        <div class="feed-row-top">
          <strong>${esc(n.title)}</strong>
          <span class="feed-trigger">${esc(n.source_trigger)} · <span data-rel-ts="${esc(n.created_at)}">${fmtRelative(n.created_at)}</span></span>
        </div>
        <div>${esc(n.message)}</div>
      </div>`
      )
      .join('');
  } else {
    if (appState.auditLog.length === 0) {
      box.innerHTML = `<div class="hint">No audit rows yet.</div>`;
      return;
    }
    box.innerHTML = appState.auditLog
      .map(
        (a) => `
      <div class="feed-row">
        <div class="feed-row-top">
          <strong>[${esc(a.event_type)}] ${esc(a.entity_type)} #${a.entity_id}</strong>
          <span class="feed-trigger">${esc(a.trigger_name)} · <span data-rel-ts="${esc(a.created_at)}">${fmtRelative(a.created_at)}</span></span>
        </div>
        <div>${esc(a.details)}</div>
      </div>`
      )
      .join('');
  }
}

function renderPipeline() {
  const chipsEl = document.getElementById('traceChips');
  const container = document.getElementById('pipelineContainer');

  if (recentTraces.length === 0) {
    chipsEl.innerHTML = `<span class="hint">No transactions recorded yet in this session</span>`;
    container.innerHTML = `
      <div class="pipeline-empty">
        <h3>Drag any Kanban card or press "▶ Live Guided Demo"</h3>
        <p style="font-size:12px;margin:8px 0 0;line-height:1.5">
          Every action fires the animated packet visualizer above AND logs exact HTTP payloads, SQL statements, fired SQLite ECA triggers, real disk/WAL byte changes, and SSE live push telemetry here.
        </p>
      </div>`;
    return;
  }

  if (!selectedTraceId || !recentTraces.some((t) => t.id === selectedTraceId)) {
    selectedTraceId = recentTraces[0].id;
  }

  document.getElementById('btnReplayPacket').disabled = false;

  chipsEl.innerHTML = recentTraces
    .slice(0, 6)
    .map(
      (t) => `
    <button class="trace-chip ${t.id === selectedTraceId ? 'active' : ''}" data-trace-id="${t.id}">
      ${esc(t.actionLabel.slice(0, 26))}${t.actionLabel.length > 26 ? '…' : ''}
    </button>`
    )
    .join('');

  chipsEl.querySelectorAll('.trace-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedTraceId = btn.dataset.traceId;
      renderPipeline();
      const chosen = recentTraces.find((x) => x.id === selectedTraceId);
      if (chosen) playPacketAnimation(chosen);
    });
  });

  const t = recentTraces.find((x) => x.id === selectedTraceId) || recentTraces[0];
  const s1 = t.step1_client;
  const s2 = t.step2_serverSql;
  const s3 = t.step3_activeTriggers;
  const s4 = t.step4_physicalDisk;
  const s5 = t.step5_realtimeBroadcast;

  const triggersHtml =
    s3.firedCount === 0
      ? `<div class="hint">No ECA triggers fired for this operation${
          s3.disabledRulesCount > 0 ? ` (${s3.disabledRulesCount} rule(s) currently disabled)` : ''
        }.</div>`
      : s3.firedRules
          .map(
            (r) => `
          <div class="eca-fired-item">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
              <strong>⚡ ${esc(r.displayName)}</strong>
              <code style="font-size:10.5px;color:#fcd34d">${esc(r.triggerSqlName)}</code>
            </div>
            <div class="eca-triple">
              <div class="eca-box"><strong>EVENT</strong>${esc(r.event)}</div>
              <div class="eca-box"><strong>CONDITION</strong>${esc(r.condition)}</div>
              <div class="eca-box"><strong>ACTION</strong>${esc(r.action)}</div>
            </div>
          </div>`
          )
          .join('');

  const sideEffectsHtml =
    s3.newAudits.length > 0 || s3.newNotifications.length > 0
      ? `<div style="margin-top:8px;font-size:11.5px;color:#cbd5e1">
          <strong>Auto-generated rows inside SQLite:</strong>
          +${s3.newAudits.length} audit_log row(s), +${s3.newNotifications.length} notification(s)
        </div>`
      : '';

  container.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--muted);padding:0 2px">
      <span><strong>Operation:</strong> ${esc(t.actionLabel)}</span>
      <span class="mono">Commit: <strong>${t.durationMs} ms</strong> · ${fmtTime(t.timestamp)}</span>
    </div>

    <div class="step-card step-1">
      <div class="step-head">
        <div class="step-title"><span class="step-num">STEP 1</span> Browser UI → HTTP Request</div>
        <span class="step-badge">${esc(s1.method)} ${esc(s1.endpoint)}</span>
      </div>
      <pre class="code-block">${esc(JSON.stringify(s1.payload, null, 2))}</pre>
    </div>

    <div class="step-arrow">↓ TCP Loopback (127.0.0.1:3456) ↓</div>

    <div class="step-card step-2">
      <div class="step-head">
        <div class="step-title"><span class="step-num">STEP 2</span> Node.js Server → SQLite Transaction</div>
        <span class="step-badge">${esc(s2.transaction)}</span>
      </div>
      <pre class="code-block">${esc(s2.sql)}\n-- Bound Params: ${esc(JSON.stringify(s2.params))}</pre>
    </div>

    <div class="step-arrow">↓ Inside SQLite Engine (Active DBMS ECA Rules) ↓</div>

    <div class="step-card step-3">
      <div class="step-head">
        <div class="step-title"><span class="step-num">STEP 3</span> Active Database ECA Trigger Engine</div>
        <span class="step-badge ${s3.firedCount > 0 ? 'fired' : ''}">
          ${s3.firedCount} Trigger${s3.firedCount === 1 ? '' : 's'} Fired
        </span>
      </div>
      ${triggersHtml}
      ${sideEffectsHtml}
    </div>

    <div class="step-arrow">↓ OS File System Write (4KB B-Tree Pages &amp; WAL Frames) ↓</div>

    <div class="step-card step-4">
      <div class="step-head">
        <div class="step-title"><span class="step-num">STEP 4</span> Physical Disk &amp; WAL Storage</div>
        <span class="step-badge">Journal: ${esc(s4.journalMode.toUpperCase())}</span>
      </div>
      <div class="disk-delta-grid">
        <div class="metric-box">
          <div class="metric-label">Main .db File</div>
          <div class="metric-val">${fmtBytes(s4.dbBytesAfter)}</div>
          <div class="metric-delta ${s4.dbDeltaBytes < 0 ? 'neg' : ''}">${fmtDelta(s4.dbDeltaBytes)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">WAL File (-wal)</div>
          <div class="metric-val">${fmtBytes(s4.walBytesAfter)}</div>
          <div class="metric-delta ${s4.walDeltaBytes < 0 ? 'neg' : ''}">
            ${fmtDelta(s4.walDeltaBytes)} (${s4.walFramesAfter} frames)
          </div>
        </div>
        <div class="metric-box">
          <div class="metric-label">SQLite 4KB Pages</div>
          <div class="metric-val">${s4.pageCountAfter} pages</div>
          <div class="metric-delta">${s4.pageSize} B / page</div>
        </div>
      </div>
    </div>

    <div class="step-arrow">↓ Real-Time Push to Subscribed Clients ↓</div>

    <div class="step-card step-5">
      <div class="step-head">
        <div class="step-title"><span class="step-num">STEP 5</span> Live SSE Broadcast → UI Re-Render</div>
        <span class="step-badge live">${s5.clientsNotified} Client(s) Updated Live</span>
      </div>
      <div class="hint" style="margin:0">
        Pushed fresh snapshot + trace over <code>${esc(s5.channel)}</code> (${esc(s5.protocol)}).
      </div>
    </div>
  `;
}

function renderEcaRules() {
  const list = document.getElementById('ecaRulesList');
  const triggerSqlMap = new Map(appState.storage.triggers.map((t) => [t.name, t.sql]));

  list.innerHTML = appState.ecaRules
    .map((r) => {
      const sqlNames = r.trigger_sql_name.split('/').map((s) => s.trim());
      const ddl = sqlNames
        .map((n) => triggerSqlMap.get(n) || '')
        .filter(Boolean)
        .join('\n\n');

      return `
      <div class="eca-rule-card ${r.enabled ? '' : 'disabled'}">
        <div class="eca-rule-top">
          <div>
            <strong>${esc(r.display_name)}</strong>
            <div class="hint">
              Fired <strong>${r.fire_count}</strong> time(s)
              ${r.last_fired_at ? ` · Last fired <span data-rel-ts="${esc(r.last_fired_at)}">${fmtRelative(r.last_fired_at)}</span>` : ''}
            </div>
          </div>
          <label class="switch">
            <input type="checkbox" data-rule="${esc(r.rule_name)}" ${r.enabled ? 'checked' : ''} />
            <span>${r.enabled ? 'ACTIVE' : 'PAUSED'}</span>
          </label>
        </div>

        <div class="eca-triple">
          <div class="eca-box"><strong>EVENT</strong>${esc(r.event_desc)}</div>
          <div class="eca-box"><strong>CONDITION</strong>${esc(r.condition_desc)}</div>
          <div class="eca-box"><strong>ACTION</strong>${esc(r.action_desc)}</div>
        </div>

        <details class="ddl-details">
          <summary>Inspect real SQLite CREATE TRIGGER SQL (${esc(r.trigger_sql_name)})</summary>
          <pre class="code-block" style="margin-top:6px">${esc(ddl)}</pre>
        </details>
      </div>`;
    })
    .join('');

  list.querySelectorAll('input[data-rule]').forEach((chk) => {
    chk.addEventListener('change', async () => {
      try {
        await api('PATCH', `/api/rules/${chk.dataset.rule}`, { enabled: chk.checked });
      } catch (e) {
        showToast('Error', e.message, 'critical');
      }
    });
  });
}

function renderDiskVisualizer() {
  const el = document.getElementById('diskVisualizer');
  const { files, pragmas, pages, headerHex, walTailHex } = appState.storage;

  const walBlocks = [];
  for (let i = 1; i <= Math.min(pragmas.walFrames, 16); i++) {
    walBlocks.push(`
      <div class="page-block wal-frame">
        <div class="page-no">WAL Frame #${i}</div>
        <div class="page-lbl">24B hdr + ${pragmas.pageSize}B page</div>
      </div>`);
  }

  el.innerHTML = `
    <div class="disk-card">
      <h3>
        <span>Physical Files on Disk (Windows NTFS)</span>
        <button class="btn btn-secondary btn-sm" id="btnCheckpointInner">Flush WAL → .db (CHECKPOINT)</button>
      </h3>
      <div class="file-row">
        <div>
          <strong>Main Database (.db)</strong>
          <div class="file-path">${esc(files.dbPath)}</div>
        </div>
        <span class="file-size">${fmtBytes(files.dbBytes)} (${files.dbBytes.toLocaleString()} B)</span>
      </div>
      <div class="file-row">
        <div>
          <strong>Write-Ahead Log (-wal)</strong>
          <div class="file-path">${esc(files.walPath)}</div>
        </div>
        <span class="file-size">${fmtBytes(files.walBytes)} (${pragmas.walFrames} frames)</span>
      </div>
      <div class="file-row">
        <div>
          <strong>Shared Memory Index (-shm)</strong>
          <div class="file-path">${esc(files.shmPath)}</div>
        </div>
        <span class="file-size">${fmtBytes(files.shmBytes)}</span>
      </div>
    </div>

    <div class="disk-card">
      <h3>
        <span>Physical 4KB SQLite B-Tree Page Map (${pragmas.pageCount} pages × ${pragmas.pageSize} B)</span>
        <span class="hint">Journal: ${esc(pragmas.journalMode.toUpperCase())}</span>
      </h3>
      <div class="page-grid">
        ${pages
          .map(
            (p) => `
          <div class="page-block ${p.role}">
            <div class="page-no">Page #${p.pageNo}</div>
            <div class="page-lbl">${esc(p.label)}</div>
          </div>`
          )
          .join('')}
      </div>
    </div>

    <div class="disk-card">
      <h3><span>Write-Ahead Log (WAL) Pending Frames (${pragmas.walFrames})</span></h3>
      ${
        pragmas.walFrames === 0
          ? `<div class="hint">WAL is clean (0 frames) — all committed pages are flushed directly into <code>active_tracker.db</code>.</div>`
          : `<div class="page-grid">${walBlocks.join('')}</div>`
      }
    </div>

    <div class="disk-card">
      <h3><span>Live Raw Physical Bytes on Disk</span></h3>
      <div class="hint" style="margin-bottom:6px">First 64 bytes of <code>active_tracker.db</code> (SQLite Page #1 Header):</div>
      <div class="hex-dump">
        <div class="hex-bytes">${esc(headerHex ? headerHex.hex : 'Unavailable')}</div>
        <div class="hex-ascii">ASCII: ${esc(headerHex ? headerHex.ascii : '')}</div>
      </div>
      ${
        walTailHex && walTailHex.length > 0
          ? `<div class="hint" style="margin:10px 0 6px">Last 64 bytes of <code>active_tracker.db-wal</code> (Offset ${walTailHex.offset}):</div>
             <div class="hex-dump">
               <div class="hex-bytes">${esc(walTailHex.hex)}</div>
               <div class="hex-ascii">ASCII: ${esc(walTailHex.ascii)}</div>
             </div>`
          : ''
      }
    </div>
  `;

  document.getElementById('btnCheckpointInner')?.addEventListener('click', runCheckpoint);
}

function renderRawTable() {
  const container = document.getElementById('rawTableContainer');
  const map = {
    projects: appState.projects,
    tasks: appState.tasks,
    audit_log: appState.auditLog,
    notifications: appState.notifications,
    eca_rules_config: appState.ecaRules,
  };
  const rows = map[activeRawTable] || [];

  if (rows.length === 0) {
    container.innerHTML = `<div class="pipeline-empty">Table <code>${esc(activeRawTable)}</code> currently has 0 rows.</div>`;
    return;
  }

  const cols = Object.keys(rows[0]);
  container.innerHTML = `
    <table class="raw-table">
      <thead>
        <tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (r) =>
              `<tr>${cols.map((c) => `<td>${r[c] === null ? '<span style="color:#64748b">NULL</span>' : esc(r[c])}</td>`).join('')}</tr>`
          )
          .join('')}
      </tbody>
    </table>`;
}

function renderAll() {
  if (!appState) return;
  renderTopbar();
  renderProjects();
  renderWorkspaceViews();
  renderFeed();
  renderPipeline();
  renderEcaRules();
  renderDiskVisualizer();
  renderRawTable();
  setTimeout(() => {
    recentlySyncedTaskId = null;
  }, 900);
}

// ======================= COMMAND PALETTE (Ctrl+K) =======================

function buildCommandCatalog(query) {
  const q = query.trim().toLowerCase();
  const commands = [
    {
      title: '▶ Run Live Guided Demo (3-Step Showcase)',
      sub: 'Watch Critical Escalation → Task Done → WAL Flush in Slow-Mo',
      action: () => runLiveGuidedDemo(),
    },
    {
      title: '💾 Flush WAL → Disk (PRAGMA wal_checkpoint)',
      sub: 'Merge pending WAL frames into active_tracker.db',
      action: () => runCheckpoint(),
    },
    {
      title: '➕ Create New Task',
      sub: 'Focus the quick task input',
      action: () => document.getElementById('taskTitleInput').focus(),
    },
    {
      title: '📋 Switch to Kanban Board',
      sub: 'Drag-and-drop columns (Shortcut: 1)',
      action: () => switchWorkspaceView('kanban'),
    },
    {
      title: '📝 Switch to List View',
      sub: 'Full-width task rows (Shortcut: 2)',
      action: () => switchWorkspaceView('list'),
    },
    {
      title: '📊 Switch to Live Analytics Charts',
      sub: 'Donut, ECA trigger counts & WAL sparkline (Shortcut: 3)',
      action: () => switchWorkspaceView('analytics'),
    },
    {
      title: '⚡ Inspect Active ECA Trigger Rules',
      sub: 'Toggle SQLite triggers ON/OFF live',
      action: () => switchInspectorTab('eca'),
    },
    {
      title: '💿 Inspect Physical Disk & 4KB B-Tree Pages',
      sub: 'View file sizes, page map & raw SQLite hex bytes',
      action: () => switchInspectorTab('disk'),
    },
    {
      title: '↻ Replay Last Physical Packet Animation',
      sub: 'Watch the signal travel Steps 1 → 5 (Shortcut: R)',
      action: () => {
        const trace = recentTraces.find((x) => x.id === selectedTraceId) || recentTraces[0];
        if (trace) playPacketAnimation(trace);
      },
    },
    {
      title: soundEnabled ? '🔇 Mute Real-Time Sound Cues' : '🔊 Enable Real-Time Sound Cues',
      sub: 'Synthesized Web Audio tones on packet hops & triggers',
      action: () => toggleSound(),
    },
    {
      title: '🎨 Theme: Cyber Slate',
      sub: 'Switch CSS palette to Cyber Slate',
      action: () => applyTheme('cyber'),
    },
    {
      title: '🌆 Theme: Neon Synthwave',
      sub: 'Switch CSS palette to Neon Synthwave',
      action: () => applyTheme('synth'),
    },
    {
      title: '🟢 Theme: Emerald Matrix',
      sub: 'Switch CSS palette to Emerald Matrix',
      action: () => applyTheme('matrix'),
    },
    {
      title: '☀️ Theme: Solar Daylight',
      sub: 'Switch CSS palette to high-contrast light mode',
      action: () => applyTheme('daylight'),
    },
  ];

  // Include live tasks so user can jump straight to any task!
  if (appState?.tasks) {
    for (const t of appState.tasks) {
      commands.push({
        title: `Task #${t.id}: ${t.title}`,
        sub: `Open drawer · ${t.status} · ${t.priority} · ${t.assignee}`,
        action: () => openTaskDrawer(t.id),
      });
    }
  }

  return q
    ? commands.filter((c) => `${c.title} ${c.sub}`.toLowerCase().includes(q))
    : commands;
}

function renderCommandPalette() {
  const input = document.getElementById('cmdInput');
  const list = document.getElementById('cmdList');
  cmdResults = buildCommandCatalog(input.value);
  if (cmdSelectedIndex >= cmdResults.length) cmdSelectedIndex = 0;

  if (cmdResults.length === 0) {
    list.innerHTML = `<div class="kempty">No matching actions or tasks</div>`;
    return;
  }

  list.innerHTML = cmdResults
    .map(
      (c, i) => `
    <button type="button" class="cmd-item ${i === cmdSelectedIndex ? 'selected' : ''}" data-cmd-idx="${i}">
      <div>
        <div>${esc(c.title)}</div>
        <div class="cmd-item-sub">${esc(c.sub)}</div>
      </div>
    </button>`
    )
    .join('');

  list.querySelectorAll('.cmd-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.cmdIdx);
      executeCommand(idx);
    });
  });
}

function executeCommand(idx) {
  const item = cmdResults[idx];
  closeCommandPalette();
  if (item) item.action();
}

function openCommandPalette() {
  cmdOpen = true;
  cmdSelectedIndex = 0;
  document.getElementById('cmdBackdrop').classList.remove('hidden');
  document.getElementById('cmdModal').classList.remove('hidden');
  const input = document.getElementById('cmdInput');
  input.value = '';
  renderCommandPalette();
  input.focus();
}

function closeCommandPalette() {
  cmdOpen = false;
  document.getElementById('cmdBackdrop').classList.add('hidden');
  document.getElementById('cmdModal').classList.add('hidden');
}

// ======================= TASK DETAIL DRAWER =======================

function openTaskDrawer(taskId) {
  const task = appState?.tasks.find((t) => t.id === taskId);
  if (!task) return;
  editingTaskId = taskId;
  sendPresence(`Editing Task #${taskId}`, taskId);

  document.getElementById('drawerTaskIdBadge').textContent = `TASK #${task.id}`;
  document.getElementById('drawerTitle').value = task.title;
  document.getElementById('drawerProject').innerHTML = appState.projects
    .map((p) => `<option value="${p.id}" ${p.id === task.project_id ? 'selected' : ''}>${esc(p.name)}</option>`)
    .join('');
  document.getElementById('drawerAssignee').value = task.assignee;
  document.getElementById('drawerStatus').value = task.status;
  document.getElementById('drawerPriority').value = task.priority;
  document.getElementById('drawerDueDate').value = task.due_date || '';
  document.getElementById('drawerNotes').value = task.notes || '';

  document.getElementById('drawerMetaBox').innerHTML = `
    <div><strong>SQLite Primary Key:</strong> tasks.id = ${task.id}</div>
    <div><strong>Created At:</strong> ${esc(task.created_at)}</div>
    <div><strong>Last Updated:</strong> ${esc(task.updated_at)}</div>
    <div><strong>Trigger Completed Stamp:</strong> ${task.completed_at ? esc(task.completed_at) : 'NULL (not done)'}</div>
  `;

  document.getElementById('drawerBackdrop').classList.remove('hidden');
  document.getElementById('taskDrawer').classList.remove('hidden');
}

function closeTaskDrawer() {
  editingTaskId = null;
  sendPresence('Viewing workspace');
  document.getElementById('drawerBackdrop').classList.add('hidden');
  document.getElementById('taskDrawer').classList.add('hidden');
}

// ======================= ACTIONS & SSE =======================

function switchWorkspaceView(viewName) {
  activeWorkspaceView = viewName;
  document.querySelectorAll('.vtab').forEach((b) => b.classList.toggle('active', b.dataset.view === viewName));
  document.querySelectorAll('.view-pane').forEach((p) => p.classList.toggle('active', p.id === `view-${viewName}`));
}

function switchInspectorTab(tabName) {
  activeInspectorTab = tabName;
  document.querySelectorAll('.itab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.itab-pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${tabName}`));
}

function toggleSound() {
  soundEnabled = !soundEnabled;
  const btn = document.getElementById('btnToggleSound');
  btn.textContent = soundEnabled ? '🔊 Sound' : '🔇 Sound';
  if (soundEnabled) playChime('success');
}

async function runCheckpoint() {
  try {
    const res = await api('POST', '/api/db/checkpoint');
    showToast(
      'WAL Flushed to Disk',
      `Flushed ${res.checkpoint.walFramesFlushed} WAL frame(s) into active_tracker.db`,
      'success'
    );
  } catch (e) {
    showToast('Checkpoint Failed', e.message, 'critical');
  }
}

function connectSSE() {
  const pillText = document.getElementById('sseStatusText');
  const es = new EventSource('/api/events');

  es.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    lastSyncedAt = Date.now();

    if (typeof msg.connectedClients === 'number') {
      connectedClients = msg.connectedClients;
      updateSsePill();
    }

    if (Array.isArray(msg.diskHistory)) {
      diskHistory = msg.diskHistory;
    }

    if (Array.isArray(msg.presence)) {
      activePresence = msg.presence;
      renderPresencePill();
      // Never wipe DOM during active inline rename or drag-and-drop!
      if (appState && inlineEditingTaskId === null && draggedTaskId === null) {
        renderWorkspaceViews();
      }
    }

    if (msg.type === 'connected') {
      appState = msg.state;
      recentTraces = msg.recentTraces || [];
      lastNotifSeenId = appState.notifications[0]?.id || 0;
      renderAll();
      sendPresence('Viewing workspace');
      measurePing();
      if (recentTraces[0]) {
        document.getElementById('btnReplayPacket').disabled = false;
      }
    } else if (msg.type === 'state_update') {
      appState = msg.state;
      recentTraces = msg.recentTraces || recentTraces;
      if (msg.trace) {
        selectedTraceId = msg.trace.id;
      }

      const newNotifs = appState.notifications.filter((n) => n.id > lastNotifSeenId).reverse();
      for (const n of newNotifs) {
        showToast(`⚡ ${n.title}`, n.message, n.severity);
        if (n.severity === 'critical') playChime('critical');
        else if (n.severity === 'success') playChime('success');
      }
      if (appState.notifications[0]) {
        lastNotifSeenId = Math.max(lastNotifSeenId, appState.notifications[0].id);
      }
      renderAll();
      if (msg.trace) {
        playPacketAnimation(msg.trace);
      }
    }
  };

  es.onerror = () => {
    pillText.textContent = 'Reconnecting SSE...';
  };
}

// ======================= REAL-TIME RELATIVE CLOCK TICKER =======================

setInterval(() => {
  const clock = document.getElementById('liveSyncClock');
  if (clock) clock.textContent = `Live synced ${fmtRelative(lastSyncedAt)}`;
  document.querySelectorAll('[data-rel-ts]').forEach((el) => {
    el.textContent = fmtRelative(el.dataset.relTs);
  });
}, 1000);

setInterval(measurePing, 12000);
window.addEventListener('beforeunload', () => sendPresence('', null, true));

// ======================= WIRE EVENTS & KEYBOARD SHORTCUTS =======================

// Kanban Dropzones
document.querySelectorAll('.kanban-dropzone').forEach((zone) => {
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });
  zone.addEventListener('dragleave', () => {
    zone.classList.remove('drag-over');
  });
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    const id = draggedTaskId || Number(e.dataTransfer.getData('text/plain'));
    const targetStatus = zone.dataset.status;
    if (id && targetStatus) moveTaskStatus(id, targetStatus);
  });
});

// Topbar & Packet Visualizer Controls
document.getElementById('btnOpenCmd').addEventListener('click', openCommandPalette);
document.getElementById('btnToggleSound').addEventListener('click', toggleSound);
document.getElementById('btnLiveDemo').addEventListener('click', runLiveGuidedDemo);

document.getElementById('presencePill').addEventListener('click', () => {
  const next = prompt('Set your live presence display name (synced across browser tabs):', currentUserName);
  if (next && next.trim()) {
    currentUserName = next.trim().slice(0, 24);
    localStorage.setItem('activedb_user', currentUserName);
    document.getElementById('taskAssigneeInput').value = currentUserName;
    sendPresence('Viewing workspace');
    renderPresencePill();
  }
});

document.querySelectorAll('.speed-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    animSpeedMultiplier = Number(btn.dataset.speed);
    document.querySelectorAll('.speed-btn').forEach((b) => b.classList.toggle('active', b === btn));
  });
});

document.getElementById('btnReplayPacket').addEventListener('click', () => {
  const trace = recentTraces.find((x) => x.id === selectedTraceId) || recentTraces[0];
  if (trace) playPacketAnimation(trace);
});

document.getElementById('btnCollapseStage').addEventListener('click', (e) => {
  const stage = document.getElementById('packetStage');
  const collapsed = stage.classList.toggle('collapsed');
  e.target.textContent = collapsed ? 'Show Visualizer' : 'Hide';
});

document.querySelectorAll('.pnode').forEach((node) => {
  node.addEventListener('click', () => {
    const step = Number(node.dataset.node);
    if (step === 3) {
      switchInspectorTab('eca');
    } else if (step === 4) {
      switchInspectorTab('disk');
    } else {
      switchInspectorTab('pipeline');
      setTimeout(() => {
        const card = document.querySelector(`.step-card.step-${step}`);
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.add('step-highlight');
          setTimeout(() => card.classList.remove('step-highlight'), 1400);
        }
      }, 60);
    }
  });
});

// Workspace View Switcher
document.querySelectorAll('.vtab').forEach((btn) => {
  btn.addEventListener('click', () => switchWorkspaceView(btn.dataset.view));
});

// Search & Priority Filter
document.getElementById('taskSearchInput').addEventListener('input', (e) => {
  searchQuery = e.target.value;
  renderWorkspaceViews();
});

document.getElementById('priorityFilterSelect').addEventListener('change', (e) => {
  priorityFilter = e.target.value;
  renderWorkspaceViews();
});

// Project Form
document.getElementById('btnToggleNewProject').addEventListener('click', () => {
  document.getElementById('newProjectForm').classList.toggle('hidden');
  document.getElementById('projNameInput').focus();
});

document.getElementById('btnCancelProject').addEventListener('click', () => {
  document.getElementById('newProjectForm').classList.add('hidden');
});

document.getElementById('newProjectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('projNameInput').value.trim();
  const description = document.getElementById('projDescInput').value.trim();
  if (!name) return;
  try {
    await api('POST', '/api/projects', { name, description });
    document.getElementById('projNameInput').value = '';
    document.getElementById('projDescInput').value = '';
    document.getElementById('newProjectForm').classList.add('hidden');
  } catch (err) {
    showToast('Error', err.message, 'critical');
  }
});

// Task Create Form
document.getElementById('newTaskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const project_id = Number(document.getElementById('taskProjectSelect').value);
  const title = document.getElementById('taskTitleInput').value.trim();
  const assignee = document.getElementById('taskAssigneeInput').value.trim() || currentUserName;
  const priority = document.getElementById('taskPrioritySelect').value;
  if (!title || !project_id) return;
  try {
    const res = await api('POST', '/api/tasks', { project_id, title, assignee, priority, status: 'todo' });
    recentlySyncedTaskId = res.task?.id || null;
    document.getElementById('taskTitleInput').value = '';
  } catch (err) {
    showToast('Error', err.message, 'critical');
  }
});

// Task Drawer
document.getElementById('btnCloseDrawer').addEventListener('click', closeTaskDrawer);
document.getElementById('btnDrawerCancel').addEventListener('click', closeTaskDrawer);
document.getElementById('drawerBackdrop').addEventListener('click', closeTaskDrawer);

document.getElementById('drawerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!editingTaskId) return;
  recentlySyncedTaskId = editingTaskId;
  try {
    await api('PATCH', `/api/tasks/${editingTaskId}`, {
      title: document.getElementById('drawerTitle').value.trim(),
      project_id: Number(document.getElementById('drawerProject').value),
      assignee: document.getElementById('drawerAssignee').value.trim() || 'Unassigned',
      status: document.getElementById('drawerStatus').value,
      priority: document.getElementById('drawerPriority').value,
      due_date: document.getElementById('drawerDueDate').value,
      notes: document.getElementById('drawerNotes').value,
    });
    closeTaskDrawer();
  } catch (err) {
    showToast('Save Failed', err.message, 'critical');
  }
});

document.getElementById('btnDrawerDelete').addEventListener('click', async () => {
  if (!editingTaskId) return;
  const id = editingTaskId;
  closeTaskDrawer();
  await deleteTaskWithUndo(id);
});

// Command Palette Events
document.getElementById('cmdBackdrop').addEventListener('click', closeCommandPalette);
document.getElementById('cmdInput').addEventListener('input', () => {
  cmdSelectedIndex = 0;
  renderCommandPalette();
});
document.getElementById('cmdInput').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    cmdSelectedIndex = (cmdSelectedIndex + 1) % Math.max(1, cmdResults.length);
    renderCommandPalette();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    cmdSelectedIndex = (cmdSelectedIndex - 1 + Math.max(1, cmdResults.length)) % Math.max(1, cmdResults.length);
    renderCommandPalette();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    executeCommand(cmdSelectedIndex);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeCommandPalette();
  }
});

// Global Keyboard Shortcuts
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (cmdOpen) closeCommandPalette();
    else openCommandPalette();
    return;
  }

  if (e.key === 'Escape') {
    if (cmdOpen) return closeCommandPalette();
    if (editingTaskId) return closeTaskDrawer();
  }

  // Ignore single-key shortcuts while typing in inputs/textareas
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || cmdOpen) return;

  if (e.key === '/') {
    e.preventDefault();
    document.getElementById('taskSearchInput').focus();
  } else if (e.key.toLowerCase() === 'n') {
    e.preventDefault();
    document.getElementById('taskTitleInput').focus();
  } else if (e.key === '1') {
    switchWorkspaceView('kanban');
  } else if (e.key === '2') {
    switchWorkspaceView('list');
  } else if (e.key === '3') {
    switchWorkspaceView('analytics');
  } else if (e.key.toLowerCase() === 'r') {
    const trace = recentTraces.find((x) => x.id === selectedTraceId) || recentTraces[0];
    if (trace) playPacketAnimation(trace);
  }
});

// Topbar Actions
document.getElementById('btnCheckpointTop').addEventListener('click', runCheckpoint);

document.getElementById('btnResetDemo').addEventListener('click', async () => {
  await api('POST', '/api/db/reset');
  selectedTraceId = null;
  resetPacketStageVisuals();
  showToast('Demo Reset', 'Active database restored to clean demo state.', 'success');
});

document.getElementById('btnMarkRead').addEventListener('click', async () => {
  await api('POST', '/api/notifications/read');
});

// Feed & Inspector Tabs
document.querySelectorAll('.subtab').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeFeedTab = btn.dataset.feed;
    document.querySelectorAll('.subtab').forEach((b) => b.classList.toggle('active', b === btn));
    renderFeed();
  });
});

document.querySelectorAll('.itab').forEach((btn) => {
  btn.addEventListener('click', () => switchInspectorTab(btn.dataset.tab));
});

document.querySelectorAll('.tswitch').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeRawTable = btn.dataset.table;
    document.querySelectorAll('.tswitch').forEach((b) => b.classList.toggle('active', b === btn));
    renderRawTable();
  });
});

document.querySelectorAll('.theme-dot').forEach((btn) => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.themePick));
});

applyTheme(currentTheme);
document.getElementById('taskAssigneeInput').value = currentUserName;
connectSSE();

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const {
  db,
  getFullState,
  executeWithPhysicalTrace,
  checkpointWal,
  resetDemoData,
} = require('./db/database');

const PORT = Number(process.env.PORT || 3456);
const PUBLIC_DIR = path.join(__dirname, 'public');

const sseClients = new Set();
const activePresence = new Map(); // clientId -> { clientId, userName, activity, taskId, updatedAt }
const recentTraces = [];
const MAX_TRACES = 15;
const diskHistory = [];
const MAX_DISK_POINTS = 28;

function broadcastPresence() {
  const now = Date.now();
  for (const [cid, p] of activePresence.entries()) {
    if (now - p.updatedAt > 25000) activePresence.delete(cid);
  }
  const list = Array.from(activePresence.values());
  const payload = JSON.stringify({
    type: 'presence',
    presence: list,
    connectedClients: sseClients.size,
  });
  for (const client of sseClients) {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

function recordDiskSample(storage, label) {
  diskHistory.push({
    time: new Date().toLocaleTimeString(),
    dbBytes: storage.files.dbBytes,
    walBytes: storage.files.walBytes,
    walFrames: storage.pragmas.walFrames,
    label: label || 'Snapshot',
  });
  if (diskHistory.length > MAX_DISK_POINTS) diskHistory.shift();
}

recordDiskSample(getFullState().storage, 'Server Boot');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function broadcastState(trace) {
  if (trace) {
    trace.step5_realtimeBroadcast.clientsNotified = sseClients.size;
    recentTraces.unshift(trace);
    if (recentTraces.length > MAX_TRACES) recentTraces.pop();
  }

  const state = getFullState();
  recordDiskSample(state.storage, trace ? trace.actionLabel : 'Reset');
  const payload = JSON.stringify({
    type: 'state_update',
    state,
    trace: trace || null,
    recentTraces,
    diskHistory,
    connectedClients: sseClients.size,
  });

  for (const client of sseClients) {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
  return state;
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const fullPath = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  const method = req.method;

  try {
    // SSE Real-Time Event Stream
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      sseClients.add(res);

      // Send immediate snapshot on connect
      const initial = JSON.stringify({
        type: 'connected',
        state: getFullState(),
        recentTraces,
        diskHistory,
        presence: Array.from(activePresence.values()),
        connectedClients: sseClients.size,
      });
      res.write(`data: ${initial}\n\n`);

      // Broadcast updated client count to peers
      for (const peer of sseClients) {
        if (peer !== res) {
          peer.write(`data: ${JSON.stringify({ type: 'clients', connectedClients: sseClients.size })}\n\n`);
        }
      }

      const keepAlive = setInterval(() => {
        try {
          res.write(': heartbeat\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 20000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
        for (const peer of sseClients) {
          try {
            peer.write(`data: ${JSON.stringify({ type: 'clients', connectedClients: sseClients.size })}\n\n`);
          } catch {
            sseClients.delete(peer);
          }
        }
      });
      return;
    }

    // GET /api/ping (real-time loopback RTT measurement)
    if (method === 'GET' && pathname === '/api/ping') {
      return sendJson(res, 200, { ok: true, serverTime: Date.now() });
    }

    // POST /api/presence (ephemeral live user activity over SSE)
    if (method === 'POST' && pathname === '/api/presence') {
      const body = await readJsonBody(req);
      const clientId = String(body.clientId || '').slice(0, 40);
      if (clientId) {
        if (body.clear) {
          activePresence.delete(clientId);
        } else {
          activePresence.set(clientId, {
            clientId,
            userName: String(body.userName || 'Guest').slice(0, 24),
            activity: String(body.activity || 'Viewing workspace').slice(0, 64),
            taskId: body.taskId ? Number(body.taskId) : null,
            updatedAt: Date.now(),
          });
        }
        broadcastPresence();
      }
      return sendJson(res, 200, { ok: true });
    }

    // GET full state
    if (method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, {
        state: getFullState(),
        recentTraces,
        diskHistory,
        connectedClients: sseClients.size,
      });
    }

    // POST /api/projects
    if (method === 'POST' && pathname === '/api/projects') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const description = String(body.description || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Project name is required' });

      const sql = 'INSERT INTO projects (name, description) VALUES (?, ?)';
      const { result, trace } = executeWithPhysicalTrace(
        {
          actionLabel: `Create Project "${name}"`,
          httpMethod: 'POST',
          endpoint: '/api/projects',
          requestPayload: { name, description },
          sqlPreview: sql,
          paramsPreview: [name, description],
        },
        (conn) => {
          const info = conn.prepare(sql).run(name, description);
          return conn.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid);
        }
      );

      const state = broadcastState(trace);
      return sendJson(res, 201, { project: result, trace, state });
    }

    // POST /api/tasks
    if (method === 'POST' && pathname === '/api/tasks') {
      const body = await readJsonBody(req);
      const projectId = Number(body.project_id);
      const title = String(body.title || '').trim();
      const assignee = String(body.assignee || 'Unassigned').trim() || 'Unassigned';
      const priority = ['low', 'medium', 'high', 'critical'].includes(body.priority) ? body.priority : 'medium';
      const status = ['todo', 'in_progress', 'done'].includes(body.status) ? body.status : 'todo';
      const dueDate = String(body.due_date || '').trim();
      const notes = String(body.notes || '').trim();

      if (!projectId || !title) {
        return sendJson(res, 400, { error: 'project_id and title are required' });
      }

      const sql = 'INSERT INTO tasks (project_id, title, assignee, status, priority, due_date, notes) VALUES (?, ?, ?, ?, ?, ?, ?)';
      const { result, trace } = executeWithPhysicalTrace(
        {
          actionLabel: `Insert Task "${title}" (${priority})`,
          httpMethod: 'POST',
          endpoint: '/api/tasks',
          requestPayload: { project_id: projectId, title, assignee, status, priority, due_date: dueDate, notes },
          sqlPreview: sql,
          paramsPreview: [projectId, title, assignee, status, priority, dueDate, notes],
        },
        (conn) => {
          const info = conn.prepare(sql).run(projectId, title, assignee, status, priority, dueDate, notes);
          return conn.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid);
        }
      );

      const state = broadcastState(trace);
      return sendJson(res, 201, { task: result, trace, state });
    }

    // PATCH /api/tasks/:id
    const taskPatchMatch = pathname.match(/^\/api\/tasks\/(\d+)$/);
    if (method === 'PATCH' && taskPatchMatch) {
      const taskId = Number(taskPatchMatch[1]);
      const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
      if (!existing) return sendJson(res, 404, { error: 'Task not found' });

      const body = await readJsonBody(req);
      const fields = [];
      const params = [];
      const changesDesc = [];

      if (body.status && ['todo', 'in_progress', 'done'].includes(body.status)) {
        fields.push('status = ?');
        params.push(body.status);
        changesDesc.push(`status -> ${body.status}`);
      }
      if (body.priority && ['low', 'medium', 'high', 'critical'].includes(body.priority)) {
        fields.push('priority = ?');
        params.push(body.priority);
        changesDesc.push(`priority -> ${body.priority}`);
      }
      if (typeof body.title === 'string' && body.title.trim()) {
        fields.push('title = ?');
        params.push(body.title.trim());
        changesDesc.push('title updated');
      }
      if (typeof body.assignee === 'string' && body.assignee.trim()) {
        fields.push('assignee = ?');
        params.push(body.assignee.trim());
        changesDesc.push(`assignee -> ${body.assignee.trim()}`);
      }
      if (typeof body.due_date === 'string') {
        fields.push('due_date = ?');
        params.push(body.due_date.trim());
        changesDesc.push('due date');
      }
      if (typeof body.notes === 'string') {
        fields.push('notes = ?');
        params.push(body.notes.trim());
        changesDesc.push('notes');
      }
      if (body.project_id && Number(body.project_id) > 0) {
        fields.push('project_id = ?');
        params.push(Number(body.project_id));
        changesDesc.push(`project -> #${Number(body.project_id)}`);
      }

      if (fields.length === 0) {
        return sendJson(res, 400, { error: 'No valid fields to update' });
      }

      const sql = `UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`;
      params.push(taskId);

      const { result, trace } = executeWithPhysicalTrace(
        {
          actionLabel: `Update Task #${taskId} (${changesDesc.join(', ')})`,
          httpMethod: 'PATCH',
          endpoint: `/api/tasks/${taskId}`,
          requestPayload: body,
          sqlPreview: sql,
          paramsPreview: params,
        },
        (conn) => {
          conn.prepare(sql).run(...params);
          return conn.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
        }
      );

      const state = broadcastState(trace);
      return sendJson(res, 200, { task: result, trace, state });
    }

    // DELETE /api/tasks/:id
    const taskDelMatch = pathname.match(/^\/api\/tasks\/(\d+)$/);
    if (method === 'DELETE' && taskDelMatch) {
      const taskId = Number(taskDelMatch[1]);
      const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
      if (!existing) return sendJson(res, 404, { error: 'Task not found' });

      const sql = 'DELETE FROM tasks WHERE id = ?';
      const { trace } = executeWithPhysicalTrace(
        {
          actionLabel: `Delete Task #${taskId} "${existing.title}"`,
          httpMethod: 'DELETE',
          endpoint: `/api/tasks/${taskId}`,
          requestPayload: { id: taskId },
          sqlPreview: sql,
          paramsPreview: [taskId],
        },
        (conn) => {
          conn.prepare(sql).run(taskId);
          return { deletedId: taskId };
        }
      );

      const state = broadcastState(trace);
      return sendJson(res, 200, { deletedId: taskId, trace, state });
    }

    // PATCH /api/rules/:ruleName (Toggle Active DB ECA trigger ON/OFF)
    const ruleMatch = pathname.match(/^\/api\/rules\/([a-z0-9_]+)$/);
    if (method === 'PATCH' && ruleMatch) {
      const ruleName = ruleMatch[1];
      const existing = db.prepare('SELECT * FROM eca_rules_config WHERE rule_name = ?').get(ruleName);
      if (!existing) return sendJson(res, 404, { error: 'ECA rule not found' });

      const body = await readJsonBody(req);
      const enabled = body.enabled ? 1 : 0;
      const sql = 'UPDATE eca_rules_config SET enabled = ? WHERE rule_name = ?';

      const { result, trace } = executeWithPhysicalTrace(
        {
          actionLabel: `${enabled ? 'Enable' : 'Disable'} ECA Rule "${existing.display_name}"`,
          httpMethod: 'PATCH',
          endpoint: `/api/rules/${ruleName}`,
          requestPayload: { enabled: Boolean(enabled) },
          sqlPreview: sql,
          paramsPreview: [enabled, ruleName],
        },
        (conn) => {
          conn.prepare(sql).run(enabled, ruleName);
          return conn.prepare('SELECT * FROM eca_rules_config WHERE rule_name = ?').get(ruleName);
        }
      );

      const state = broadcastState(trace);
      return sendJson(res, 200, { rule: result, trace, state });
    }

    // POST /api/notifications/read
    if (method === 'POST' && pathname === '/api/notifications/read') {
      const sql = 'UPDATE notifications SET is_read = 1 WHERE is_read = 0';
      const { trace } = executeWithPhysicalTrace(
        {
          actionLabel: 'Mark All Notifications Read',
          httpMethod: 'POST',
          endpoint: '/api/notifications/read',
          requestPayload: {},
          sqlPreview: sql,
          paramsPreview: [],
        },
        (conn) => conn.prepare(sql).run()
      );
      const state = broadcastState(trace);
      return sendJson(res, 200, { ok: true, trace, state });
    }

    // POST /api/db/checkpoint — physically flush WAL frames into main .db file!
    if (method === 'POST' && pathname === '/api/db/checkpoint') {
      const startNs = process.hrtime.bigint();
      const ckpt = checkpointWal();
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      const postStorage = getFullState().storage;

      const trace = {
        id: `tx_${Date.now()}_ckpt`,
        timestamp: new Date().toISOString(),
        actionLabel: 'Physical WAL Checkpoint (Flush WAL -> .db Disk)',
        durationMs: Number(elapsedMs.toFixed(2)),
        step1_client: {
          method: 'POST',
          endpoint: '/api/db/checkpoint',
          payload: { mode: 'TRUNCATE' },
        },
        step2_serverSql: {
          transaction: 'PRAGMA wal_checkpoint(TRUNCATE)',
          sql: 'PRAGMA wal_checkpoint(TRUNCATE);',
          params: [],
        },
        step3_activeTriggers: {
          firedCount: 0,
          firedRules: [],
          newAudits: [],
          newNotifications: [],
          disabledRulesCount: 0,
        },
        step4_physicalDisk: {
          dbBytesBefore: ckpt.dbBytesBefore,
          dbBytesAfter: ckpt.dbBytesAfter,
          dbDeltaBytes: ckpt.dbBytesAfter - ckpt.dbBytesBefore,
          walBytesBefore: ckpt.walBytesBefore,
          walBytesAfter: ckpt.walBytesAfter,
          walDeltaBytes: ckpt.walBytesAfter - ckpt.walBytesBefore,
          walFramesBefore: ckpt.walFramesFlushed,
          walFramesAfter: 0,
          pageCountBefore: postStorage.pragmas.pageCount,
          pageCountAfter: postStorage.pragmas.pageCount,
          pageSize: postStorage.pragmas.pageSize,
          journalMode: postStorage.pragmas.journalMode,
        },
        step5_realtimeBroadcast: {
          protocol: 'Server-Sent Events (SSE)',
          channel: '/api/events',
          clientsNotified: sseClients.size,
        },
      };

      const state = broadcastState(trace);
      return sendJson(res, 200, { checkpoint: ckpt, trace, state });
    }

    // POST /api/db/reset
    if (method === 'POST' && pathname === '/api/db/reset') {
      resetDemoData();
      recentTraces.length = 0;
      const state = broadcastState(null);
      return sendJson(res, 200, { ok: true, state });
    }

    // Static frontend files
    if (method === 'GET') {
      return serveStatic(pathname, res);
    }

    sendJson(res, 404, { error: 'Route not found' });
  } catch (err) {
    console.error('[API Error]', err);
    sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Active Task Tracker running at http://127.0.0.1:${PORT}`);
});

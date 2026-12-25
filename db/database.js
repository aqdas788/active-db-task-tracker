const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'active_tracker.db');
const WAL_PATH = `${DB_PATH}-wal`;
const SHM_PATH = `${DB_PATH}-shm`;
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);

const DEFAULT_ECA_RULES = [
  {
    rule_name: 'task_insert_sync',
    display_name: 'Task Insert -> Project Sync & Audit',
    event_desc: 'AFTER INSERT ON tasks',
    condition_desc: 'Rule is enabled (always on new task)',
    action_desc: 'Recalculates parent project total_tasks/progress_pct and appends an audit_log row',
    trigger_sql_name: 'trg_task_insert_sync',
  },
  {
    rule_name: 'task_status_sync',
    display_name: 'Status Change -> Progress, Timestamp & Alert',
    event_desc: 'AFTER UPDATE OF status ON tasks',
    condition_desc: 'NEW.status != OLD.status',
    action_desc: 'Sets/clears completed_at, recalculates project progress, writes audit_log + live notification',
    trigger_sql_name: 'trg_task_status_change',
  },
  {
    rule_name: 'critical_escalation',
    display_name: 'Critical Priority Auto-Escalation',
    event_desc: 'AFTER INSERT / UPDATE OF priority ON tasks',
    condition_desc: "NEW.priority = 'critical' (and wasn't already critical)",
    action_desc: 'Fires an immediate CRITICAL notification and writes an ESCALATE audit record',
    trigger_sql_name: 'trg_task_critical_insert / trg_task_priority_escalate',
  },
  {
    rule_name: 'project_auto_complete',
    display_name: 'Chained Rule: Auto-Complete Project',
    event_desc: 'AFTER UPDATE OF completed_tasks, total_tasks ON projects',
    condition_desc: "total_tasks > 0 AND completed_tasks = total_tasks AND status != 'completed'",
    action_desc: "Cascades from task trigger -> promotes project status to 'completed' + celebration alert",
    trigger_sql_name: 'trg_project_auto_complete',
  },
  {
    rule_name: 'project_auto_reopen',
    display_name: 'Chained Rule: Auto-Reopen Project',
    event_desc: 'AFTER UPDATE OF completed_tasks, total_tasks ON projects',
    condition_desc: "completed_tasks < total_tasks AND status = 'completed'",
    action_desc: "Reverts project status back to 'active' and emits a warning notification",
    trigger_sql_name: 'trg_project_auto_reopen',
  },
  {
    rule_name: 'task_delete_sync',
    display_name: 'Task Delete -> Project Sync & Audit',
    event_desc: 'AFTER DELETE ON tasks',
    condition_desc: 'Rule is enabled (always on deleted task)',
    action_desc: 'Recalculates parent project totals/progress_pct and records deletion in audit_log',
    trigger_sql_name: 'trg_task_delete_sync',
  },
];

function initSchema() {
  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);

  // Safe migration for existing databases created before notes/due_date
  const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  if (!cols.has('due_date')) db.exec("ALTER TABLE tasks ADD COLUMN due_date TEXT DEFAULT ''");
  if (!cols.has('notes')) db.exec("ALTER TABLE tasks ADD COLUMN notes TEXT DEFAULT ''");

  const upsertRule = db.prepare(`
    INSERT INTO eca_rules_config (
      rule_name, display_name, event_desc, condition_desc, action_desc, trigger_sql_name, enabled
    ) VALUES (?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(rule_name) DO UPDATE SET
      display_name = excluded.display_name,
      event_desc = excluded.event_desc,
      condition_desc = excluded.condition_desc,
      action_desc = excluded.action_desc,
      trigger_sql_name = excluded.trigger_sql_name
  `);

  for (const r of DEFAULT_ECA_RULES) {
    upsertRule.run(
      r.rule_name,
      r.display_name,
      r.event_desc,
      r.condition_desc,
      r.action_desc,
      r.trigger_sql_name
    );
  }
}

function seedDemoDataIfEmpty() {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM projects').get().cnt;
  if (count > 0) return;

  const insertProject = db.prepare('INSERT INTO projects (name, description) VALUES (?, ?)');
  const p1 = insertProject.run(
    'Database Engine Launch',
    'Core active database pipeline, triggers, and live telemetry'
  ).lastInsertRowid;
  const p2 = insertProject.run(
    'Mobile App Release v2',
    'Realtime sync client and push notification rollout'
  ).lastInsertRowid;

  const insertTask = db.prepare(
    'INSERT INTO tasks (project_id, title, assignee, status, priority) VALUES (?, ?, ?, ?, ?)'
  );
  insertTask.run(p1, 'Configure WAL journal & 4KB B-Tree pages', 'Amina', 'done', 'high');
  insertTask.run(p1, 'Verify chained project auto-complete trigger', 'Omar', 'in_progress', 'high');
  insertTask.run(p1, 'Inspect live WAL frame byte growth', 'Zara', 'todo', 'medium');

  insertTask.run(p2, 'Wire Server-Sent Events live stream', 'Bilal', 'done', 'medium');
  insertTask.run(p2, 'Resolve critical offline conflict handler', 'Amina', 'in_progress', 'critical');
}

function resetDemoData() {
  db.exec('DELETE FROM notifications; DELETE FROM audit_log; DELETE FROM tasks; DELETE FROM projects;');
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('projects','tasks','audit_log','notifications');");
  db.exec('UPDATE eca_rules_config SET enabled = 1, fire_count = 0, last_fired_at = NULL;');
  seedDemoDataIfEmpty();
}

function readHexSample(filePath, offset = 0, length = 64) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return { offset: 0, length: 0, hex: '', ascii: '' };
    const safeOffset = Math.max(0, Math.min(offset, Math.max(0, stat.size - length)));
    const readLen = Math.min(length, stat.size - safeOffset);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, safeOffset);
    fs.closeSync(fd);

    const hex = Array.from(buf)
      .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
      .join(' ');
    const ascii = Array.from(buf)
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
      .join('');
    return { offset: safeOffset, length: readLen, hex, ascii };
  } catch {
    return null;
  }
}

function getFileSize(filePath) {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  } catch {
    return 0;
  }
}

function getPhysicalStorageSnapshot() {
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  const pageCount = db.prepare('PRAGMA page_count').get().page_count;
  const freelistCount = db.prepare('PRAGMA freelist_count').get().freelist_count;
  const journalMode = db.prepare('PRAGMA journal_mode').get().journal_mode;
  const dataVersion = db.prepare('PRAGMA data_version').get().data_version;

  const dbBytes = getFileSize(DB_PATH);
  const walBytes = getFileSize(WAL_PATH);
  const shmBytes = getFileSize(SHM_PATH);

  // Inspect sqlite_master to map physical rootpage of every table and index!
  const schemaObjects = db
    .prepare(
      `SELECT type, name, tbl_name, rootpage, sql
       FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_autoindex%'
       ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 ELSE 4 END, rootpage`
    )
    .all();

  // Build physical page map (1..pageCount) showing which B-tree root occupies which 4KB page
  const rootMap = new Map();
  for (const obj of schemaObjects) {
    if (obj.rootpage && obj.rootpage > 0) {
      rootMap.set(obj.rootpage, { name: obj.name, type: obj.type, table: obj.tbl_name });
    }
  }

  const pages = [];
  for (let p = 1; p <= pageCount; p++) {
    if (p === 1) {
      pages.push({ pageNo: 1, role: 'header', label: 'Header + sqlite_master', bytes: pageSize });
    } else if (rootMap.has(p)) {
      const info = rootMap.get(p);
      pages.push({
        pageNo: p,
        role: info.type === 'table' ? 'table-root' : 'index-root',
        label: `${info.type === 'table' ? 'B-Tree' : 'Index'}: ${info.name}`,
        bytes: pageSize,
      });
    } else {
      pages.push({ pageNo: p, role: 'leaf-data', label: `Data / Overflow Page #${p}`, bytes: pageSize });
    }
  }

  // Approximate WAL frame count: 32-byte WAL header + (24-byte frame header + pageSize) per frame
  const walFrameSize = 24 + pageSize;
  const walFrames = walBytes > 32 ? Math.floor((walBytes - 32) / walFrameSize) : 0;

  const tableCounts = {
    projects: db.prepare('SELECT COUNT(*) AS c FROM projects').get().c,
    tasks: db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c,
    audit_log: db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c,
    notifications: db.prepare('SELECT COUNT(*) AS c FROM notifications').get().c,
    eca_rules_config: db.prepare('SELECT COUNT(*) AS c FROM eca_rules_config').get().c,
  };

  return {
    files: {
      dbPath: DB_PATH,
      walPath: WAL_PATH,
      shmPath: SHM_PATH,
      dbBytes,
      walBytes,
      shmBytes,
      totalBytes: dbBytes + walBytes + shmBytes,
    },
    pragmas: {
      pageSize,
      pageCount,
      freelistCount,
      journalMode,
      dataVersion,
      walFrames,
    },
    pages,
    tableCounts,
    triggers: schemaObjects.filter((o) => o.type === 'trigger'),
    headerHex: readHexSample(DB_PATH, 0, 64),
    walTailHex: walBytes > 0 ? readHexSample(WAL_PATH, Math.max(0, walBytes - 64), 64) : null,
  };
}

function getFullState() {
  const projects = db.prepare('SELECT * FROM projects ORDER BY id ASC').all();
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY id DESC').all();
  const auditLog = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 40').all();
  const notifications = db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT 30').all();
  const ecaRules = db.prepare('SELECT * FROM eca_rules_config ORDER BY rowid ASC').all();
  const storage = getPhysicalStorageSnapshot();

  return {
    projects,
    tasks,
    auditLog,
    notifications,
    ecaRules,
    storage,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Executes a database write operation inside a transaction while capturing a
 * REAL physical step-by-step trace:
 *   Step 1: HTTP Request received
 *   Step 2: SQL statement & bound parameters executed
 *   Step 3: Exact SQLite ECA triggers that fired (by diffing audit_log, notifications, eca_rules_config)
 *   Step 4: Physical disk byte delta (.db & -wal), WAL frames written, page count delta
 *   Step 5: SSE broadcast count (filled in by server.js)
 */
function executeWithPhysicalTrace({ actionLabel, httpMethod, endpoint, requestPayload, sqlPreview, paramsPreview }, fn) {
  const startNs = process.hrtime.bigint();

  const beforeStorage = getPhysicalStorageSnapshot();
  const beforeAuditId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM audit_log').get().m;
  const beforeNotifId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM notifications').get().m;
  const beforeRules = new Map(
    db.prepare('SELECT rule_name, fire_count, enabled FROM eca_rules_config').all().map((r) => [r.rule_name, r])
  );

  let result;
  db.exec('BEGIN IMMEDIATE');
  try {
    result = fn(db);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const afterStorage = getPhysicalStorageSnapshot();
  const newAudits = db.prepare('SELECT * FROM audit_log WHERE id > ? ORDER BY id ASC').all(beforeAuditId);
  const newNotifs = db.prepare('SELECT * FROM notifications WHERE id > ? ORDER BY id ASC').all(beforeNotifId);
  const afterRules = db.prepare('SELECT * FROM eca_rules_config ORDER BY rowid ASC').all();

  const firedRules = [];
  const skippedOrIdleRules = [];

  for (const r of afterRules) {
    const prev = beforeRules.get(r.rule_name);
    const delta = r.fire_count - (prev ? prev.fire_count : 0);
    if (delta > 0) {
      firedRules.push({
        ruleName: r.rule_name,
        displayName: r.display_name,
        triggerSqlName: r.trigger_sql_name,
        event: r.event_desc,
        condition: r.condition_desc,
        action: r.action_desc,
        timesFired: delta,
      });
    } else {
      skippedOrIdleRules.push({
        ruleName: r.rule_name,
        displayName: r.display_name,
        enabled: r.enabled === 1,
      });
    }
  }

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;

  const trace = {
    id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    actionLabel,
    durationMs: Number(elapsedMs.toFixed(2)),
    step1_client: {
      method: httpMethod,
      endpoint,
      payload: requestPayload,
    },
    step2_serverSql: {
      transaction: 'BEGIN IMMEDIATE ... COMMIT',
      sql: sqlPreview,
      params: paramsPreview,
    },
    step3_activeTriggers: {
      firedCount: firedRules.length,
      firedRules,
      newAudits,
      newNotifications: newNotifs,
      disabledRulesCount: skippedOrIdleRules.filter((r) => !r.enabled).length,
    },
    step4_physicalDisk: {
      dbBytesBefore: beforeStorage.files.dbBytes,
      dbBytesAfter: afterStorage.files.dbBytes,
      dbDeltaBytes: afterStorage.files.dbBytes - beforeStorage.files.dbBytes,
      walBytesBefore: beforeStorage.files.walBytes,
      walBytesAfter: afterStorage.files.walBytes,
      walDeltaBytes: afterStorage.files.walBytes - beforeStorage.files.walBytes,
      walFramesBefore: beforeStorage.pragmas.walFrames,
      walFramesAfter: afterStorage.pragmas.walFrames,
      pageCountBefore: beforeStorage.pragmas.pageCount,
      pageCountAfter: afterStorage.pragmas.pageCount,
      pageSize: afterStorage.pragmas.pageSize,
      journalMode: afterStorage.pragmas.journalMode,
    },
    step5_realtimeBroadcast: {
      protocol: 'Server-Sent Events (SSE)',
      channel: '/api/events',
      clientsNotified: 0,
    },
  };

  return { result, trace };
}

function checkpointWal() {
  const before = getPhysicalStorageSnapshot();
  const ckpt = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const after = getPhysicalStorageSnapshot();
  return {
    checkpointResult: ckpt,
    dbBytesBefore: before.files.dbBytes,
    dbBytesAfter: after.files.dbBytes,
    walBytesBefore: before.files.walBytes,
    walBytesAfter: after.files.walBytes,
    walFramesFlushed: before.pragmas.walFrames - after.pragmas.walFrames,
  };
}

initSchema();
seedDemoDataIfEmpty();

module.exports = {
  db,
  DB_PATH,
  WAL_PATH,
  getFullState,
  getPhysicalStorageSnapshot,
  executeWithPhysicalTrace,
  checkpointWal,
  resetDemoData,
};

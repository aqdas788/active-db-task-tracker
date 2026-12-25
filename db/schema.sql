-- ============================================================================
-- ACTIVE DATABASE SCHEMA (SQLite with WAL Mode & Event-Condition-Action Rules)
-- ============================================================================
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA recursive_triggers = ON;

-- 1. Projects table (aggregate stats are maintained AUTOMATICALLY by triggers)
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'archived')),
  total_tasks INTEGER NOT NULL DEFAULT 0,
  completed_tasks INTEGER NOT NULL DEFAULT 0,
  progress_pct INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 2. Tasks table (mutations trigger ECA rules below)
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  assignee TEXT NOT NULL DEFAULT 'Unassigned',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  due_date TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at TEXT
);

-- 3. ECA Rules Config (lets users toggle Active DB triggers ON/OFF live!)
CREATE TABLE IF NOT EXISTS eca_rules_config (
  rule_name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  event_desc TEXT NOT NULL,
  condition_desc TEXT NOT NULL,
  action_desc TEXT NOT NULL,
  trigger_sql_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  fire_count INTEGER NOT NULL DEFAULT 0,
  last_fired_at TEXT
);

-- 4. Audit Log (populated EXCLUSIVELY by database triggers, never by app code)
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_name TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  details TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 5. Live Notifications (generated automatically by Active DB ECA triggers)
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'success', 'warning', 'critical')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  source_trigger TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_tasks_project_id ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notif_created ON notifications(created_at DESC);

-- ============================================================================
-- ACTIVE DATABASE ECA (Event - Condition - Action) TRIGGERS
-- ============================================================================

-- RULE 1: On Task Insert -> Sync project progress + log audit
DROP TRIGGER IF EXISTS trg_task_insert_sync;
CREATE TRIGGER trg_task_insert_sync
AFTER INSERT ON tasks
WHEN (SELECT enabled FROM eca_rules_config WHERE rule_name = 'task_insert_sync') = 1
BEGIN
  UPDATE projects
  SET
    total_tasks = (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id),
    completed_tasks = (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id AND status = 'done'),
    progress_pct = CAST(
      ROUND(
        100.0 * (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id AND status = 'done') /
        MAX(1, (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id))
      ) AS INTEGER
    ),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.project_id;

  INSERT INTO audit_log (trigger_name, entity_type, entity_id, event_type, old_value, new_value, details)
  VALUES (
    'trg_task_insert_sync',
    'task',
    NEW.id,
    'INSERT',
    NULL,
    NEW.status || ' (' || NEW.priority || ')',
    'Task "' || NEW.title || '" created; recalculated project #' || NEW.project_id || ' progress.'
  );

  UPDATE eca_rules_config
  SET fire_count = fire_count + 1, last_fired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE rule_name = 'task_insert_sync';
END;

-- RULE 2: On Critical Task Insert -> Automatic Escalation Alert
DROP TRIGGER IF EXISTS trg_task_critical_insert;
CREATE TRIGGER trg_task_critical_insert
AFTER INSERT ON tasks
WHEN NEW.priority = 'critical'
  AND (SELECT enabled FROM eca_rules_config WHERE rule_name = 'critical_escalation') = 1
BEGIN
  INSERT INTO notifications (severity, title, message, source_trigger)
  VALUES (
    'critical',
    'Critical Task Escalation',
    'Task "' || NEW.title || '" (#' || NEW.id || ') entered with CRITICAL priority (assigned to ' || NEW.assignee || ').',
    'trg_task_critical_insert'
  );

  INSERT INTO audit_log (trigger_name, entity_type, entity_id, event_type, old_value, new_value, details)
  VALUES (
    'trg_task_critical_insert',
    'task',
    NEW.id,
    'ESCALATE',
    NULL,
    'critical',
    'ECA rule fired immediate critical escalation alert for "' || NEW.title || '".'
  );

  UPDATE eca_rules_config
  SET fire_count = fire_count + 1, last_fired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE rule_name = 'critical_escalation';
END;

-- RULE 3: On Task Status Update -> Stamp completed_at, sync project stats, notify & audit
DROP TRIGGER IF EXISTS trg_task_status_change;
CREATE TRIGGER trg_task_status_change
AFTER UPDATE OF status ON tasks
WHEN NEW.status != OLD.status
  AND (SELECT enabled FROM eca_rules_config WHERE rule_name = 'task_status_sync') = 1
BEGIN
  UPDATE tasks
  SET
    completed_at = CASE WHEN NEW.status = 'done' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.id;

  UPDATE projects
  SET
    total_tasks = (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id),
    completed_tasks = (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id AND status = 'done'),
    progress_pct = CAST(
      ROUND(
        100.0 * (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id AND status = 'done') /
        MAX(1, (SELECT COUNT(*) FROM tasks WHERE project_id = NEW.project_id))
      ) AS INTEGER
    ),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.project_id;

  INSERT INTO audit_log (trigger_name, entity_type, entity_id, event_type, old_value, new_value, details)
  VALUES (
    'trg_task_status_change',
    'task',
    NEW.id,
    'STATUS_CHANGE',
    OLD.status,
    NEW.status,
    'Task "' || NEW.title || '" moved ' || OLD.status || ' -> ' || NEW.status || '; project #' || NEW.project_id || ' recalculated.'
  );

  INSERT INTO notifications (severity, title, message, source_trigger)
  VALUES (
    CASE WHEN NEW.status = 'done' THEN 'success' ELSE 'info' END,
    CASE WHEN NEW.status = 'done' THEN 'Task Completed' ELSE 'Task Status Updated' END,
    '"' || NEW.title || '" transitioned from ' || OLD.status || ' to ' || NEW.status || '.',
    'trg_task_status_change'
  );

  UPDATE eca_rules_config
  SET fire_count = fire_count + 1, last_fired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE rule_name = 'task_status_sync';
END;

-- RULE 4: On Priority Upgrade to Critical -> Escalation Alert
DROP TRIGGER IF EXISTS trg_task_priority_escalate;
CREATE TRIGGER trg_task_priority_escalate
AFTER UPDATE OF priority ON tasks
WHEN NEW.priority = 'critical' AND OLD.priority != 'critical'
  AND (SELECT enabled FROM eca_rules_config WHERE rule_name = 'critical_escalation') = 1
BEGIN
  INSERT INTO notifications (severity, title, message, source_trigger)
  VALUES (
    'critical',
    'Priority Escalated to CRITICAL',
    'Task "' || NEW.title || '" was upgraded from ' || OLD.priority || ' to CRITICAL.',
    'trg_task_priority_escalate'
  );

  INSERT INTO audit_log (trigger_name, entity_type, entity_id, event_type, old_value, new_value, details)
  VALUES (
    'trg_task_priority_escalate',
    'task',
    NEW.id,
    'ESCALATE',
    OLD.priority,
    NEW.priority,
    'Auto-escalation triggered when priority changed ' || OLD.priority || ' -> critical.'
  );

  UPDATE eca_rules_config
  SET fire_count = fire_count + 1, last_fired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE rule_name = 'critical_escalation';
END;

-- RULE 5: CHAINED TRIGGER — Auto-Complete Project when all tasks are done!
DROP TRIGGER IF EXISTS trg_project_auto_complete;
CREATE TRIGGER trg_project_auto_complete
AFTER UPDATE OF completed_tasks, total_tasks ON projects
WHEN NEW.total_tasks > 0
  AND NEW.completed_tasks = NEW.total_tasks
  AND NEW.status != 'completed'
  AND (SELECT enabled FROM eca_rules_config WHERE rule_name = 'project_auto_complete') = 1
BEGIN
  UPDATE projects
  SET status = 'completed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.id;

  INSERT INTO notifications (severity, title, message, source_trigger)
  VALUES (
    'success',
    'Project Auto-Completed!',
    'All ' || NEW.total_tasks || ' tasks in "' || NEW.name || '" are done. Chained ECA trigger marked project COMPLETED.',
    'trg_project_auto_complete'
  );

  INSERT INTO audit_log (trigger_name, entity_type, entity_id, event_type, old_value, new_value, details)
  VALUES (
    'trg_project_auto_complete',
    'project',
    NEW.id,
    'AUTO_COMPLETE',
    OLD.status,
    'completed',
    'Chained trigger fired: ' || NEW.completed_tasks || '/' || NEW.total_tasks || ' tasks done -> project "' || NEW.name || '" completed.'
  );

  UPDATE eca_rules_config
  SET fire_count = fire_count + 1, last_fired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE rule_name = 'project_auto_complete';
END;

-- RULE 6: CHAINED TRIGGER — Auto-Reopen Project if a task is added or reopened
DROP TRIGGER IF EXISTS trg_project_auto_reopen;
CREATE TRIGGER trg_project_auto_reopen
AFTER UPDATE OF completed_tasks, total_tasks ON projects
WHEN (NEW.total_tasks = 0 OR NEW.completed_tasks < NEW.total_tasks)
  AND NEW.status = 'completed'
  AND (SELECT enabled FROM eca_rules_config WHERE rule_name = 'project_auto_reopen') = 1
BEGIN
  UPDATE projects
  SET status = 'active', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = NEW.id;

  INSERT INTO notifications (severity, title, message, source_trigger)
  VALUES (
    'warning',
    'Project Auto-Reopened',
    'Project "' || NEW.name || '" now has incomplete work (' || NEW.completed_tasks || '/' || NEW.total_tasks || '). Status reverted to ACTIVE.',
    'trg_project_auto_reopen'
  );

  INSERT INTO audit_log (trigger_name, entity_type, entity_id, event_type, old_value, new_value, details)
  VALUES (
    'trg_project_auto_reopen',
    'project',
    NEW.id,
    'AUTO_REOPEN',
    'completed',
    'active',
    'Chained trigger fired: "' || NEW.name || '" reopened to active.'
  );

  UPDATE eca_rules_config
  SET fire_count = fire_count + 1, last_fired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE rule_name = 'project_auto_reopen';
END;

-- RULE 7: On Task Delete -> Sync project progress + log audit
DROP TRIGGER IF EXISTS trg_task_delete_sync;
CREATE TRIGGER trg_task_delete_sync
AFTER DELETE ON tasks
WHEN (SELECT enabled FROM eca_rules_config WHERE rule_name = 'task_delete_sync') = 1
BEGIN
  UPDATE projects
  SET
    total_tasks = (SELECT COUNT(*) FROM tasks WHERE project_id = OLD.project_id),
    completed_tasks = (SELECT COUNT(*) FROM tasks WHERE project_id = OLD.project_id AND status = 'done'),
    progress_pct = CASE
      WHEN (SELECT COUNT(*) FROM tasks WHERE project_id = OLD.project_id) = 0 THEN 0
      ELSE CAST(
        ROUND(
          100.0 * (SELECT COUNT(*) FROM tasks WHERE project_id = OLD.project_id AND status = 'done') /
          (SELECT COUNT(*) FROM tasks WHERE project_id = OLD.project_id)
        ) AS INTEGER
      )
    END,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = OLD.project_id;

  INSERT INTO audit_log (trigger_name, entity_type, entity_id, event_type, old_value, new_value, details)
  VALUES (
    'trg_task_delete_sync',
    'task',
    OLD.id,
    'DELETE',
    OLD.status || ' (' || OLD.priority || ')',
    NULL,
    'Task "' || OLD.title || '" deleted; recalculated project #' || OLD.project_id || ' progress.'
  );

  UPDATE eca_rules_config
  SET fire_count = fire_count + 1, last_fired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE rule_name = 'task_delete_sync';
END;

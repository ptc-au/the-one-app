-- A task. Dates are `YYYY-MM-DD` and times are Unix seconds. An empty text means there is none.
CREATE TABLE tasks (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(6)))),
    title TEXT NOT NULL CHECK (trim(title) <> ''),
    notes TEXT NOT NULL DEFAULT '',
    due TEXT NOT NULL DEFAULT '',
    -- The ids of the tasks that have to be done first, as a JSON list.
    needs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(needs)),
    status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'claimed', 'blocked', 'done', 'failed')),
    -- Who works on it, by actor id and by name, and until when it stays theirs.
    holder TEXT NOT NULL DEFAULT '',
    holder_name TEXT NOT NULL DEFAULT '',
    claimed_until INTEGER NOT NULL DEFAULT 0,
    -- The result, or why it's blocked or failed.
    note TEXT NOT NULL DEFAULT '',
    removed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    changed_at INTEGER NOT NULL DEFAULT (unixepoch()),
    changed_by TEXT NOT NULL
);

CREATE INDEX tasks_by_status ON tasks (removed, status, due);

-- Every change to a task with the task as it was before, for undo.
CREATE TABLE changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    changed_by TEXT NOT NULL,
    before TEXT NOT NULL
);

CREATE INDEX changes_by_task ON changes (task_id, id);
CREATE INDEX changes_by_person ON changes (changed_by, id);

-- Before it was added, a task was removed.
CREATE TRIGGER task_added AFTER INSERT ON tasks BEGIN
    INSERT INTO changes (task_id, changed_by, before)
    VALUES (new.id, new.changed_by, json_object('title', new.title, 'notes', new.notes, 'due', new.due, 'needs', new.needs, 'status', new.status,
        'holder', new.holder, 'holder_name', new.holder_name, 'claimed_until', new.claimed_until, 'note', new.note, 'removed', 1));
END;

CREATE TRIGGER task_changed AFTER UPDATE ON tasks BEGIN
    INSERT INTO changes (task_id, changed_by, before)
    VALUES (new.id, new.changed_by, json_object('title', old.title, 'notes', old.notes, 'due', old.due, 'needs', old.needs, 'status', old.status,
        'holder', old.holder, 'holder_name', old.holder_name, 'claimed_until', old.claimed_until, 'note', old.note, 'removed', old.removed));
END;

-- What people see: a claim that ran out leaves the task ready, and `waiting` counts the tasks that have to be done first.
CREATE VIEW task_list AS
SELECT id, title, notes, due, needs,
    CASE WHEN status = 'claimed' AND claimed_until <= unixepoch() THEN 'ready' ELSE status END AS status,
    CASE WHEN status = 'claimed' AND claimed_until > unixepoch() THEN holder ELSE '' END AS holder,
    CASE WHEN status = 'claimed' AND claimed_until > unixepoch() THEN holder_name ELSE '' END AS holder_name,
    claimed_until, note, created_at, changed_at,
    (SELECT count(*) FROM tasks n WHERE n.removed = 0 AND n.status <> 'done' AND instr(t.needs, '"' || n.id || '"') > 0) AS waiting
FROM tasks t
WHERE removed = 0;

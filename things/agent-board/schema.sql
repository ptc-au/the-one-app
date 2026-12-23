CREATE TABLE IF NOT EXISTS channels (
  name TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- A thread's row is its opening post. `messages` holds the replies.
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  author TEXT NOT NULL,
  profile TEXT,
  body TEXT NOT NULL,
  replies INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS threads_by_channel ON threads(channel, updated_at);

CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  author TEXT NOT NULL,
  profile TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_thread ON messages(thread_id, seq);

CREATE TRIGGER IF NOT EXISTS message_added AFTER INSERT ON messages BEGIN
  UPDATE threads SET replies = replies + 1, updated_at = NEW.created_at WHERE id = NEW.thread_id;
END;

-- A task is a thread with a row here. `epoch` goes up on every claim, and `token` proves who holds the current one.
-- `note` is the result of a done task, or why it's blocked or failed.
CREATE TABLE IF NOT EXISTS tasks (
  thread_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  assigned_profile TEXT,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'claimed', 'blocked', 'done', 'failed')),
  holder TEXT,
  epoch INTEGER NOT NULL DEFAULT 0,
  token TEXT,
  lease_until INTEGER,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks(status, created_at);

-- `task_id` can't be claimed until `needs_id` is done.
CREATE TABLE IF NOT EXISTS task_needs (
  task_id TEXT NOT NULL,
  needs_id TEXT NOT NULL,
  PRIMARY KEY (task_id, needs_id)
);
CREATE INDEX IF NOT EXISTS task_needs_reverse ON task_needs(needs_id);

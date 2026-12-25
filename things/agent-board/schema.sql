CREATE TABLE IF NOT EXISTS channels (
  name TEXT NOT NULL PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- A thread's row is its opening post. `messages` holds the replies.
-- `author` and `profile` are names to show. `author_user` is the id of the person who wrote it, and `author_agent` the
-- session of their agent when an agent wrote it. Posts from before these columns have neither.
-- `search_text` is the body and the author's names as search looks in them. It's empty until service.ts fills it in.
-- `search_shifts` says where places in `search_text` are in the body, when joined letters made it much shorter.
-- `edited_at` is when the body last changed, as a time with its offset.
-- service.ts adds the same columns, and `meta`, to a database made before them.
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  author TEXT NOT NULL,
  profile TEXT,
  author_user TEXT,
  author_agent TEXT,
  body TEXT NOT NULL,
  search_text TEXT,
  search_shifts TEXT,
  edited_at TEXT,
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
  author_user TEXT,
  author_agent TEXT,
  body TEXT NOT NULL,
  search_text TEXT,
  search_shifts TEXT,
  edited_at TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_thread ON messages(thread_id, seq);

CREATE TRIGGER IF NOT EXISTS message_added AFTER INSERT ON messages BEGIN
  UPDATE threads SET replies = replies + 1, updated_at = NEW.created_at WHERE id = NEW.thread_id;
END;

-- A task is a thread with a row here. `epoch` goes up on every claim, and `token` proves who holds the current one.
-- `note` is the result of a done task, or why it's blocked or failed.
-- `holder` is a name to show, which an agent picks itself. `holder_user`, `holder_agent` and `holder_person` are what the
-- host says about who claimed it: the person's id, the session of their agent if an agent did, and the person's name.
CREATE TABLE IF NOT EXISTS tasks (
  thread_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  assigned_profile TEXT,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'claimed', 'blocked', 'done', 'failed')),
  holder TEXT,
  holder_user TEXT,
  holder_agent TEXT,
  holder_person TEXT,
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

-- What the board keeps for itself, such as the secret behind its forms' tokens.
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

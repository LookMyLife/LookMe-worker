-- Device identity binding (1 device -> 1 active owner) and AI chat history.
ALTER TABLE photos ADD COLUMN device_id TEXT;

CREATE TABLE devices (
  device_id TEXT PRIMARY KEY CHECK (length(trim(device_id)) > 0),
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
  device_name TEXT NOT NULL CHECK (length(trim(device_name)) > 0),
  model TEXT NOT NULL DEFAULT 'LookMe Device',
  paired_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unpaired')),
  FOREIGN KEY (owner_id) REFERENCES users(user_id)
);

CREATE INDEX idx_devices_owner_status
  ON devices(owner_id, status, paired_at_ms DESC);

CREATE TABLE chat_sessions (
  session_id TEXT PRIMARY KEY CHECK (length(trim(session_id)) > 0),
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
  title TEXT NOT NULL DEFAULT '新对话',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  deleted_at_ms INTEGER,
  FOREIGN KEY (owner_id) REFERENCES users(user_id)
);

CREATE INDEX idx_chat_sessions_owner_updated
  ON chat_sessions(owner_id, deleted_at_ms, updated_at_ms DESC);

CREATE TABLE chat_messages (
  message_id TEXT PRIMARY KEY CHECK (length(trim(message_id)) > 0),
  session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL CHECK (length(content) > 0),
  source TEXT NOT NULL DEFAULT 'ios_app' CHECK (source IN ('device', 'ios_app', 'android_app', 'cli')),
  device_id TEXT,
  model TEXT,
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id) REFERENCES users(user_id)
);

CREATE INDEX idx_chat_messages_session_created
  ON chat_messages(session_id, created_at_ms ASC);

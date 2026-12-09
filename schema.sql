-- D1 schema cho zalo-harness
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  note TEXT,
  active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Chỉ mục tìm kiếm toàn văn, rowid = articles.id, đồng bộ bằng code
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
  title, content, tags,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  chat_type TEXT,
  last_sender TEXT,
  prompt_override TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  user_name TEXT,
  model TEXT,
  input_text TEXT,
  reply_text TEXT,
  prompt_tokens INTEGER DEFAULT 0,
  cache_hit_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  tool_calls INTEGER DEFAULT 0,
  latency_ms INTEGER DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_logs_created ON turn_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_turn_logs_chat ON turn_logs(chat_id, created_at);

CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT,
  chat_type TEXT,
  event_name TEXT,
  raw TEXT,
  created_at INTEGER NOT NULL
);

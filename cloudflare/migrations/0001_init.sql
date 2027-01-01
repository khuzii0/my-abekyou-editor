CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Exactly one Gemini key. The key itself is AES-GCM encrypted with VAULT_KEY.
CREATE TABLE gemini_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  label TEXT NOT NULL,
  masked TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  total_calls INTEGER NOT NULL DEFAULT 0,
  ok_calls INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE gemini_cooldowns (
  model TEXT PRIMARY KEY,
  quota_kind TEXT NOT NULL,
  until INTEGER NOT NULL,
  message TEXT NOT NULL
);

CREATE TABLE settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE generations (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL,
  parts INTEGER NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX generations_by_date ON generations (complete, created_at DESC);

CREATE TABLE generation_parts (
  generation_id TEXT NOT NULL,
  part INTEGER NOT NULL,
  PRIMARY KEY (generation_id, part)
);

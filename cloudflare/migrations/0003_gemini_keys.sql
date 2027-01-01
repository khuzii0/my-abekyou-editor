-- Up to 30 Gemini keys. Each key is AES-GCM encrypted with VAULT_KEY.
-- The old gemini_key table stays, unused, so an older version can still run.
CREATE TABLE gemini_keys (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  masked TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  strikes INTEGER NOT NULL DEFAULT 0,
  rest_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  total_calls INTEGER NOT NULL DEFAULT 0,
  ok_calls INTEGER NOT NULL DEFAULT 0,
  limited_calls INTEGER NOT NULL DEFAULT 0,
  failed_calls INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

INSERT INTO gemini_keys (id, position, label, masked, iv, ciphertext, status, created_at, last_used_at, total_calls, ok_calls, last_error)
SELECT '00000000-0000-4000-8000-000000000001', 0, label, masked, iv, ciphertext,
  CASE status WHEN 'active' THEN 'active' ELSE 'rejected' END, created_at, last_used_at, total_calls, ok_calls, last_error
FROM gemini_key;

-- One clock for the whole app, so requests stay spaced whichever key is used.
CREATE TABLE gemini_pace (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_request_at INTEGER NOT NULL
);
INSERT INTO gemini_pace (id, last_request_at) VALUES (1, 0);

-- Which key met the limit, and whether its owner asked to try that key again.
ALTER TABLE gemini_cooldowns ADD COLUMN key_id TEXT NOT NULL DEFAULT '';
ALTER TABLE gemini_cooldowns ADD COLUMN probe INTEGER NOT NULL DEFAULT 0;

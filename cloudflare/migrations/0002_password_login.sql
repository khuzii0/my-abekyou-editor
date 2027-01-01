-- One optional password for the owner. The browser stretches it before sending,
-- so neither this table nor the Worker ever sees the password itself.
CREATE TABLE password (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  salt TEXT NOT NULL,
  verifier TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE login_attempts (
  ip_hash TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX login_attempts_by_time ON login_attempts (at);

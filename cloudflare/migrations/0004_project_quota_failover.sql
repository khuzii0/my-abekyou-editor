-- Gemini quotas are shared by Google project, not by individual API key.
-- Unnamed projects are isolated per key, matching the key vault's grouping rule.
CREATE TABLE gemini_project_cooldowns (
  model TEXT NOT NULL,
  project_key TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  quota_kind TEXT NOT NULL,
  until INTEGER NOT NULL,
  message TEXT NOT NULL,
  key_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (model, project_key)
);
CREATE INDEX gemini_project_cooldowns_by_until ON gemini_project_cooldowns (until);

-- A separate pacing clock per project lets a backup project start without
-- waiting for the previous project's request interval.
CREATE TABLE gemini_project_pace (
  project_key TEXT PRIMARY KEY,
  last_request_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO gemini_project_pace (project_key, last_request_at)
SELECT CASE WHEN project_id <> '' THEN 'project:' || project_id ELSE 'key:' || id END,
       MAX(last_used_at)
FROM gemini_keys
GROUP BY CASE WHEN project_id <> '' THEN 'project:' || project_id ELSE 'key:' || id END;

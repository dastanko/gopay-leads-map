CREATE TABLE IF NOT EXISTS lead_state (
  lead_id TEXT PRIMARY KEY,
  stage TEXT NOT NULL DEFAULT 'new',
  contacts TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- ponytail: only manual leads live here; the 2GIS base is a static asset (leads.json)
CREATE TABLE IF NOT EXISTS custom_leads (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_lead ON events(lead_id, ts DESC);

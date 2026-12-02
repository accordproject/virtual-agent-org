-- Small facts the gateway keeps between cron runs (decision 83), by key:
--   anthropic_down     the Anthropic API refuses the gateway's key: when and where it was first seen
--   missed:<schedule>  the newest run of a gateway schedule that couldn't start, to start once later
--   orphan:<session>   a session whose webhook failed before the gateway recorded it, for the sweep
CREATE TABLE gateway_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

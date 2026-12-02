-- Decision 84: sessions left waiting on a tool call the gateway was cut off while running.
-- The sweep refreshed their updated_at on every pass, so housekeeping never marked them
-- stale. Those over a week old are out of date: mark them stale now, so the sweep stops
-- reading them and housekeeping blocks any task still open on one.
UPDATE sessions SET status = 'stale' WHERE status = 'idle:requires_action' AND created_at < datetime('now', '-7 days');

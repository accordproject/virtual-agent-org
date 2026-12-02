-- Approving maintainers' low-risk PRs (decision 84).
--
-- One verdict per review check: whether the PR qualified, every gate it failed, and
-- whether a real approval was posted. Shadow verdicts are recorded the same way, so the
-- go/no-go evidence comes from these rows. The pause on a revert is a gateway_state key,
-- auto_approve_paused.
CREATE TABLE auto_approve_verdicts (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  repo               TEXT NOT NULL,              -- owner/name, lower case
  number             INTEGER NOT NULL,
  sha                TEXT NOT NULL,              -- the reviewed head
  author             TEXT,                       -- the PR author's GitHub login
  mode               TEXT NOT NULL,              -- shadow | on (off writes no row)
  eligible           INTEGER NOT NULL,           -- 1 when every gate passed
  reasons            TEXT NOT NULL,              -- JSON list of failed gates, empty when eligible
  confidence         INTEGER,                    -- the review check's confidence, if it gave one
  approved           INTEGER NOT NULL DEFAULT 0, -- 1 when the gateway posted an approving review
  decision_id        TEXT,                       -- the github.approve_pr decision, when it ran
  github_review_id   INTEGER,                    -- the approving review on GitHub, for withdrawing it
  dismissed_at       TEXT,                       -- when the gateway withdrew it after new commits
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX auto_approve_verdicts_pr ON auto_approve_verdicts(repo, number);
CREATE INDEX auto_approve_verdicts_created ON auto_approve_verdicts(created_at);

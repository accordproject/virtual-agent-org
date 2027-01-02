-- The dependency graph between the repos in scope, and the upgrades followed through
-- Dependabot PRs (decision 102).
--
-- manifests and manifest_deps: each repo's package.json files as last read. kind is
-- dependencies, devDependencies or peerDependencies.
-- npm_packages: the latest stable version npm reports for a package (null when unknown).
-- upgrades: a release of a package in scope (repo, tag) whose dependants should follow;
-- npm_state is pending, published or failed. upgrade_dependants lists the repos that
-- depend on it; upgrade_prs links the Dependabot PRs (target "owner/repo#n") to it, with
-- a state of open, failing, planning, merged or closed.
-- upgrade_issues: the issue opened for a package's major version, keyed "<package>@<major>".
-- decisions.maintainers_only marks a decision only a maintainer is asked about, and
-- owner_notified_at records when the owner was told it had waited too long.
CREATE TABLE manifests (
  repo TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, name TEXT, version TEXT,
  private INTEGER NOT NULL DEFAULT 0,
  refreshed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo, path)
);
CREATE TABLE manifest_deps (
  repo TEXT NOT NULL, path TEXT NOT NULL, dep TEXT NOT NULL, range TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY (repo, path, dep, kind)
);
CREATE INDEX manifest_deps_dep ON manifest_deps(dep);
CREATE TABLE npm_packages (
  name TEXT PRIMARY KEY, latest TEXT,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE upgrades (
  id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, tag TEXT NOT NULL,
  packages TEXT NOT NULL,
  npm_state TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')), done_at TEXT,
  UNIQUE (repo, tag)
);
CREATE TABLE upgrade_dependants (
  upgrade_id INTEGER NOT NULL, repo TEXT NOT NULL,
  PRIMARY KEY (upgrade_id, repo)
);
CREATE TABLE upgrade_prs (
  upgrade_id INTEGER NOT NULL, target TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  opened_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (upgrade_id, target)
);
CREATE INDEX upgrade_prs_target ON upgrade_prs(target);
CREATE TABLE upgrade_issues (
  key TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE decisions ADD COLUMN maintainers_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE decisions ADD COLUMN owner_notified_at TEXT;

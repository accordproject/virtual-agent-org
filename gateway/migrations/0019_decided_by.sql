-- Who settled each decision, and how (decision 100), for the load report.
--
-- decided_via: network (the owner or a maintainer, on a card), auto (the gateway, for
-- an auto kind), ada (decide_action), github (someone merged or closed the PR or issue
-- on GitHub first) or lapsed (new commits or a redraft; nobody decided it).
-- decided_by: "owner", a maintainer's name from the registry, "gateway", "ada", or for
-- github the GitHub login that merged or closed it (null when GitHub didn't say).
ALTER TABLE decisions ADD COLUMN decided_by TEXT;
ALTER TABLE decisions ADD COLUMN decided_via TEXT;
CREATE INDEX decisions_decided ON decisions(decided_at, decided_via);

-- Fill in the past from the audit log and the lapse notes.
UPDATE decisions SET decided_via = 'auto', decided_by = 'gateway'
  WHERE id IN (SELECT json_extract(detail, '$.id') FROM audit WHERE event_type = 'gateway.auto_executed');
UPDATE decisions SET decided_via = 'network', decided_by = 'owner'
  WHERE decided_via IS NULL AND id IN (SELECT json_extract(detail, '$.id') FROM audit WHERE event_type IN ('owner.approved', 'owner.rejected'));
UPDATE decisions SET decided_via = 'network',
    decided_by = (SELECT json_extract(a.detail, '$.by') FROM audit a
                  WHERE a.event_type IN ('maintainer.approved', 'maintainer.rejected') AND json_extract(a.detail, '$.id') = decisions.id
                  ORDER BY a.id LIMIT 1)
  WHERE decided_via IS NULL AND id IN (SELECT json_extract(detail, '$.id') FROM audit WHERE event_type IN ('maintainer.approved', 'maintainer.rejected'));
UPDATE decisions SET decided_via = 'ada', decided_by = 'ada'
  WHERE decided_via IS NULL AND status IN ('approved', 'executed', 'failed', 'rejected')
    AND id IN (SELECT json_extract(detail, '$.id') FROM audit WHERE event_type = 'ada.decided' AND json_extract(detail, '$.outcome') IN ('approved', 'rejected'));
UPDATE decisions SET decided_via = 'github',
    decided_by = CASE WHEN instr(note, ' on GitHub by ') > 0 THEN substr(note, instr(note, ' on GitHub by ') + 14) END
  WHERE decided_via IS NULL AND status = 'lapsed' AND (note LIKE 'merged on GitHub%' OR note LIKE 'closed on GitHub%');
UPDATE decisions SET decided_via = 'lapsed' WHERE decided_via IS NULL AND status = 'lapsed';

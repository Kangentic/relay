-- The 13-month id swap (GDPR storage limit). Run monthly by analytics-rekey.timer through
-- analytics/scripts/rekey.sh:
--
--   psql -v ON_ERROR_STOP=1 -v dry_run=false -v cutoff= -f /sql/rekey-aged-installs.sql
--
-- Every event older than the cutoff that belongs to a linkable session moves to a brand new
-- session with a random id and no distinct id. A session is linkable when it carries an install
-- id (as Umami's distinct id, or through a session link), or when Umami derived its id from the
-- visitor (UUID version 5: uuid(app, IP, User-Agent, salt, distinct id)). compose.yml fixes the
-- salt, so a derived id is the same every month and would otherwise tie a site visitor's whole
-- history together. Every count stays: each old session gets exactly one new session and each
-- old visit exactly one new visit, so users, sessions, views and events per day and per month
-- read the same afterwards. What goes is the link: nothing older than the cutoff can be traced
-- to an install or a visitor, and their history no longer joins up across the line, which is
-- the point.
--
-- The new ids are random (version 4), not derived from anything, and nothing records which old
-- session became which new one (the maps are temporary tables dropped at commit). A random id
-- ties nothing, so the swap leaves version-4 sessions alone, which is what makes a second run a
-- no-op. uuid_extract_version needs Postgres 17 (compose.yml pins it).
--
-- cutoff: empty for the default, the first of the month 13 months ago at 00:00 UTC. With the
-- fixed salt a live session can span the cutoff; it is split there: its rows before the line
-- move, its rows after keep the session. Tests pass an explicit timestamp.
--
-- dry_run=true does the whole thing, prints the counts, and rolls back.
\set ON_ERROR_STOP on

BEGIN;

-- One run at a time.
SELECT pg_advisory_xact_lock(hashtext('analytics-rekey-aged-installs'));

\ir identity-guard.sql

CREATE TEMP TABLE rekey_cutoff ON COMMIT DROP AS
SELECT coalesce(
  nullif(:'cutoff', '')::timestamptz,
  (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '13 months') AT TIME ZONE 'UTC'
) AS cutoff;

SELECT cutoff AS "re-keying everything before" FROM rekey_cutoff;

-- Sessions that tie old rows to an install or a visitor.
CREATE TEMP TABLE rekey_session_map ON COMMIT DROP AS
SELECT session.session_id AS old_session_id, gen_random_uuid() AS new_session_id
FROM session
WHERE (
    session.distinct_id IS NOT NULL
    OR EXISTS (SELECT 1 FROM session_link WHERE session_link.session_id = session.session_id)
    OR uuid_extract_version(session.session_id) = 5
  )
  AND EXISTS (
    SELECT 1 FROM website_event
    WHERE website_event.session_id = session.session_id
      AND website_event.created_at < (SELECT cutoff FROM rekey_cutoff)
  );
CREATE UNIQUE INDEX ON rekey_session_map (old_session_id);

-- Every visit those sessions had before the cutoff, wherever a visit id is recorded.
CREATE TEMP TABLE rekey_visit_map ON COMMIT DROP AS
SELECT old_visit_id, gen_random_uuid() AS new_visit_id
FROM (
  SELECT website_event.visit_id AS old_visit_id
  FROM website_event JOIN rekey_session_map ON rekey_session_map.old_session_id = website_event.session_id
  WHERE website_event.created_at < (SELECT cutoff FROM rekey_cutoff)
  UNION
  SELECT error_event.visit_id
  FROM error_event JOIN rekey_session_map ON rekey_session_map.old_session_id = error_event.session_id
  WHERE error_event.created_at < (SELECT cutoff FROM rekey_cutoff)
  UNION
  SELECT heatmap_event.visit_id
  FROM heatmap_event JOIN rekey_session_map ON rekey_session_map.old_session_id = heatmap_event.session_id
  WHERE heatmap_event.created_at < (SELECT cutoff FROM rekey_cutoff)
  UNION
  SELECT session_replay.visit_id
  FROM session_replay JOIN rekey_session_map ON rekey_session_map.old_session_id = session_replay.session_id
  WHERE session_replay.created_at < (SELECT cutoff FROM rekey_cutoff)
) AS visits;
CREATE UNIQUE INDEX ON rekey_visit_map (old_visit_id);

-- The counts every board reads, per app and UTC day, for every day before the cutoff. Checked
-- again at the end: the swap must not move a single number.
CREATE TEMP TABLE rekey_counts_before ON COMMIT DROP AS
SELECT website_id,
       date_trunc('day', created_at AT TIME ZONE 'UTC') AS utc_day,
       count(*) AS events,
       count(DISTINCT session_id) AS visitors,
       count(DISTINCT visit_id) AS visits
FROM website_event
WHERE created_at < (SELECT cutoff FROM rekey_cutoff)
GROUP BY 1, 2;

-- The new sessions: the same attributes, no distinct id, dated by their first moved event.
INSERT INTO session (session_id, website_id, browser, os, device, screen, language, country, region, city, created_at, distinct_id)
SELECT rekey_session_map.new_session_id, session.website_id, session.browser, session.os, session.device,
       session.screen, session.language, session.country, session.region, session.city,
       (
         SELECT min(website_event.created_at) FROM website_event
         WHERE website_event.session_id = session.session_id
           AND website_event.created_at < (SELECT cutoff FROM rekey_cutoff)
       ),
       NULL
FROM session JOIN rekey_session_map ON rekey_session_map.old_session_id = session.session_id;

UPDATE website_event
SET session_id = rekey_session_map.new_session_id, visit_id = rekey_visit_map.new_visit_id
FROM rekey_session_map, rekey_visit_map
WHERE website_event.session_id = rekey_session_map.old_session_id
  AND website_event.visit_id = rekey_visit_map.old_visit_id
  AND website_event.created_at < (SELECT cutoff FROM rekey_cutoff);

UPDATE error_event
SET session_id = rekey_session_map.new_session_id, visit_id = rekey_visit_map.new_visit_id
FROM rekey_session_map, rekey_visit_map
WHERE error_event.session_id = rekey_session_map.old_session_id
  AND error_event.visit_id = rekey_visit_map.old_visit_id
  AND error_event.created_at < (SELECT cutoff FROM rekey_cutoff);

UPDATE heatmap_event
SET session_id = rekey_session_map.new_session_id, visit_id = rekey_visit_map.new_visit_id
FROM rekey_session_map, rekey_visit_map
WHERE heatmap_event.session_id = rekey_session_map.old_session_id
  AND heatmap_event.visit_id = rekey_visit_map.old_visit_id
  AND heatmap_event.created_at < (SELECT cutoff FROM rekey_cutoff);

UPDATE session_replay
SET session_id = rekey_session_map.new_session_id, visit_id = rekey_visit_map.new_visit_id
FROM rekey_session_map, rekey_visit_map
WHERE session_replay.session_id = rekey_session_map.old_session_id
  AND session_replay.visit_id = rekey_visit_map.old_visit_id
  AND session_replay.created_at < (SELECT cutoff FROM rekey_cutoff);

UPDATE session_replay_saved
SET visit_id = rekey_visit_map.new_visit_id
FROM rekey_visit_map
WHERE session_replay_saved.visit_id = rekey_visit_map.old_visit_id
  AND session_replay_saved.created_at < (SELECT cutoff FROM rekey_cutoff);

UPDATE revenue
SET session_id = rekey_session_map.new_session_id
FROM rekey_session_map
WHERE revenue.session_id = rekey_session_map.old_session_id
  AND revenue.created_at < (SELECT cutoff FROM rekey_cutoff);

-- Identify data recorded before the cutoff follows its events, without the distinct id.
UPDATE session_data
SET session_id = rekey_session_map.new_session_id, distinct_id = NULL
FROM rekey_session_map
WHERE session_data.session_id = rekey_session_map.old_session_id
  AND session_data.created_at < (SELECT cutoff FROM rekey_cutoff);

-- An old session with nothing left on it goes (it still carries the install id). One that still
-- has newer events stays, dated by the first of them.
DELETE FROM session
USING rekey_session_map
WHERE session.session_id = rekey_session_map.old_session_id
  AND NOT EXISTS (SELECT 1 FROM website_event WHERE website_event.session_id = session.session_id)
  AND NOT EXISTS (SELECT 1 FROM error_event WHERE error_event.session_id = session.session_id)
  AND NOT EXISTS (SELECT 1 FROM heatmap_event WHERE heatmap_event.session_id = session.session_id)
  AND NOT EXISTS (SELECT 1 FROM session_replay WHERE session_replay.session_id = session.session_id)
  AND NOT EXISTS (SELECT 1 FROM revenue WHERE revenue.session_id = session.session_id)
  AND NOT EXISTS (SELECT 1 FROM session_data WHERE session_data.session_id = session.session_id);

-- A session link (one row per app, install and session, written when Umami ties an anonymous
-- session to an install) goes with its session. A session that straddles the cutoff keeps its
-- link, which now describes only its rows after the cutoff.
DELETE FROM session_link
USING rekey_session_map
WHERE session_link.session_id = rekey_session_map.old_session_id
  AND NOT EXISTS (SELECT 1 FROM session WHERE session.session_id = session_link.session_id);

UPDATE session
SET created_at = (SELECT min(website_event.created_at) FROM website_event WHERE website_event.session_id = session.session_id)
FROM rekey_session_map
WHERE session.session_id = rekey_session_map.old_session_id
  AND EXISTS (SELECT 1 FROM website_event WHERE website_event.session_id = session.session_id);

-- Refuse to commit unless the swap did exactly what it claims.
DO $verify$
DECLARE
  cutoff_at timestamptz := (SELECT cutoff FROM rekey_cutoff);
  changed_days bigint;
BEGIN
  IF EXISTS (
    SELECT 1 FROM website_event JOIN session ON session.session_id = website_event.session_id
    WHERE website_event.created_at < cutoff_at AND session.distinct_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'rekey verify: an event before the cutoff still belongs to a session with an install id';
  END IF;

  IF EXISTS (
    SELECT 1 FROM website_event JOIN rekey_session_map ON rekey_session_map.old_session_id = website_event.session_id
    WHERE website_event.created_at < cutoff_at
  ) THEN
    RAISE EXCEPTION 'rekey verify: an event before the cutoff still carries its old session id';
  END IF;

  IF EXISTS (
    SELECT 1 FROM website_event
    WHERE website_event.created_at < cutoff_at AND uuid_extract_version(website_event.session_id) = 5
  ) THEN
    RAISE EXCEPTION 'rekey verify: an event before the cutoff still carries a session id derived from its visitor';
  END IF;

  IF EXISTS (SELECT 1 FROM session_data WHERE created_at < cutoff_at AND distinct_id IS NOT NULL) THEN
    RAISE EXCEPTION 'rekey verify: identify data before the cutoff still carries an install id';
  END IF;

  IF EXISTS (
    SELECT 1 FROM session_link JOIN website_event ON website_event.session_id = session_link.session_id
    WHERE website_event.created_at < cutoff_at
  ) THEN
    RAISE EXCEPTION 'rekey verify: a session link still ties an install to events before the cutoff';
  END IF;

  SELECT count(*) INTO changed_days
  FROM (
    SELECT * FROM rekey_counts_before
    EXCEPT
    SELECT website_id, date_trunc('day', created_at AT TIME ZONE 'UTC'), count(*), count(DISTINCT session_id), count(DISTINCT visit_id)
    FROM website_event WHERE created_at < cutoff_at GROUP BY 1, 2
  ) AS differing;
  IF changed_days > 0 THEN
    RAISE EXCEPTION 'rekey verify: % app-days before the cutoff changed their event, visitor or visit count', changed_days;
  END IF;
END
$verify$;

SELECT
  (SELECT count(*) FROM rekey_session_map) AS sessions_rekeyed,
  (SELECT count(*) FROM rekey_visit_map) AS visits_rekeyed,
  (SELECT count(*) FROM website_event JOIN rekey_session_map ON rekey_session_map.new_session_id = website_event.session_id) AS events_moved,
  (SELECT count(*) FROM rekey_session_map WHERE NOT EXISTS (SELECT 1 FROM session WHERE session.session_id = rekey_session_map.old_session_id)) AS old_sessions_removed;

\if :dry_run
\echo 'dry run: rolling back'
ROLLBACK;
\else
COMMIT;
\endif

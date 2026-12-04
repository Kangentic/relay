-- Deletes every row tied to one install, on request (the GDPR checklist's access and deletion
-- item). Run through analytics/scripts/delete-install.sh:
--
--   psql -v ON_ERROR_STOP=1 -v install_id=<id> -v dry_run=false -f /sql/delete-install.sql
--
-- install_id is the id the user quotes from the desktop app's Settings > Privacy tab. The app
-- sends it as Umami's distinct id on every event and never in event data, so the sessions that
-- carry it lead to everything else. Rows older than 13 months were already moved to random ids
-- by the monthly swap and cannot be found by it any more, which is the point of the swap.
--
-- Nightly backups keep 28 days, so a deleted install is gone from them within 28 days too.
--
-- dry_run=true prints what would go and rolls back.
\set ON_ERROR_STOP on

BEGIN;

\ir identity-guard.sql

CREATE TEMP TABLE doomed_session ON COMMIT DROP AS
SELECT session_id FROM session WHERE distinct_id = :'install_id'
UNION SELECT session_id FROM session_link WHERE distinct_id = :'install_id'
UNION SELECT session_id FROM session_data WHERE distinct_id = :'install_id';

CREATE TEMP TABLE doomed_visit ON COMMIT DROP AS
SELECT visit_id FROM website_event WHERE session_id IN (SELECT session_id FROM doomed_session)
UNION SELECT visit_id FROM session_replay WHERE session_id IN (SELECT session_id FROM doomed_session);

CREATE TEMP TABLE deleted_count (table_name text, row_count bigint) ON COMMIT DROP;

WITH gone AS (
  DELETE FROM event_data
  WHERE website_event_id IN (SELECT event_id FROM website_event WHERE session_id IN (SELECT session_id FROM doomed_session))
  RETURNING 1
) INSERT INTO deleted_count SELECT 'event_data', count(*) FROM gone;

WITH gone AS (
  DELETE FROM revenue WHERE session_id IN (SELECT session_id FROM doomed_session) RETURNING 1
) INSERT INTO deleted_count SELECT 'revenue', count(*) FROM gone;

WITH gone AS (
  DELETE FROM error_event WHERE session_id IN (SELECT session_id FROM doomed_session) RETURNING 1
) INSERT INTO deleted_count SELECT 'error_event', count(*) FROM gone;

WITH gone AS (
  DELETE FROM heatmap_event WHERE session_id IN (SELECT session_id FROM doomed_session) RETURNING 1
) INSERT INTO deleted_count SELECT 'heatmap_event', count(*) FROM gone;

WITH gone AS (
  DELETE FROM session_replay_saved WHERE visit_id IN (SELECT visit_id FROM doomed_visit) RETURNING 1
) INSERT INTO deleted_count SELECT 'session_replay_saved', count(*) FROM gone;

WITH gone AS (
  DELETE FROM session_replay WHERE session_id IN (SELECT session_id FROM doomed_session) RETURNING 1
) INSERT INTO deleted_count SELECT 'session_replay', count(*) FROM gone;

WITH gone AS (
  DELETE FROM website_event WHERE session_id IN (SELECT session_id FROM doomed_session) RETURNING 1
) INSERT INTO deleted_count SELECT 'website_event', count(*) FROM gone;

WITH gone AS (
  DELETE FROM session_data
  WHERE session_id IN (SELECT session_id FROM doomed_session) OR distinct_id = :'install_id'
  RETURNING 1
) INSERT INTO deleted_count SELECT 'session_data', count(*) FROM gone;

WITH gone AS (
  DELETE FROM session_link
  WHERE session_id IN (SELECT session_id FROM doomed_session) OR distinct_id = :'install_id'
  RETURNING 1
) INSERT INTO deleted_count SELECT 'session_link', count(*) FROM gone;

WITH gone AS (
  DELETE FROM session WHERE session_id IN (SELECT session_id FROM doomed_session) RETURNING 1
) INSERT INTO deleted_count SELECT 'session', count(*) FROM gone;

SELECT table_name, row_count FROM deleted_count ORDER BY table_name;

\if :dry_run
\echo 'dry run: rolling back'
ROLLBACK;
\else
COMMIT;
\endif

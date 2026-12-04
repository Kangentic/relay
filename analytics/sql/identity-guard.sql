-- Included by rekey-aged-installs.sql and delete-install.sql, inside their transaction.
--
-- Both jobs list, by hand, every table that can tie a row to an install: anything with a
-- session_id, visit_id or distinct_id column. A Umami upgrade that adds such a table, or a column
-- to `session`, would leave a copy of the identifier behind that neither job knows to move or
-- delete. So both stop here instead, before changing anything, and name what they found. Extend
-- the two jobs (and this list) before running them on the new version.
DO $guard$
DECLARE
  unknown_columns text;
  session_columns text;
BEGIN
  SELECT string_agg(DISTINCT table_name || '.' || column_name, ', ')
  INTO unknown_columns
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND column_name IN ('session_id', 'visit_id', 'distinct_id')
    AND table_name NOT IN (
      'session', 'website_event', 'session_data', 'session_link', 'revenue',
      'error_event', 'heatmap_event', 'session_replay', 'session_replay_saved'
    );
  IF unknown_columns IS NOT NULL THEN
    RAISE EXCEPTION 'identity guard: % carry an install-linked id this job does not handle; extend analytics/sql before running it', unknown_columns;
  END IF;

  SELECT string_agg(column_name, ',' ORDER BY column_name)
  INTO session_columns
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'session';
  IF session_columns IS DISTINCT FROM 'browser,city,country,created_at,device,distinct_id,language,os,region,screen,session_id,website_id' THEN
    RAISE EXCEPTION 'identity guard: session has columns % that the re-key copy does not list; extend analytics/sql before running it', session_columns;
  END IF;
END
$guard$;

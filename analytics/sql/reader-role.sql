-- The read-only role for ad-hoc SQL beyond what the Umami UI and MCP tools answer (averages of a
-- numeric property, pivots). Applied by analytics/deploy/deploy.sh on every deploy, so it is
-- idempotent and also picks up a rotated password. The password comes from the environment, so
-- it never appears on a command line:
--
--   ANALYTICS_READER_PASSWORD=<password> psql -v ON_ERROR_STOP=1 -f /sql/reader-role.sql
--
-- Read-only three ways: the role holds SELECT and nothing else, every transaction it opens is
-- read-only, and it cannot read the tables that hold credentials (password hashes, API key
-- hashes, two-factor secrets). Queries time out after a minute so a runaway one cannot sit on
-- the database's 176 MiB for long.
\set ON_ERROR_STOP on
\getenv reader_password ANALYTICS_READER_PASSWORD
\if :{?reader_password}
\else
DO $missing$ BEGIN RAISE EXCEPTION 'ANALYTICS_READER_PASSWORD is not set'; END $missing$;
\endif

SELECT 'CREATE ROLE umami_reader LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'umami_reader') \gexec

ALTER ROLE umami_reader WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 3 PASSWORD :'reader_password';
ALTER ROLE umami_reader SET default_transaction_read_only = on;
ALTER ROLE umami_reader SET statement_timeout = '60s';

GRANT CONNECT ON DATABASE umami TO umami_reader;
GRANT USAGE ON SCHEMA public TO umami_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO umami_reader;
-- Tables a later Umami migration adds are readable too.
ALTER DEFAULT PRIVILEGES FOR ROLE umami IN SCHEMA public GRANT SELECT ON TABLES TO umami_reader;

-- Never the credential tables, whichever of them this Umami version has.
SELECT format('REVOKE ALL ON TABLE public.%I FROM umami_reader', table_name)
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN ('user', 'api_key', 'two_factor_auth', 'two_factor_backup_code', 'two_factor_otp_used', 'two_factor_rate_limit') \gexec

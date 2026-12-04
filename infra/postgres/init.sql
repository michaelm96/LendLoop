-- n8n's own role and database (ASVS 13.2.2). The Postgres image runs this once, as its superuser (POSTGRES_USER), when
-- the data directory is new: n8n then logs in as a role that is not a superuser, can't create roles or databases, and
-- owns only its own database. The passwords come from compose secret files, never this file: the superuser's through the
-- entrypoint, which reads POSTGRES_PASSWORD_FILE into POSTGRES_PASSWORD, and n8n's role's straight from its file.
-- tests/unit/compose-retention.test.ts pins every statement below.

-- A failing statement here holds a password: keep its text out of the server log.
SET log_min_error_statement = panic;
\getenv superuser_password POSTGRES_PASSWORD
\set n8n_password `cat /run/secrets/n8n-db-password`

-- initdb made the superuser's verifier at Postgres's default 4,096 iterations: remake it at Appendix C's 600,000
-- (ASVS 11.4.2). Nothing logs in as postgres over SCRAM: init.sql and the operator use the local socket.
SET scram_iterations = 600000;
ALTER ROLE CURRENT_USER PASSWORD :'superuser_password';
-- n8n's verifier takes the server's 100,000 (docker-compose.yml): n8n's pg client refuses more.
RESET scram_iterations;

CREATE ROLE n8n LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'n8n_password';
CREATE DATABASE n8n OWNER n8n;
REVOKE ALL ON DATABASE n8n FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;

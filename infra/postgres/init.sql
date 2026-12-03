-- n8n's own role and database (ASVS 13.2.2). The Postgres image runs this once, as its superuser (POSTGRES_USER), when
-- the data directory is new: n8n then logs in as a role that is not a superuser, can't create roles or databases, and
-- owns only its own database. The passwords come from the container's environment (psql's \getenv), never this file,
-- and the server hashes them with the scram_iterations compose sets (ASVS 11.4.2).
\getenv superuser_password POSTGRES_PASSWORD
\getenv n8n_password N8N_DB_PASSWORD

-- initdb made the superuser's verifier with Postgres's default iterations, before scram_iterations applied: remake it.
ALTER ROLE CURRENT_USER PASSWORD :'superuser_password';

CREATE ROLE n8n LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'n8n_password';
CREATE DATABASE n8n OWNER n8n;
REVOKE ALL ON DATABASE n8n FROM PUBLIC;

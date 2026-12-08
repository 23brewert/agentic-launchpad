-- Local development only: a second database for authentik.
CREATE USER authentik WITH PASSWORD 'authentik-dev-only';
CREATE DATABASE authentik OWNER authentik;

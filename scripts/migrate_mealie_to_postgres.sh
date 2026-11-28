#!/usr/bin/env bash
# =============================================================================
# Migrate Mealie v3 from SQLite -> PostgreSQL
# =============================================================================
# Run this inside your Mealie host/LXC OR review each section first. Make sure
# you have created a fresh Mealie backup via Admin -> Backups first!
#
# Prerequisites:
#   - Root privileges on a Debian/Ubuntu Mealie host/LXC with apt-get & systemd
#   - A fresh Mealie backup exported before switching DB_ENGINE
#
# Environment variables:
#   MEALIE_PG_PASS (optional) Password for the PostgreSQL 'mealie' role;
#                  auto-generated with openssl rand if unset.
#
# What this unlocks:
#   - Eliminates SQLite write locks & concurrent ORM row duplication permanently
#   - Enables PostgreSQL pg_trgm fuzzy/typo-tolerant search inside Mealie
#   - Allows fast concurrent imports & enrichment with zero HTTP 500s
# =============================================================================

set -euo pipefail

PG_DB="mealie"
PG_USER="mealie"
PG_PASS="${MEALIE_PG_PASS:-$(openssl rand -hex 20)}"

echo "=== 1. Installing PostgreSQL (with pg_trgm extension) ==="
# postgresql-contrib bundles pg_trgm, required for Mealie's trigram fuzzy search
apt-get update
apt-get install -y postgresql postgresql-contrib
systemctl enable --now postgresql

echo "=== 2. Creating Mealie PostgreSQL user & database ==="
# Idempotent checks avoid failing or resetting credentials if re-run on an existing cluster
su - postgres -c "psql -tc \"SELECT 1 FROM pg_roles WHERE rolname='${PG_USER}'\" | grep -q 1 || psql -c \"CREATE USER ${PG_USER} WITH PASSWORD '${PG_PASS}';\""
su - postgres -c "psql -tc \"SELECT 1 FROM pg_database WHERE datname='${PG_DB}'\" | grep -q 1 || psql -c \"CREATE DATABASE ${PG_DB} OWNER ${PG_USER};\""
# Install pg_trgm directly inside the mealie database so Mealie migrations can index trigrams
su - postgres -c "psql -d ${PG_DB} -c \"CREATE EXTENSION IF NOT EXISTS pg_trgm;\""

echo ""
echo "=== 3. Update Mealie environment configuration ==="
echo "Add/update these lines in your Mealie Docker Compose or systemd EnvironmentFile:"
echo ""
cat <<EOF
DB_ENGINE=postgres
POSTGRES_USER=${PG_USER}
POSTGRES_PASSWORD=${PG_PASS}
POSTGRES_SERVER=127.0.0.1
POSTGRES_PORT=5432
POSTGRES_DB=${PG_DB}
EOF
echo ""
echo "NOTE: If Mealie runs in Docker (bridge network), set POSTGRES_SERVER to the host IP"
echo "      (<MEALIE_HOST_IP>) and allow 172.16.0.0/12 in /etc/postgresql/*/main/pg_hba.conf"
echo "      + listen_addresses = '*' in postgresql.conf, OR run a postgres:16 sidecar container."
echo ""
echo "=== 4. Restart Mealie & Restore Latest Backup ==="
echo "  1) Restart Mealie -> verify /api/admin/about shows \"dbType\": \"postgres\""
echo "  2) In Mealie UI: Admin -> Backups -> click Restore on your latest backup zip"
echo "  3) Run HA sync: http://<HA_HOST>:8123/api/home_hub/status?action=meals_hub&cmd=reindex&full=0"

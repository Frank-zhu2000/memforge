#!/bin/sh
set -eu
DB="${CLICKHOUSE_DB:-memforge}"
clickhouse-client --query "CREATE DATABASE IF NOT EXISTS \`${DB}\`"
clickhouse-client --database "${DB}" --multiquery < /opt/memforge/atif_ledger.sql

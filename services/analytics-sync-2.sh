#!/usr/bin/env bash
# analytics-sync-2 — data sync / ETL job. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="analytics-sync-2"
VERSION="2.17.2"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() {
  case $(rand_between 1 3) in
    1) incident_deadlock ;;
    2) incident_db_pool ;;
    3) incident_disk_pressure ;;
  esac
}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
TABLES=(users orders order_items products inventory ledger_entries)

while true; do
  t="${TABLES[$RANDOM % ${#TABLES[@]}]}"
  log INFO "event=sync.run table=$t rows=$(rand_between 200 12000) duration_ms=$(rand_between 120 1800) status=ok"
  sleep $(pace_sleep 10)
  incident_tick
done

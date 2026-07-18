#!/usr/bin/env bash
# ledger-reconciler-2 — scheduled batch job. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="ledger-reconciler-2"
VERSION="2.20.5"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() {
  case $(rand_between 1 3) in
    1) incident_disk_pressure ;;
    2) incident_db_pool ;;
    3) incident_deadlock ;;
  esac
}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init

while true; do
  rid=$(req_id)
  log INFO "event=batch.start job=$SERVICE run_id=$rid"
  log INFO "event=batch.progress run_id=$rid scanned=$(rand_between 1000 80000) written=$(rand_between 500 40000)"
  log INFO "event=batch.done run_id=$rid duration_ms=$(rand_between 400 6000) status=success"
  sleep $(pace_sleep 60)
  incident_tick
done

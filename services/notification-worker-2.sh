#!/usr/bin/env bash
# notification-worker-2 — background job worker. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="notification-worker-2"
VERSION="2.2.0"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() {
  case $(rand_between 1 3) in
    1) incident_db_pool ;;
    2) incident_oom ;;
    3) incident_upstream_timeout notification-gateway ;;
  esac
}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
QUEUES=(email.send push.notify thumbnail.generate report.export webhook.deliver invoice.render)

while true; do
  q="${QUEUES[$RANDOM % ${#QUEUES[@]}]}"
  log INFO "event=job.completed queue=$q job_id=$(req_id) duration_ms=$(rand_between 12 340) attempts=1"
  [ $((RANDOM % 45)) -eq 0 ] && log WARN "event=job.retry queue=$q job_id=$(req_id) attempt=2 reason=transient"
  sleep $(pace_sleep 2)
  incident_tick
done

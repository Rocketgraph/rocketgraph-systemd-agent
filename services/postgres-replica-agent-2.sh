#!/usr/bin/env bash
# postgres-replica-agent-2 — database replication agent. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="postgres-replica-agent-2"
VERSION="2.5.3"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() { incident_replication_lag; }

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init

while true; do
  log INFO "event=replication.status role=replica lag_ms=$(rand_between 0 800) applied_lsn=$(printf '%X/%X' $(rand_between 10 99) $(rand_between 100000 999999))"
  sleep $(pace_sleep 5)
  incident_tick
done

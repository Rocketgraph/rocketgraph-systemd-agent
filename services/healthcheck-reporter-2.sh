#!/usr/bin/env bash
# healthcheck-reporter-2 — host telemetry reporter. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="healthcheck-reporter-2"
VERSION="2.3.1"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() { incident_disk_pressure; }

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init

while true; do
  log INFO "event=host.metrics cpu_pct=$(rand_between 4 55) mem_pct=$(rand_between 30 78) disk_pct=$(rand_between 35 72) load1=$(rand_between 0 4).$(rand_between 10 99)"
  sleep $(pace_sleep 15)
  incident_tick
done

#!/usr/bin/env bash
# feature-flag-cache-2 — cache manager. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="feature-flag-cache-2"
VERSION="2.1.6"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() {
  case $(rand_between 1 2) in
    1) incident_cache_stampede catalog:v3 ;;
    2) incident_upstream_timeout redis-primary ;;
  esac
}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
KEYS=(catalog:v3 pricing:rules session:index feature:flags geo:regions inventory:levels)

while true; do
  key="${KEYS[$RANDOM % ${#KEYS[@]}]}"
  log DEBUG "event=cache.refresh key=$key hit_ratio=0.$(rand_between 80 99) ttl_s=$(rand_between 30 300) entries=$(rand_between 5000 90000)"
  sleep $(pace_sleep 1)
  incident_tick
done

#!/usr/bin/env bash
# import-processor-2 — ingestion / file processor. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="import-processor-2"
VERSION="2.19.4"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() { incident_disk_pressure; }

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
EVENTS=(created modified)
PATHS=(/srv/ingest/orders.csv /srv/ingest/catalog.ndjson /srv/uploads/media.zip /srv/ingest/pricing.tsv)

while true; do
  event="${EVENTS[$RANDOM % ${#EVENTS[@]}]}"
  path="${PATHS[$RANDOM % ${#PATHS[@]}]}"
  log INFO "event=fs.$event path=$path size_bytes=$(rand_between 512 8000000)"
  sleep $(pace_sleep 3)
  incident_tick
done

#!/usr/bin/env bash
# inventory-events-consumer-2 — event stream consumer. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="inventory-events-consumer-2"
VERSION="2.8.6"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() {
  case $(rand_between 1 3) in
    1) incident_kafka_rebalance orders.created ;;
    2) incident_deadlock ;;
    3) incident_oom ;;
  esac
}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
TOPICS=(orders.created orders.paid payments.captured shipments.dispatched inventory.adjusted)

while true; do
  topic="${TOPICS[$RANDOM % ${#TOPICS[@]}]}"
  log INFO "event=message.processed topic=$topic partition=$((RANDOM % 6)) offset=$(rand_between 1000000 9999999) lag=$(rand_between 0 40) trace_id=$(trace_id)"
  sleep $(pace_sleep 1)
  incident_tick
done

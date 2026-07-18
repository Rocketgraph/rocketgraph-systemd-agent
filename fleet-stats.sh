#!/usr/bin/env bash
# fleet-stats.sh — quick snapshot of the running fleet:
#   • how many rg-* services are active
#   • how many log lines journald has captured from them
#   • how many log records the otel collector has accepted and EXPORTED to Rocketgraph
#
# Reads the collector's Prometheus telemetry endpoint (localhost:8888/metrics)
# and systemd/journald, all from inside the test container.
#
#   ./fleet-stats.sh [container-name]
#
# Default container is the docker-compose test container.
set -euo pipefail

C="${1:-rocketgraph-systemd-agent-rg-systemd-test-1}"

if ! docker exec "$C" true 2>/dev/null; then
  echo "cannot exec into container '$C' (not running / unreachable)" >&2
  exit 1
fi

# value of a single-series collector metric (0 if the metric isn't present yet)
metric() {
  docker exec "$C" bash -c \
    "curl -s localhost:8888/metrics | awk '/^$1[ {]/ {v=\$NF} END {print v+0}'"
}

SERVICES=$(docker exec "$C" bash -c \
  "systemctl list-units 'rg-*.service' --state=active --no-legend 2>/dev/null | wc -l" | tr -d ' ')
JOURNAL=$(docker exec "$C" bash -c \
  "journalctl -u 'rg-*' -o cat --no-pager 2>/dev/null | wc -l" | tr -d ' ')
ACCEPTED=$(metric otelcol_receiver_accepted_log_records)
EXPORTED=$(metric otelcol_exporter_sent_log_records)
FAILED=$(metric otelcol_exporter_send_failed_log_records)

printf '%-26s %s\n' "services active:"        "$SERVICES"
printf '%-26s %s\n' "logs in journald:"       "$JOURNAL"
printf '%-26s %s\n' "collector accepted:"     "$ACCEPTED"
printf '%-26s %s\n' "collector EXPORTED:"     "$EXPORTED"
printf '%-26s %s\n' "collector send-failed:"  "$FAILED"

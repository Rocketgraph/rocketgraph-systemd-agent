#!/usr/bin/env bash
# recommendations-api-2 — HTTP API service. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="recommendations-api-2"
VERSION="2.2.0"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() {
  case $(rand_between 1 4) in
    1) incident_upstream_timeout payments-gateway ;;
    2) incident_db_pool ;;
    3) incident_ratelimit stripe-api ;;
    4) incident_cert_expiry internal-mtls ;;
  esac
}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
METHODS=(GET GET GET GET GET POST POST PUT PATCH DELETE)
PATHS=(/v1/checkout /v1/checkout/session /v1/orders /v1/orders/{id} /v1/cart /v1/cart/items /healthz /v1/users/me /v1/catalog/search)
IPS=(10.4.1.7 10.4.1.42 10.4.2.18 10.4.3.5 172.20.0.9 10.4.2.77)
UAS=("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)" "okhttp/4.12.0" "RocketShop-Android/8.2.1" "Go-http-client/2.0" "python-requests/2.32")

while true; do
  method="${METHODS[$RANDOM % ${#METHODS[@]}]}"
  path="${PATHS[$RANDOM % ${#PATHS[@]}]}"
  ip="${IPS[$RANDOM % ${#IPS[@]}]}"
  ua="${UAS[$RANDOM % ${#UAS[@]}]}"
  dur=$(rand_between 3 240)
  r=$(rand_between 0 999)
  if   [ $r -lt 890 ]; then status=200
  elif [ $r -lt 930 ]; then status=204
  elif [ $r -lt 960 ]; then status=304
  elif [ $r -lt 985 ]; then status=201
  elif [ $r -lt 994 ]; then status=404
  else                    status=400
  fi
  log INFO "event=http.access method=$method path=$path status=$status duration_ms=$dur client_ip=$ip request_id=$(req_id) trace_id=$(trace_id) user_agent=\"$ua\""
  [ $((RANDOM % 60)) -eq 0 ] && log WARN "event=http.slow_request method=$method path=$path duration_ms=$(rand_between 800 1500) request_id=$(req_id)"
  sleep $(pace_sleep 1)
  incident_tick
done

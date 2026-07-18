#!/usr/bin/env bash
# token-refresher-2 — authentication service. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="token-refresher-2"
VERSION="2.18.3"
PACE="${RG_PACE:-1}"

on_shutdown "$SERVICE"
run_incident() {
  case $(rand_between 1 3) in
    1) incident_cert_expiry sso-idp ;;
    2) incident_ratelimit okta-api ;;
    3) incident_upstream_timeout okta-api ;;
  esac
}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
PROVIDERS=(okta auth0 cognito google-workspace)

while true; do
  log INFO "event=token.refresh provider=${PROVIDERS[$RANDOM % ${#PROVIDERS[@]}]} subject=usr_$(rand_between 10000 99999) expires_in_s=3600 trace_id=$(trace_id)"
  sleep $(pace_sleep 30)
  incident_tick
done

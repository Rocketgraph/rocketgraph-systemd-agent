#!/usr/bin/env bash
# install.sh — one-command installer for the rocketgraph-systemd-agent fleet on
# bare-metal EC2 (x86 Ubuntu, no Docker, no push agent).
#
# Orchestrates the whole path: persistent journald -> generate N services ->
# install them as systemd units -> install otelcol-contrib (pull-based, tails
# journald, ships OTLP to Rocketgraph). New rg-* services are auto-discovered by
# the collector; every record is tagged/prefixed with an origin (--source).
#
# Usage:
#   sudo ROCKETGRAPH_API_KEY=rg_live_... ./install.sh
#
#   sudo ROCKETGRAPH_API_KEY=rg_live_... ./install.sh \
#     --count 1000 --source ubuntu-ec2-x86 --pace 10 --env production
#
# Flags (all optional except the API key env):
#   --count N        number of services to generate           (default: 1000)
#   --source LABEL   origin label; prefixes service.name       (default: ubuntu-ec2-x86)
#   --pace N         RG_PACE volume knob, higher = quieter     (default: 10)
#   --env NAME       deployment.environment attribute          (default: production)
#   --skip-generate  don't generate/reinstall services (ship existing rg-* units only)
#
# Env:
#   ROCKETGRAPH_API_KEY   required
#   OTELCOL_VERSION       override the pinned collector version (default: 0.110.0)

set -euo pipefail

# ── defaults ──────────────────────────────────────────────────────────────────
COUNT=1000
RG_SOURCE=ubuntu-baremetal-x86      # where we're running them (override: --source)
RG_PACE=10
RG_DEPLOYMENT_ENVIRONMENT=production
SKIP_GENERATE=0

# ── flags ─────────────────────────────────────────────────────────────────────
while [ $# -gt 0 ]; do
  case "$1" in
    --count)         COUNT="$2"; shift 2 ;;
    --count=*)       COUNT="${1#*=}"; shift ;;
    --source)        RG_SOURCE="$2"; shift 2 ;;
    --source=*)      RG_SOURCE="${1#*=}"; shift ;;
    --pace)          RG_PACE="$2"; shift 2 ;;
    --pace=*)        RG_PACE="${1#*=}"; shift ;;
    --env)           RG_DEPLOYMENT_ENVIRONMENT="$2"; shift 2 ;;
    --env=*)         RG_DEPLOYMENT_ENVIRONMENT="${1#*=}"; shift ;;
    --skip-generate) SKIP_GENERATE=1; shift ;;
    -h|--help)       sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1 (try --help)" >&2; exit 1 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "must run as root (try: sudo ROCKETGRAPH_API_KEY=... $0)" >&2
  exit 1
fi
if [ -z "${ROCKETGRAPH_API_KEY:-}" ]; then
  echo "ROCKETGRAPH_API_KEY is required" >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

echo "==> rocketgraph-systemd-agent install"
echo "    services : $([ "$SKIP_GENERATE" -eq 1 ] && echo 'existing (skip-generate)' || echo "$COUNT")"
echo "    source   : $RG_SOURCE"
echo "    pace     : $RG_PACE"
echo "    env      : $RG_DEPLOYMENT_ENVIRONMENT"
echo

# ── 1. persistent journald (survive collector restarts, cap disk, no rate-limit)
echo "==> configuring journald (persistent, 4G cap, rate-limit off)"
mkdir -p /var/log/journal
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/rg-fleet.conf <<'EOF'
[Journal]
Storage=persistent
SystemMaxUse=4G
RateLimitIntervalSec=0
RateLimitBurst=0
EOF
systemctl restart systemd-journald

# ── 2. generate the fleet + set the volume knob ───────────────────────────────
if [ "$SKIP_GENERATE" -eq 1 ]; then
  echo "==> skipping fleet generation; will ship existing rg-* units"
else
  if ! command -v node >/dev/null 2>&1; then
    echo "node is required to generate the fleet (apt-get install -y nodejs), or pass --skip-generate" >&2
    exit 1
  fi
  echo "==> generating $COUNT services"
  node generate-fleet.mjs --count "$COUNT"

  echo "==> setting fleet volume knob RG_PACE=$RG_PACE in /etc/rg-fleet.env"
  echo "RG_PACE=$RG_PACE" > /etc/rg-fleet.env

  echo "==> installing + starting services"
  ./install-services.sh
fi

# ── 3. install the collector (auto-discovery config + origin label) ───────────
echo "==> installing collector (--ec2 auto-discovery, source=$RG_SOURCE)"
ROCKETGRAPH_API_KEY="$ROCKETGRAPH_API_KEY" \
RG_DEPLOYMENT_ENVIRONMENT="$RG_DEPLOYMENT_ENVIRONMENT" \
  ./install-collector.sh --ec2 --source "$RG_SOURCE"

# ── done ──────────────────────────────────────────────────────────────────────
cat <<EOF

==> done. verify:
    curl -s localhost:8888/metrics | grep -E 'otelcol_exporter_(sent|send_failed)_log_records'
    sudo journalctl -u otelcol-contrib -n 50 --no-pager

Logs arrive in Rocketgraph as ${RG_SOURCE}/rg-svc-*.service (facet rg.source=${RG_SOURCE}).
EOF

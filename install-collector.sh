#!/usr/bin/env bash
# install-collector.sh
# Installs otelcol-contrib as its own systemd unit, pointed at an OTel config.
# Fully decoupled from the workload services: this script never touches them,
# and uninstalling the collector doesn't affect them. OTLP-only — no ClickHouse
# mode (see otel/otelcol-rocketgraph.yaml for why that path was dropped).
#
# Usage:
#   sudo ROCKETGRAPH_API_KEY=rg_live_... ./install-collector.sh
#
# Bare-metal EC2 (auto-discovery config + origin label):
#   sudo ROCKETGRAPH_API_KEY=rg_live_... \
#     ./install-collector.sh --ec2 --source ubuntu-ec2-x86
#
# Options / env:
#   --ec2                            use otel/otelcol-rocketgraph-ec2.yaml
#                                    (auto-discovers rg-* units, no units: list)
#   --source LABEL | RG_SOURCE=LABEL where this box runs from; prefixes
#                                    service.name (e.g. ubuntu-ec2-x86). The flag
#                                    names the fleet by where you run it from.
#   --config PATH | RG_COLLECTOR_CONFIG=PATH   explicit config file to install
#   RG_DEPLOYMENT_ENVIRONMENT=production       (default: docker-test)
#   OTELCOL_VERSION=0.110.0                     (override pinned version)

set -euo pipefail

# --- parse flags (env vars are the fallback for each) -------------------------
RG_SOURCE="${RG_SOURCE:-}"
RG_COLLECTOR_CONFIG="${RG_COLLECTOR_CONFIG:-}"
USE_EC2=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ec2)          USE_EC2=1; shift ;;
    --source)       RG_SOURCE="$2"; shift 2 ;;
    --source=*)     RG_SOURCE="${1#*=}"; shift ;;
    --config)       RG_COLLECTOR_CONFIG="$2"; shift 2 ;;
    --config=*)     RG_COLLECTOR_CONFIG="${1#*=}"; shift ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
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

RG_DEPLOYMENT_ENVIRONMENT="${RG_DEPLOYMENT_ENVIRONMENT:-docker-test}"

HERE="$(cd "$(dirname "$0")" && pwd)"
# Config precedence: explicit --config/RG_COLLECTOR_CONFIG, else --ec2, else default.
if [ -n "$RG_COLLECTOR_CONFIG" ]; then
  case "$RG_COLLECTOR_CONFIG" in /*) SRC_CONFIG="$RG_COLLECTOR_CONFIG" ;; *) SRC_CONFIG="$HERE/$RG_COLLECTOR_CONFIG" ;; esac
elif [ "$USE_EC2" -eq 1 ]; then
  SRC_CONFIG="$HERE/otel/otelcol-rocketgraph-ec2.yaml"
else
  SRC_CONFIG="$HERE/otel/otelcol-rocketgraph.yaml"
fi
if [ ! -f "$SRC_CONFIG" ]; then
  echo "config file missing: $SRC_CONFIG" >&2
  exit 1
fi
echo "using collector config: $SRC_CONFIG"
[ -n "$RG_SOURCE" ] && echo "origin label (RG_SOURCE): $RG_SOURCE"

VER="${OTELCOL_VERSION:-0.110.0}"
case "$(uname -m)" in
  x86_64)         ARCH=amd64 ;;
  aarch64|arm64)  ARCH=arm64 ;;
  *)
    echo "unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

# --- detect package manager (AL2023/Debian-systemd-container = rpm/dnf, Ubuntu = deb) ---
if command -v dnf >/dev/null 2>&1; then
  PKG=rpm
elif command -v apt-get >/dev/null 2>&1; then
  PKG=deb
else
  echo "unsupported distro (need dnf or apt-get)" >&2
  exit 1
fi

# --- install otelcol-contrib if not already present ---------------------------
if ! command -v otelcol-contrib >/dev/null 2>&1; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  URL="https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${VER}/otelcol-contrib_${VER}_linux_${ARCH}.${PKG}"
  echo "fetching $URL"
  curl -fsSL -o "$TMP/otelcol-contrib.$PKG" "$URL"
  if [ "$PKG" = "rpm" ]; then
    rpm -ivh "$TMP/otelcol-contrib.$PKG"
  else
    dpkg -i "$TMP/otelcol-contrib.$PKG"
  fi
else
  echo "otelcol-contrib already installed: $(otelcol-contrib --version)"
fi

# --- drop the config into place ------------------------------------------------
install -m 0644 "$SRC_CONFIG" /etc/otelcol-contrib/config.yaml

# --- write the env file the packaged otelcol-contrib.service unit reads -------
# The packaged unit's ExecStart is `/usr/bin/otelcol-contrib $OTELCOL_OPTIONS`
# with EnvironmentFile=/etc/otelcol-contrib/otelcol-contrib.conf. If we drop
# OTELCOL_OPTIONS, $OTELCOL_OPTIONS is empty, no --config is passed, and the
# collector exits 1 with "at least one config flag must be provided".
umask 077
{
  echo 'OTELCOL_OPTIONS="--config=/etc/otelcol-contrib/config.yaml"'
  echo "ROCKETGRAPH_API_KEY=${ROCKETGRAPH_API_KEY}"
  echo "RG_DEPLOYMENT_ENVIRONMENT=${RG_DEPLOYMENT_ENVIRONMENT}"
  echo "RG_SOURCE=${RG_SOURCE}"
} > /etc/otelcol-contrib/otelcol-contrib.conf
chmod 0640 /etc/otelcol-contrib/otelcol-contrib.conf
chown root:otelcol-contrib /etc/otelcol-contrib/otelcol-contrib.conf 2>/dev/null || true

# --- collector needs journal-read access --------------------------------------
usermod -aG systemd-journal,adm otelcol-contrib

# --- restart the collector unit (separate from any service units) -------------
systemctl daemon-reload
systemctl enable --now otelcol-contrib.service
systemctl reset-failed otelcol-contrib.service 2>/dev/null || true
systemctl restart   otelcol-contrib.service

sleep 2
echo
echo "collector status:"
systemctl --no-pager --lines=10 status otelcol-contrib.service || true

echo
echo "verify it's sending — expect otlphttp climbing, zero send_failed:"
echo "  curl -s localhost:8888/metrics | grep -E 'otelcol_exporter_(sent|send_failed)_log_records'"
echo "  sudo journalctl -u otelcol-contrib -n 80 --no-pager"

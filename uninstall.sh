#!/usr/bin/env bash
# uninstall.sh — stop the whole fleet and clean up, in one command.
#
#   sudo ./uninstall.sh            # stop + remove the fleet AND the collector
#   sudo ./uninstall.sh --purge    # also remove the otelcol-contrib package,
#                                   # its config dir, and the journald drop-in
#
# Idempotent: safe to run twice, safe to run if only some pieces were installed.
# Does NOT delete already-collected journal data.

set -euo pipefail

PURGE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --purge) PURGE=1; shift ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1 (try --help)" >&2; exit 1 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "must run as root (try: sudo $0)" >&2
  exit 1
fi

echo "==> stopping the collector"
systemctl disable --now otelcol-contrib.service 2>/dev/null || true

echo "==> stopping + removing the rg-* fleet"
# Match whatever is actually installed (units + timers), not a fixed list.
shopt -s nullglob
unit_files=(/etc/systemd/system/rg-svc-*.service /etc/systemd/system/rg-*.timer)
if [ "${#unit_files[@]}" -gt 0 ]; then
  names=()
  for f in "${unit_files[@]}"; do names+=("$(basename "$f")"); done
  systemctl disable --now "${names[@]}" 2>/dev/null || true
fi
rm -f /etc/systemd/system/rg-svc-*.service /etc/systemd/system/rg-*.timer
rm -f /usr/local/bin/rg-svc-*.sh
rm -f /usr/local/bin/lib/common.sh 2>/dev/null || true
rm -f /etc/rg-fleet.env

systemctl daemon-reload
systemctl reset-failed 'rg-*' otelcol-contrib.service 2>/dev/null || true

if [ "$PURGE" -eq 1 ]; then
  echo "==> purging collector package + configs"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get remove -y otelcol-contrib 2>/dev/null || true
  elif command -v dnf >/dev/null 2>&1; then
    dnf remove -y otelcol-contrib 2>/dev/null || true
  fi
  rm -rf /etc/otelcol-contrib
  rm -f /etc/systemd/journald.conf.d/rg-fleet.conf
  systemctl restart systemd-journald 2>/dev/null || true
  systemctl daemon-reload
fi

echo
echo "==> done. remaining rg-* / collector units (should be empty):"
systemctl list-units 'rg-*' otelcol-contrib.service --all --no-legend 2>/dev/null || true
echo "(collected journal data was left intact$([ "$PURGE" -eq 1 ] && echo '; journald rate-limit drop-in removed'))"

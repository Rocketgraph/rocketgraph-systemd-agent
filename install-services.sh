#!/usr/bin/env bash
# install-services.sh
# Installs all rg-* fake systemd services on this host. Run as root.
# Generalized over services/ + units/ so adding an 11th service later means
# adding files, not editing this script.
#
#   sudo ./install-services.sh

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "must run as root (try: sudo $0)" >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
SERVICES_DIR="$HERE/services"
UNITS_DIR="$HERE/units"

# --- shared lib the service scripts source at runtime -------------------------
install -d -m 0755 /usr/local/bin/lib
install -m 0644 "$SERVICES_DIR/lib/common.sh" /usr/local/bin/lib/common.sh

# --- workload scripts: services/<name>.sh -> /usr/local/bin/rg-<name>.sh ------
installed_units=()
for script in "$SERVICES_DIR"/*.sh; do
  name="$(basename "$script" .sh)"
  install -m 0755 "$script" "/usr/local/bin/rg-${name}.sh"
done

# --- unit files: units/*.service, units/*.timer -> /etc/systemd/system/ -------
for unit in "$UNITS_DIR"/*.service "$UNITS_DIR"/*.timer; do
  [ -e "$unit" ] || continue
  install -m 0644 "$unit" "/etc/systemd/system/$(basename "$unit")"
  installed_units+=("$(basename "$unit")")
done

systemctl daemon-reload

# --- enable + start ------------------------------------------------------------
# Timer-driven units (rg-cron-batch-report.service) have no [Install] section
# and are only ever started via their .timer — enable the timer, not the
# oneshot service itself.
enable_now=()
for unit in "${installed_units[@]}"; do
  case "$unit" in
    *.timer) enable_now+=("$unit") ;;
    *.service)
      # skip a .service if a same-named .timer exists — that .timer drives it
      base="${unit%.service}"
      if [ -e "$UNITS_DIR/${base}.timer" ]; then
        continue
      fi
      enable_now+=("$unit")
      ;;
  esac
done

systemctl enable --now "${enable_now[@]}"

echo
echo "installed ${#installed_units[@]} unit(s). status:"
systemctl --no-pager --lines=0 status "${enable_now[@]}" || true

echo
echo "tail one to confirm logs are flowing:"
echo "  journalctl -u rg-api-server.service -f"

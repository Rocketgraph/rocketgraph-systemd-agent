#!/usr/bin/env bash
# common.sh — shared helpers for the fake rg-* service scripts.
# Source this, don't execute it: `source "$(dirname "$0")/lib/common.sh"`

ts() {
  date '+%Y-%m-%d %H:%M:%S'
}

# rand_between MIN MAX -> random integer in [MIN, MAX]
rand_between() {
  local min="$1" max="$2"
  echo $((RANDOM % (max - min + 1) + min))
}

# log LEVEL MESSAGE... -> "<ts> LEVEL message"
log() {
  local level="$1"; shift
  echo "$(ts) ${level} $*"
}

# emit_stack LINE... -> prints each arg indented, as a fake stack trace
# (used after an ERROR line to give the multiline recombine operator
# something to stitch back together).
emit_stack() {
  local line
  for line in "$@"; do
    echo "    at ${line}"
  done
}

# on_shutdown NAME -> installs a SIGTERM/SIGINT trap that logs a shutdown
# line and exits 0, matching how systemd stops these units.
on_shutdown() {
  local name="$1"
  trap "log INFO '${name} shutting down'; exit 0" SIGTERM SIGINT
}

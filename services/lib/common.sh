#!/usr/bin/env bash
# common.sh — shared runtime helpers for the fleet services.
# Source this, don't execute it: `source "$(dirname "$0")/lib/common.sh"`
#
# Provides: structured logging, id/version helpers, a wall-clock incident
# scheduler, and a library of realistic incident sequences. Steady-state traffic
# is healthy; incidents fire rarely and well apart (see incident_init).

ts() { date '+%Y-%m-%dT%H:%M:%S%z'; }
now_s() { date '+%s'; }

# rand_between MIN MAX -> random integer in [MIN, MAX]
rand_between() {
  local min="$1" max="$2"
  echo $(( RANDOM % (max - min + 1) + min ))
}

# pace_sleep N -> N seconds scaled by RG_PACE (the fleet-wide volume knob)
pace_sleep() { echo $(( ${1:-1} * ${PACE:-1} )); }

# request/trace ids and a stable-ish semver, so logs carry realistic correlation
req_id()   { printf 'req_%08x%04x' $(( (RANDOM << 15 | RANDOM) & 0x7fffffff )) $(( RANDOM & 0xffff )); }
trace_id() { printf '%08x%08x%08x%08x' $(( (RANDOM<<15|RANDOM)&0x7fffffff )) $(( (RANDOM<<15|RANDOM)&0x7fffffff )) $(( (RANDOM<<15|RANDOM)&0x7fffffff )) $(( (RANDOM<<15|RANDOM)&0x7fffffff )); }

# log LEVEL MESSAGE... -> "<ts> LEVEL message"
log() {
  local level="$1"; shift
  echo "$(ts) ${level} $*"
}

# emit_stack LINE... -> prints each arg indented, so the collector's multiline
# recombine stitches the traceback back onto its ERROR line as one record.
emit_stack() {
  local line
  for line in "$@"; do echo "    at ${line}"; done
}

# on_shutdown NAME -> SIGTERM/SIGINT trap that logs a clean shutdown and exits 0,
# matching how systemd stops the unit.
on_shutdown() {
  local name="$1"
  trap "log INFO \"event=process.stopping service=${name} signal=SIGTERM\"; exit 0" SIGTERM SIGINT
}

# ── incident scheduler ────────────────────────────────────────────────────────
# Fires the service's run_incident() at a randomized, well-spaced interval.
# Timing is wall-clock, so RG_PACE (log volume) and incident frequency are
# independent. Tunable per-fleet via /etc/rg-fleet.env:
#   RG_INCIDENT_MIN_GAP / RG_INCIDENT_MAX_GAP  (seconds; default 1.5h .. 6h)
incident_init() {
  _INC_MIN="${RG_INCIDENT_MIN_GAP:-5400}"
  _INC_MAX="${RG_INCIDENT_MAX_GAP:-21600}"
  _INC_LAST="$(now_s)"
  # stagger the FIRST incident anywhere in [lo, max] so the fleet never fires in
  # unison and some incidents appear early; lo caps at 60s (or max, if smaller)
  local lo=60
  [ "$_INC_MAX" -lt "$lo" ] && lo=1
  _INC_GAP="$(rand_between "$lo" "$_INC_MAX")"
}
# RG_INCIDENTS=0 (or off/false/no) -> steady-state only, no incidents ever.
# Note this is the ONLY reliable way to get an incident-free fleet: rand_between
# is built on $RANDOM, which caps at 32767, so a large RG_INCIDENT_MAX_GAP can't
# push the gap past ~9h and incident_init's [60s, max] first-incident stagger
# can still fire a minute in.
incidents_enabled() {
  case "${RG_INCIDENTS:-1}" in
    0|off|false|no) return 1 ;;
    *) return 0 ;;
  esac
}

# On-demand trigger: fire a NAMED incident through this real service process
# (so it flows service -> journald -> collector like any other log). Write the
# incident name into ${RG_FIRE_DIR}/<service>, e.g.
#   echo grpc_deadline > /run/rg-fire/checkout-api
# Works regardless of RG_INCIDENTS, so a clean steady-state fleet can still be
# driven to emit a specific incident for a test.
incident_trigger_check() {
  local dir="${RG_FIRE_DIR:-/run/rg-fire}" f
  f="${dir}/${SERVICE:-unknown}"
  [ -f "$f" ] || return 0
  local want; want="$(head -n1 "$f" 2>/dev/null | tr -d '[:space:]')"
  rm -f "$f" 2>/dev/null
  [ -n "$want" ] || return 0
  if declare -F "incident_${want}" >/dev/null 2>&1; then
    log INFO "event=incident.triggered name=${want} service=${SERVICE:-unknown}"
    "incident_${want}"
  else
    log WARN "event=incident.trigger.unknown name=${want} service=${SERVICE:-unknown}"
  fi
}

incident_tick() {
  incident_trigger_check
  incidents_enabled || return 0
  local now; now="$(now_s)"
  if [ $(( now - _INC_LAST )) -ge "${_INC_GAP:-999999}" ]; then
    run_incident
    _INC_LAST="$(now_s)"
    _INC_GAP="$(rand_between "$_INC_MIN" "$_INC_MAX")"
  fi
}

# ── incident library ──────────────────────────────────────────────────────────
# Each is a coherent, correlated escalation: onset -> failures (+traceback) ->
# recovery. Internal sleeps are real seconds (not PACE-scaled) so an incident
# unfolds over a believable few seconds.

incident_db_pool() {
  log WARN "event=db.pool.saturation pool=primary in_use=48 max=50 waiters=$(rand_between 6 30)"
  sleep 1
  local n k; n="$(rand_between 4 9)"
  for ((k=1;k<=n;k++)); do
    log ERROR "event=db.query.failed error=\"timeout acquiring connection from pool after 5000ms\" pool=primary request_id=$(req_id)"
  done
  emit_stack "Pool.acquire (db/pool.js:214)" "Repository.query (db/repository.js:88)" "OrderService.load (services/order.js:142)"
  echo "Caused by: SQLSTATE[08006] connection limit exceeded for role app_rw"
  sleep 2
  log WARN "event=db.pool.recovering in_use=$(rand_between 30 44) max=50 waiters=$(rand_between 0 4)"
  log INFO "event=db.pool.recovered pool=primary in_use=$(rand_between 10 28) max=50"
}

incident_upstream_timeout() {
  local up="${1:-payments-gateway}"
  log WARN "event=upstream.latency upstream=$up p99_ms=$(rand_between 2500 4000) threshold_ms=1500"
  local n k; n="$(rand_between 3 8)"
  for ((k=1;k<=n;k++)); do
    log ERROR "event=upstream.request.failed upstream=$up error=\"ETIMEDOUT after 3000ms\" endpoint=\"POST /charge\" request_id=$(req_id)"
  done
  log WARN "event=circuit.open upstream=$up cooldown_s=30"
  sleep 2
  log INFO "event=circuit.half_open upstream=$up"
  log INFO "event=circuit.close upstream=$up recovered_after_s=$(rand_between 20 45)"
}

incident_ratelimit() {
  local up="${1:-stripe-api}"
  log WARN "event=upstream.ratelimited upstream=$up retry_after_s=$(rand_between 1 5)"
  local n k; n="$(rand_between 4 10)"
  for ((k=1;k<=n;k++)); do
    log ERROR "event=upstream.request.failed upstream=$up status=429 error=\"rate_limit_exceeded\" request_id=$(req_id)"
  done
  log WARN "event=upstream.backoff.applied upstream=$up strategy=exponential max_ms=8000"
  log INFO "event=upstream.recovered upstream=$up"
}

incident_oom() {
  log WARN "event=memory.pressure rss_mb=$(rand_between 1700 1950) limit_mb=2048 gc_pause_ms=$(rand_between 200 900)"
  sleep 1
  log ERROR "event=oom.imminent rss_mb=$(rand_between 1980 2040) limit_mb=2048"
  emit_stack "Buffer.concat (buffer.js:552)" "ExportBuilder.flush (export/builder.js:173)" "process.<anonymous> (worker.js:61)"
  echo "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"
  log ERROR "event=process.exit code=137 reason=OOMKilled"
  # systemd Restart=always brings the process back; startup banner logs on boot
  exit 137
}

incident_deadlock() {
  log ERROR "event=db.deadlock detected=true victim=txn_$(req_id) table=orders"
  emit_stack "Transaction.commit (db/txn.js:301)" "SyncJob.apply (sync/job.js:120)"
  echo "Caused by: SQLSTATE[40P01] deadlock detected"
  local n k; n="$(rand_between 2 5)"
  for ((k=1;k<=n;k++)); do log WARN "event=db.txn.retry attempt=$k backoff_ms=$(rand_between 50 400)"; done
  log INFO "event=db.txn.committed after_retries=$n"
}

incident_disk_pressure() {
  log WARN "event=disk.usage.high mount=/srv used_pct=$(rand_between 86 94) inodes_pct=$(rand_between 60 80)"
  sleep 1
  log ERROR "event=write.failed path=/srv/ingest/tmp-$(req_id) error=\"ENOSPC: no space left on device\""
  sleep 2
  log INFO "event=gc.reclaimed removed_files=$(rand_between 40 300) freed_mb=$(rand_between 200 3000)"
  log INFO "event=disk.usage.normal mount=/srv used_pct=$(rand_between 60 74)"
}

incident_kafka_rebalance() {
  local topic="${1:-orders.created}"
  log WARN "event=consumer.lag.rising topic=$topic lag=$(rand_between 5000 40000)"
  log WARN "event=consumer.group.rebalance state=PREPARING generation=$(rand_between 40 90)"
  local n k; n="$(rand_between 2 5)"
  for ((k=1;k<=n;k++)); do log ERROR "event=commit.failed topic=$topic error=\"RebalanceInProgress\" partition=$((RANDOM % 6))"; done
  log INFO "event=consumer.group.rebalance state=STABLE members=$(rand_between 3 8)"
  log INFO "event=consumer.lag.recovered topic=$topic lag=$(rand_between 0 120)"
}

incident_cache_stampede() {
  local key="${1:-catalog:v3}"
  log WARN "event=cache.stampede key=$key concurrent_rebuilds=$(rand_between 40 200)"
  local n k; n="$(rand_between 3 7)"
  for ((k=1;k<=n;k++)); do log ERROR "event=cache.rebuild.failed key=$key error=\"backend timeout\" source=postgres"; done
  log WARN "event=cache.singleflight.enabled key=$key"
  log INFO "event=cache.rebuilt key=$key duration_ms=$(rand_between 800 4000) entries=$(rand_between 10000 90000)"
}

incident_cert_expiry() {
  local peer="${1:-internal-mtls}"
  log ERROR "event=tls.handshake.failed peer=$peer error=\"x509: certificate has expired or is not yet valid\""
  emit_stack "TLSSocket.onConnectSecure (_tls_wrap.js:1547)" "AuthClient.connect (auth/client.js:77)"
  local n k; n="$(rand_between 2 6)"
  for ((k=1;k<=n;k++)); do log ERROR "event=auth.upstream.unreachable peer=$peer request_id=$(req_id)"; done
  log WARN "event=cert.rotation.triggered peer=$peer"
  log INFO "event=cert.rotated peer=$peer not_after=$(date -u -d '+90 days' '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || echo 2026-12-31T00:00:00Z)"
}

incident_replication_lag() {
  log WARN "event=replication.lag.high role=replica lag_ms=$(rand_between 8000 45000)"
  local n k; n="$(rand_between 3 9)"
  for ((k=1;k<=n;k++)); do log INFO "event=wal.apply segment=$(printf '%X/%X' $(rand_between 10 99) $(rand_between 100000 999999)) bytes=$(rand_between 1000 500000)"; done
  log WARN "event=replication.reconnect upstream=primary attempt=$(rand_between 1 3)"
  log INFO "event=replication.caught_up lag_ms=$(rand_between 0 250)"
}

# ── new incident library (from new_logs_incidents.md) ─────────────────────────
# Novel patterns that don't exist elsewhere in the library. Group 1 (dns_failure
# .. config_bad_deploy) are severe/new -> should REPORT. Group 2 (redis_evictions
# .. clock_skew) are new but benign/self-healing -> should SLEEP.

# 1. resolver outage — shared dependency, multi-service blast (SEV2)
incident_dns_failure() {
  local resolver="10.0.0.2"
  log WARN "event=dns.slow resolver=$resolver query=payments-db.internal latency_ms=$(rand_between 1500 2200)"
  sleep 1
  log ERROR "event=dns.resolve.failed host=payments-db.internal error=\"SERVFAIL\" resolver=$resolver"
  log ERROR "event=dns.resolve.failed host=cache.internal error=\"SERVFAIL\" resolver=$resolver"
  log ERROR "event=db.connect.failed host=payments-db.internal error=\"EAI_AGAIN getaddrinfo\""
  sleep 2
  log INFO "event=dns.resolve.ok host=payments-db.internal resolver=10.0.0.8"
}

# 2. disk/volume hardware errors — data-path fault, does NOT self-heal (SEV1)
incident_io_error() {
  log ERROR "event=storage.read.failed path=/data/segments/00417.sst error=\"EIO: i/o error\""
  log ERROR "event=storage.read.failed path=/data/segments/00418.sst error=\"EIO: i/o error\""
  log ERROR "event=wal.fsync.failed error=\"Input/output error\" device=/dev/nvme1n1"
  log WARN "event=volume.readonly device=/dev/nvme1n1 remounted=ro"
}

# 3. Postgres lock-wait storm — distinct from deadlock (SEV2)
incident_lock_timeout() {
  log WARN "event=db.lock.wait table=orders lock=RowExclusive waiters=$(rand_between 8 18) held_by=pid_$(rand_between 4000 5200)"
  local n k; n="$(rand_between 3 5)"
  for ((k=1;k<=n;k++)); do
    log ERROR "event=db.query.canceled error=\"canceling statement due to lock timeout\" table=orders"
  done
}

# 4. downstream deadline-exceeded cascade -> shared peer inventory-svc (SEV2)
incident_grpc_deadline() {
  log WARN "event=grpc.slow method=Inventory/Reserve p99_ms=$(rand_between 2400 2900) deadline_ms=2000"
  log ERROR "event=grpc.call.failed method=Inventory/Reserve code=DEADLINE_EXCEEDED peer=inventory-svc"
  log ERROR "event=grpc.call.failed method=Inventory/Reserve code=DEADLINE_EXCEEDED peer=inventory-svc"
  log ERROR "event=grpc.call.failed method=Checkout/Confirm code=UNAVAILABLE peer=inventory-svc"
}

# 5. bad config rollout -> 5xx right after a reload (SEV2)
incident_config_bad_deploy() {
  log WARN "event=config.reload version=v42 checksum_mismatch expected=ab12 got=ff09"
  log ERROR "event=config.reload.failed error=\"invalid schema: missing key 'timeouts.read'\""
  log ERROR "event=request.failed status=500 route=/v1/checkout reason=\"config unavailable\""
  log ERROR "event=request.failed status=500 route=/v1/orders reason=\"config unavailable\""
}

# 6. cache pressure that self-manages — WARN only, self-normalizes (SLEEP/SEV4)
incident_redis_evictions() {
  log WARN "event=redis.evicted keys=$(rand_between 900 1300) policy=allkeys-lru used_pct=$(rand_between 94 97)"
  log WARN "event=redis.evicted keys=$(rand_between 800 1100) policy=allkeys-lru used_pct=$(rand_between 92 95)"
  sleep 1
  log INFO "event=redis.memory.normal used_pct=$(rand_between 68 74)"
}

# 7. deprecation flood — noisy but harmless, no errors (SLEEP/SEV4)
incident_deprecation_flood() {
  log WARN "event=api.deprecated field=order.total_cents replacement=order.total.amount hits=$(rand_between 150 250)"
  log WARN "event=api.deprecated field=user.avatar_url replacement=user.avatar.href hits=$(rand_between 60 120)"
}

# 8. scanner noise on auth — external probes, no service impact (SLEEP/SEV4)
incident_bot_probes() {
  log WARN "event=auth.rejected reason=invalid_token ip=185.220.101.4 path=/wp-login.php"
  log WARN "event=auth.rejected reason=invalid_token ip=185.220.101.4 path=/.env"
  log WARN "event=auth.rejected reason=invalid_token ip=45.9.148.2 path=/admin"
}

# 9. clock skew — infra hygiene, self-resyncs (SLEEP/SEV4)
incident_clock_skew() {
  log WARN "event=ntp.skew offset_ms=$(rand_between 2500 3800) peer=time.internal"
  sleep 1
  log INFO "event=ntp.resync offset_ms=$(rand_between 5 20) peer=time.internal"
}

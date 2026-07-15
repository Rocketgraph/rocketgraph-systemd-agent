#!/usr/bin/env node
// generate-fleet.mjs
// Generate N fake systemd microservices that log to journald exactly the way
// the original 10 rg-* services do (bash → stdout → journald → otelcol →
// Rocketgraph OTLP). Writes services/<name>.sh + units/rg-<name>.service for
// each, and rewrites the collector's journald `units:` list to match.
//
// The 100 REPLACE the original 10 — the 10 live on here as archetype templates.
// install-services.sh is unchanged (it globs services/*.sh + units/*), so the
// generated fleet installs with no edits.
//
//   node generate-fleet.mjs [--count 100]
//
// Runtime volume knob (read by every generated script): RG_PACE multiplies all
// sleeps. RG_PACE=3 → ~3x slower → ~1/3 the log volume. Default 1.

import { writeFileSync, readdirSync, rmSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVICES = join(HERE, 'services')
const UNITS = join(HERE, 'units')
const OTEL = join(HERE, 'otel', 'otelcol-rocketgraph.yaml')

const argv = process.argv.slice(2)
const argOf = (flag, def) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : def }
const COUNT = Math.max(1, parseInt(argOf('--count', '100'), 10))

// small deterministic RNG so regeneration is stable per index
const rng = (seed) => { let s = (seed >>> 0) || 1; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 }
const vary = (r, base, spread) => base + Math.floor(r() * spread)   // base..base+spread-1

// ── archetypes (one per original service). Each returns { desc, head, body }
// as bash fragments; `body` runs inside `while true; do i=$((i+1)); … done`,
// ends with its own PACE-scaled sleep. rng `r` seeds per-instance variety.
const ARCHETYPES = [
  {
    key: 'api', from: 'api-server',
    make: (r) => ({
      desc: 'HTTP access-log stream, periodic 5xx with a multiline traceback',
      head: `METHODS=(GET GET GET GET POST POST PUT DELETE)
PATHS=(/api/users /api/users/42 /api/orders /api/orders/991 /api/health /api/search /api/cart /api/checkout)
IPS=(10.0.1.7 10.0.1.42 10.0.2.18 10.0.3.5 172.16.0.9)
UAS=("Mozilla/5.0" "curl/8.4.0" "okhttp/4.12" "Go-http-client/1.1")`,
      body: `  method="\${METHODS[$RANDOM % \${#METHODS[@]}]}"
  path="\${PATHS[$RANDOM % \${#PATHS[@]}]}"
  ip="\${IPS[$RANDOM % \${#IPS[@]}]}"
  ua="\${UAS[$RANDOM % \${#UAS[@]}]}"
  latency=$(rand_between 5 355)
  r=$(rand_between 0 99)
  if   [ $r -lt 78 ]; then status=200
  elif [ $r -lt 86 ]; then status=304
  elif [ $r -lt 92 ]; then status=201
  elif [ $r -lt 96 ]; then status=404
  elif [ $r -lt 98 ]; then status=400
  else                    status=500
  fi
  log INFO "\${ip} \\"\${method} \${path} HTTP/1.1\\" \${status} latency_ms=\${latency} ua=\\"\${ua}\\""
  if [ $((i % ${vary(r, 11, 6)})) -eq 0 ]; then
    log ERROR "handler crashed path=\${path} request_id=req-\${i}"
    emit_stack "routes/handler.ts:91 (handleRequest)" "server.ts:142 (dispatch)"
    echo "Caused by: ECONNREFUSED upstream=payments:7000"
  fi
  sleep $((1 * PACE))`,
    }),
  },
  {
    key: 'worker', from: 'queue-worker',
    make: (r) => ({
      desc: 'job processing, periodic queue-depth WARN + multiline ERROR',
      head: `QUEUES=(emails webhooks thumbnails exports)`,
      body: `  q="\${QUEUES[$RANDOM % \${#QUEUES[@]}]}"
  log INFO "processed job id=\${i} queue=\${q} latency_ms=$(rand_between 8 120)"
  if [ $((i % ${vary(r, 6, 4)})) -eq 0 ]; then log WARN "queue depth high queue=\${q} depth=$(rand_between 300 1200)"; fi
  if [ $((i % ${vary(r, 9, 5)})) -eq 0 ]; then
    log ERROR "failed to process job id=\${i} queue=\${q}"
    emit_stack "worker.process (worker.js:42)" "Queue.consume (queue.js:88)"
    echo "Caused by: ETIMEDOUT connecting to redis:6379"
  fi
  sleep $((2 * PACE))`,
    }),
  },
  {
    key: 'cache', from: 'cache-warmer',
    make: (r) => ({
      desc: 'DEBUG cache refreshes, rare miss-storm WARN',
      head: `KEYS=(user:profile product:catalog session:index pricing:rules feature:flags geo:regions)`,
      body: `  key="\${KEYS[$RANDOM % \${#KEYS[@]}]}"
  log DEBUG "refreshed cache key=\${key} ttl_s=$(rand_between 30 300)"
  if [ $((i % ${vary(r, 35, 15)})) -eq 0 ]; then log WARN "cache miss storm key=\${key} misses=$(rand_between 200 900) window_s=10"; fi
  sleep $((1 * PACE))`,
    }),
  },
  {
    key: 'consumer', from: 'message-consumer',
    make: (r) => ({
      desc: 'topic consumer, poison-message ERROR with JSON payload dump',
      head: `TOPICS=(orders.created orders.cancelled payments.captured shipments.updated inventory.synced)`,
      body: `  topic="\${TOPICS[$RANDOM % \${#TOPICS[@]}]}"
  offset=$(rand_between 100000 999999)
  log INFO "consumed topic=\${topic} offset=\${offset} partition=$((i % 4))"
  if [ $((i % ${vary(r, 15, 6)})) -eq 0 ]; then
    log ERROR "poison message topic=\${topic} offset=\${offset} moved to DLQ"
    echo "  payload: {\\"order_id\\": \\"ord_\${offset}\\", \\"error\\": \\"schema_validation_failed\\", \\"field\\": \\"total_cents\\"}"
  fi
  sleep $((1 * PACE))`,
    }),
  },
  {
    key: 'dbsync', from: 'db-sync',
    make: (r) => ({
      desc: 'periodic sync runs, slow-run WARN, retry-storm ERROR',
      head: `TABLES=(users orders products sessions audit_log billing_events)`,
      body: `  table="\${TABLES[$RANDOM % \${#TABLES[@]}]}"
  log INFO "sync run=\${i} table=\${table} starting"
  log INFO "sync run=\${i} table=\${table} rows=$(rand_between 500 10000) duration_ms=$(rand_between 200 2000) status=ok"
  if [ $((i % ${vary(r, 5, 3)})) -eq 0 ]; then log WARN "sync run=\${i} table=\${table} duration_ms=$(rand_between 3000 7000) slow_threshold_ms=3000"; fi
  if [ $((i % ${vary(r, 9, 4)})) -eq 0 ]; then
    log ERROR "sync run=\${i} table=\${table} failed after 3 retries"
    emit_stack "sync.ts:204 (commitBatch)" "sync.ts:88 (run)"
    echo "Caused by: deadlock detected (pg error 40P01)"
  fi
  sleep $((10 * PACE))`,
    }),
  },
  {
    key: 'filewatcher', from: 'file-watcher',
    make: (r) => ({
      desc: 'irregular filesystem events, WARN on unexpected removal',
      head: `EVENTS=(created modified deleted renamed)
PATHS=(/data/incoming/report.csv /data/incoming/upload.zip /var/spool/jobs/job.json /data/incoming/export.tsv)`,
      body: `  if [ $(rand_between 0 19) -eq 0 ]; then sleep $(( $(rand_between 5 25) * PACE )); else sleep $((1 * PACE)); fi
  event="\${EVENTS[$RANDOM % \${#EVENTS[@]}]}"
  path="\${PATHS[$RANDOM % \${#PATHS[@]}]}"
  log INFO "fs_event=\${event} path=\${path} size_bytes=$(rand_between 128 5000000)"
  if [ "$event" = "deleted" ] && [ $(rand_between 0 4) -eq 0 ]; then log WARN "watched path removed unexpectedly path=\${path}"; fi`,
    }),
  },
  {
    key: 'replication', from: 'replication-agent',
    make: (r) => ({
      desc: 'bursty catch-up: quiet, then a WAL-apply burst on high lag',
      head: ``,
      body: `  lag=$(rand_between 0 15000)
  if [ "$lag" -gt 8000 ]; then
    log WARN "replication lag high lag_ms=\${lag}, catching up"
    for _ in $(seq 1 $(rand_between 3 9)); do log INFO "applied wal segment=$(rand_between 100000 999999) bytes=$(rand_between 1000 500000)"; done
    log INFO "replication caught up lag_ms=$(rand_between 0 200)"
  else
    log INFO "replication idle lag_ms=\${lag}"
  fi
  sleep $(( $(rand_between 3 20) * PACE ))`,
    }),
  },
  {
    key: 'metrics', from: 'metrics-reporter',
    make: () => ({
      desc: 'clean fixed-tick metrics, no error path (quiet control service)',
      head: ``,
      body: `  log INFO "reported metrics cpu_pct=$(rand_between 5 60) mem_mb=$(rand_between 200 4000) disk_free_pct=$(rand_between 20 90)"
  sleep $((15 * PACE))`,
    }),
  },
  {
    key: 'auth', from: 'auth-token-refresher',
    make: (r) => ({
      desc: 'token refresh tick, rare fatal exit (systemd Restart=always)',
      head: `PROVIDERS=(okta auth0 cognito keycloak)`,
      body: `  log INFO "refreshed token provider=\${PROVIDERS[$RANDOM % \${#PROVIDERS[@]}]} expires_in_s=3600"
  if [ $((i % ${vary(r, 25, 10)})) -eq 0 ]; then log ERROR "token refresh fatal: provider unreachable, exiting"; exit 1; fi
  sleep $((30 * PACE))`,
    }),
  },
  {
    key: 'cron', from: 'cron-batch-report',
    make: () => ({
      desc: 'batch report run once per interval (loop form of the timer oneshot)',
      head: ``,
      body: `  rows=$(rand_between 1000 50000)
  log INFO "batch-report starting run=\${i}"
  log INFO "batch-report scanned rows=\${rows}"
  if [ $(rand_between 0 9) -lt 8 ]; then log INFO "batch-report wrote report.csv rows=\${rows} duration_ms=$(rand_between 300 4000)"; else log INFO "batch-report no new rows, skipping write"; fi
  log INFO "batch-report done"
  sleep $((60 * PACE))`,
    }),
  },
]

function serviceScript(name, a) {
  return `#!/usr/bin/env bash
# ${name}.sh — GENERATED by generate-fleet.mjs (archetype: ${a.key})
# ${a.desc}
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"
on_shutdown ${name}

# volume knob: RG_PACE multiplies every sleep (RG_PACE=3 → ~1/3 the log rate)
PACE="\${RG_PACE:-1}"
${a.head ? a.head + '\n' : ''}
i=0
while true; do
  i=$((i + 1))
${a.body}
done
`
}

function unitFile(name, a) {
  return `[Unit]
Description=rg-${name} (GENERATED fake service, archetype ${a.key}, emits to journald)
After=network.target

[Service]
Type=simple
# optional fleet-wide volume knob: put RG_PACE=3 in this file to slow all 100
EnvironmentFile=-/etc/rg-fleet.env
ExecStart=/usr/local/bin/rg-${name}.sh
Restart=always
RestartSec=2

StandardOutput=journal
StandardError=journal
SyslogIdentifier=rg-${name}

[Install]
WantedBy=multi-user.target
`
}

// ── clean out the previous fleet (keep lib/) ──────────────────────────────────
for (const f of readdirSync(SERVICES)) {
  if (f.endsWith('.sh')) rmSync(join(SERVICES, f))
}
if (existsSync(UNITS)) {
  for (const f of readdirSync(UNITS)) {
    if (f.endsWith('.service') || f.endsWith('.timer')) rmSync(join(UNITS, f))
  }
} else mkdirSync(UNITS)

// ── generate ──────────────────────────────────────────────────────────────────
const unitNames = []
for (let idx = 1; idx <= COUNT; idx++) {
  const arche = ARCHETYPES[(idx - 1) % ARCHETYPES.length]
  const a = arche.make(rng(idx * 2654435761))
  a.key = arche.key
  const name = `svc-${String(idx).padStart(3, '0')}-${arche.key}`
  writeFileSync(join(SERVICES, `${name}.sh`), serviceScript(name, a), { mode: 0o755 })
  writeFileSync(join(UNITS, `rg-${name}.service`), unitFile(name, a))
  unitNames.push(`rg-${name}.service`)
}

// ── rewrite the collector's journald units: list ─────────────────────────────
const yaml = readFileSync(OTEL, 'utf8')
const list = unitNames.map(u => `      - ${u}`).join('\n')
const unitsRe = /(\n {4}units:\n)([\s\S]*?)(\n {4}start_at:)/
if (!unitsRe.test(yaml)) console.error('WARNING: could not find otel units: block — check otelcol-rocketgraph.yaml')
writeFileSync(OTEL, yaml.replace(unitsRe, `$1${list}$3`))

// ── summary ───────────────────────────────────────────────────────────────────
const perArche = {}
for (let idx = 1; idx <= COUNT; idx++) { const k = ARCHETYPES[(idx - 1) % ARCHETYPES.length].key; perArche[k] = (perArche[k] || 0) + 1 }
console.log(`generated ${COUNT} services (${Object.entries(perArche).map(([k, n]) => `${k}:${n}`).join(', ')})`)
console.log(`  services/  : ${COUNT} *.sh`)
console.log(`  units/     : ${COUNT} rg-*.service`)
console.log(`  otel units : ${unitNames.length} entries rewritten in otel/otelcol-rocketgraph.yaml`)
console.log(`\nInstall (in the systemd Docker container): ./install-services.sh && ./install-collector.sh`)
console.log(`Volume knob: set RG_PACE=3 (or higher) in the service env to reduce log rate.`)

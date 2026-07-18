#!/usr/bin/env node
// generate-fleet.mjs
// Generate a fleet of realistic microservices that log to journald
// (bash -> stdout -> journald -> otelcol -> Rocketgraph OTLP). Writes
// services/<name>.sh + units/rg-<name>.service for each.
//
// Design:
//   - Real service names from a curated catalog (checkout-api, email-worker,
//     order-events-consumer, …). Past the catalog size, names get a replica
//     index (checkout-api-2, checkout-api-3) — i.e. horizontally scaled copies.
//   - Steady state is HEALTHY: INFO/DEBUG traffic that reads like production
//     access logs / job records / consumer offsets. No error is emitted on a
//     fixed cadence.
//   - Incidents are injected at random, wall-clock-spaced intervals by the
//     shared incident scheduler (services/lib/common.sh). Each incident is a
//     correlated escalation (onset -> failures + traceback -> recovery), picked
//     at random from the ones plausible for that service's role.
//
//   node generate-fleet.mjs [--count 1000]
//
// Runtime knobs (read by every generated unit via /etc/rg-fleet.env):
//   RG_PACE                multiplies steady-state sleeps (higher = quieter). Default 1.
//   RG_INCIDENTS           0/off/false -> steady-state only, never inject incidents. Default 1.
//                          Use this rather than a huge MAX_GAP, which cannot disable them.
//   RG_INCIDENT_MIN_GAP    min seconds between incidents per service. Default 5400 (1.5h).
//   RG_INCIDENT_MAX_GAP    max seconds between incidents per service. Default 21600 (6h).

import { writeFileSync, readdirSync, rmSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVICES = join(HERE, 'services')
const UNITS = join(HERE, 'units')
const OTEL = join(HERE, 'otel', 'otelcol-rocketgraph.yaml')

const argv = process.argv.slice(2)
const argOf = (flag, def) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : def }
const COUNT = Math.max(1, parseInt(argOf('--count', '1000'), 10))

// ── archetypes: steady-state behavior + the incidents each can suffer ─────────
// `head` runs once (declares arrays); `body` runs inside the while-loop and ends
// with its own PACE-scaled sleep. `incidents` lists common.sh functions (with
// optional args) picked at random by run_incident().
const ARCHETYPES = {
  api: {
    role: 'HTTP API service',
    head: `METHODS=(GET GET GET GET GET POST POST PUT PATCH DELETE)
PATHS=(/v1/checkout /v1/checkout/session /v1/orders /v1/orders/{id} /v1/cart /v1/cart/items /healthz /v1/users/me /v1/catalog/search)
IPS=(10.4.1.7 10.4.1.42 10.4.2.18 10.4.3.5 172.20.0.9 10.4.2.77)
UAS=("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)" "okhttp/4.12.0" "RocketShop-Android/8.2.1" "Go-http-client/2.0" "python-requests/2.32")`,
    body: `  method="\${METHODS[$RANDOM % \${#METHODS[@]}]}"
  path="\${PATHS[$RANDOM % \${#PATHS[@]}]}"
  ip="\${IPS[$RANDOM % \${#IPS[@]}]}"
  ua="\${UAS[$RANDOM % \${#UAS[@]}]}"
  dur=$(rand_between 3 240)
  r=$(rand_between 0 999)
  if   [ $r -lt 890 ]; then status=200
  elif [ $r -lt 930 ]; then status=204
  elif [ $r -lt 960 ]; then status=304
  elif [ $r -lt 985 ]; then status=201
  elif [ $r -lt 994 ]; then status=404
  else                    status=400
  fi
  log INFO "event=http.access method=$method path=$path status=$status duration_ms=$dur client_ip=$ip request_id=$(req_id) trace_id=$(trace_id) user_agent=\\"$ua\\""
  [ $((RANDOM % 60)) -eq 0 ] && log WARN "event=http.slow_request method=$method path=$path duration_ms=$(rand_between 800 1500) request_id=$(req_id)"
  sleep $(pace_sleep 1)`,
    incidents: [`incident_upstream_timeout payments-gateway`, `incident_db_pool`, `incident_ratelimit stripe-api`, `incident_cert_expiry internal-mtls`],
  },
  worker: {
    role: 'background job worker',
    head: `QUEUES=(email.send push.notify thumbnail.generate report.export webhook.deliver invoice.render)`,
    body: `  q="\${QUEUES[$RANDOM % \${#QUEUES[@]}]}"
  log INFO "event=job.completed queue=$q job_id=$(req_id) duration_ms=$(rand_between 12 340) attempts=1"
  [ $((RANDOM % 45)) -eq 0 ] && log WARN "event=job.retry queue=$q job_id=$(req_id) attempt=2 reason=transient"
  sleep $(pace_sleep 2)`,
    incidents: [`incident_db_pool`, `incident_oom`, `incident_upstream_timeout notification-gateway`],
  },
  cache: {
    role: 'cache manager',
    head: `KEYS=(catalog:v3 pricing:rules session:index feature:flags geo:regions inventory:levels)`,
    body: `  key="\${KEYS[$RANDOM % \${#KEYS[@]}]}"
  log DEBUG "event=cache.refresh key=$key hit_ratio=0.$(rand_between 80 99) ttl_s=$(rand_between 30 300) entries=$(rand_between 5000 90000)"
  sleep $(pace_sleep 1)`,
    incidents: [`incident_cache_stampede catalog:v3`, `incident_upstream_timeout redis-primary`],
  },
  consumer: {
    role: 'event stream consumer',
    head: `TOPICS=(orders.created orders.paid payments.captured shipments.dispatched inventory.adjusted)`,
    body: `  topic="\${TOPICS[$RANDOM % \${#TOPICS[@]}]}"
  log INFO "event=message.processed topic=$topic partition=$((RANDOM % 6)) offset=$(rand_between 1000000 9999999) lag=$(rand_between 0 40) trace_id=$(trace_id)"
  sleep $(pace_sleep 1)`,
    incidents: [`incident_kafka_rebalance orders.created`, `incident_deadlock`, `incident_oom`],
  },
  dbsync: {
    role: 'data sync / ETL job',
    head: `TABLES=(users orders order_items products inventory ledger_entries)`,
    body: `  t="\${TABLES[$RANDOM % \${#TABLES[@]}]}"
  log INFO "event=sync.run table=$t rows=$(rand_between 200 12000) duration_ms=$(rand_between 120 1800) status=ok"
  sleep $(pace_sleep 10)`,
    incidents: [`incident_deadlock`, `incident_db_pool`, `incident_disk_pressure`],
  },
  filewatcher: {
    role: 'ingestion / file processor',
    head: `EVENTS=(created modified)
PATHS=(/srv/ingest/orders.csv /srv/ingest/catalog.ndjson /srv/uploads/media.zip /srv/ingest/pricing.tsv)`,
    body: `  event="\${EVENTS[$RANDOM % \${#EVENTS[@]}]}"
  path="\${PATHS[$RANDOM % \${#PATHS[@]}]}"
  log INFO "event=fs.$event path=$path size_bytes=$(rand_between 512 8000000)"
  sleep $(pace_sleep 3)`,
    incidents: [`incident_disk_pressure`],
  },
  replication: {
    role: 'database replication agent',
    head: ``,
    body: `  log INFO "event=replication.status role=replica lag_ms=$(rand_between 0 800) applied_lsn=$(printf '%X/%X' $(rand_between 10 99) $(rand_between 100000 999999))"
  sleep $(pace_sleep 5)`,
    incidents: [`incident_replication_lag`],
  },
  metrics: {
    role: 'host telemetry reporter',
    head: ``,
    body: `  log INFO "event=host.metrics cpu_pct=$(rand_between 4 55) mem_pct=$(rand_between 30 78) disk_pct=$(rand_between 35 72) load1=$(rand_between 0 4).$(rand_between 10 99)"
  sleep $(pace_sleep 15)`,
    incidents: [`incident_disk_pressure`],
  },
  auth: {
    role: 'authentication service',
    head: `PROVIDERS=(okta auth0 cognito google-workspace)`,
    body: `  log INFO "event=token.refresh provider=\${PROVIDERS[$RANDOM % \${#PROVIDERS[@]}]} subject=usr_$(rand_between 10000 99999) expires_in_s=3600 trace_id=$(trace_id)"
  sleep $(pace_sleep 30)`,
    incidents: [`incident_cert_expiry sso-idp`, `incident_ratelimit okta-api`, `incident_upstream_timeout okta-api`],
  },
  cron: {
    role: 'scheduled batch job',
    head: ``,
    body: `  rid=$(req_id)
  log INFO "event=batch.start job=$SERVICE run_id=$rid"
  log INFO "event=batch.progress run_id=$rid scanned=$(rand_between 1000 80000) written=$(rand_between 500 40000)"
  log INFO "event=batch.done run_id=$rid duration_ms=$(rand_between 400 6000) status=success"
  sleep $(pace_sleep 60)`,
    incidents: [`incident_disk_pressure`, `incident_db_pool`, `incident_deadlock`],
  },
}

// ── curated catalog of real service names (base set) ──────────────────────────
// Cycled with a replica index for counts beyond its length (e.g. checkout-api-2).
const CATALOG = [
  ['checkout-api', 'api'], ['payments-api', 'api'], ['orders-api', 'api'], ['users-api', 'api'],
  ['catalog-api', 'api'], ['cart-api', 'api'], ['search-api', 'api'], ['pricing-api', 'api'],
  ['shipping-api', 'api'], ['inventory-api', 'api'], ['reviews-api', 'api'], ['recommendations-api', 'api'],
  ['email-worker', 'worker'], ['notification-worker', 'worker'], ['thumbnail-worker', 'worker'],
  ['export-worker', 'worker'], ['webhook-worker', 'worker'], ['invoice-worker', 'worker'],
  ['catalog-cache', 'cache'], ['session-cache', 'cache'], ['pricing-cache', 'cache'], ['feature-flag-cache', 'cache'],
  ['order-events-consumer', 'consumer'], ['payment-events-consumer', 'consumer'], ['inventory-events-consumer', 'consumer'],
  ['shipment-events-consumer', 'consumer'], ['audit-events-consumer', 'consumer'],
  ['analytics-sync', 'dbsync'], ['warehouse-sync', 'dbsync'], ['crm-sync', 'dbsync'], ['search-indexer', 'dbsync'],
  ['upload-processor', 'filewatcher'], ['import-processor', 'filewatcher'], ['media-ingest', 'filewatcher'],
  ['postgres-replica-agent', 'replication'], ['redis-replica-agent', 'replication'],
  ['metrics-agent', 'metrics'], ['healthcheck-reporter', 'metrics'],
  ['auth-service', 'auth'], ['token-refresher', 'auth'], ['sso-gateway', 'auth'],
  ['billing-batch', 'cron'], ['report-builder', 'cron'], ['cleanup-job', 'cron'], ['backup-agent', 'cron'],
  ['ledger-reconciler', 'cron'], ['fraud-scorer', 'worker'],
]

function instanceOf(i) {
  const [base, key] = CATALOG[i % CATALOG.length]
  const cycle = Math.floor(i / CATALOG.length)
  const name = cycle === 0 ? base : `${base}-${cycle + 1}`   // checkout-api, checkout-api-2, …
  return { name, key }
}

function runIncidentFn(a) {
  const inc = a.incidents
  if (inc.length === 1) return `run_incident() { ${inc[0]}; }`
  const arms = inc.map((call, idx) => `    ${idx + 1}) ${call} ;;`).join('\n')
  return `run_incident() {
  case $(rand_between 1 ${inc.length}) in
${arms}
  esac
}`
}

function serviceScript(name, a) {
  const ver = `2.${(name.length % 20) + 1}.${name.length % 7}`   // stable per service
  return `#!/usr/bin/env bash
# ${name} — ${a.role}. Healthy steady-state traffic to journald; incidents are
# injected at random, well-spaced intervals by the shared scheduler.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

SERVICE="${name}"
VERSION="${ver}"
PACE="\${RG_PACE:-1}"

on_shutdown "$SERVICE"
${runIncidentFn(a)}

log INFO "event=process.start service=$SERVICE version=$VERSION pid=$$ host=$(hostname)"
log INFO "event=health.ready service=$SERVICE checks=ok"
incident_init
${a.head ? a.head + '\n' : ''}
while true; do
${a.body}
  incident_tick
done
`
}

function unitFile(name, a) {
  return `[Unit]
Description=${name} — ${a.role}
After=network.target

[Service]
Type=simple
# fleet-wide runtime knobs (volume + incident spacing) live here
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
for (let i = 0; i < COUNT; i++) {
  const { name, key } = instanceOf(i)
  const a = ARCHETYPES[key]
  writeFileSync(join(SERVICES, `${name}.sh`), serviceScript(name, a), { mode: 0o755 })
  writeFileSync(join(UNITS, `rg-${name}.service`), unitFile(name, a))
  unitNames.push(`rg-${name}.service`)
}

// ── rewrite the (Docker-path) collector's explicit units: list to match ───────
// The bare-metal EC2 config auto-discovers rg-* units and needs no list; this
// keeps the Docker validation config in sync.
if (existsSync(OTEL)) {
  const yaml = readFileSync(OTEL, 'utf8')
  const list = unitNames.map(u => `      - ${u}`).join('\n')
  const unitsRe = /(\n {4}units:\n)([\s\S]*?)(\n {4}start_at:)/
  if (unitsRe.test(yaml)) {
    writeFileSync(OTEL, yaml.replace(unitsRe, `$1${list}$3`))
  } else {
    console.error('WARNING: could not find otel units: block in', OTEL)
  }
}

// ── summary ───────────────────────────────────────────────────────────────────
const perKey = {}
for (let i = 0; i < COUNT; i++) { const { key } = instanceOf(i); perKey[key] = (perKey[key] || 0) + 1 }
console.log(`generated ${COUNT} services (${Object.entries(perKey).map(([k, n]) => `${k}:${n}`).join(', ')})`)
console.log(`  services/ : ${COUNT} *.sh   units/ : ${COUNT} rg-*.service`)
console.log(`Steady state is healthy; incidents fire every ~1.5h–6h per service (RG_INCIDENT_MIN_GAP/MAX_GAP).`)
console.log(`Volume knob: RG_PACE (higher = quieter).`)

// push-agent.mjs — live fleet simulator for Rocketgraph (no systemd, no otelcol).
//
// Pushes a realistic microservice fleet's logs straight to the Rocketgraph
// OTLP/HTTP ingress as JSON — the same wire format otelcol-contrib emits, so
// everything lands in the same Loki the dashboard reads. Steady state is
// HEALTHY; incidents fire at random, well-spaced intervals (or on demand) as
// correlated error bursts the Anomalies tab detects on the fly.
//
// Modes:
//   node agents/push-agent.mjs --tail                 steady state + random incidents (auto-backfills a baseline)
//   node agents/push-agent.mjs --tail --noise         + continuous SMALL INJURIES (stray 500s, retries,
//                                                       self-healing blips) that must NOT open an incident —
//                                                       the honest backdrop for "the timeline stays quiet"
//   node agents/push-agent.mjs --tail --incident oom  fire one incident immediately, then continue
//   node agents/push-agent.mjs --backfill 30          one-shot: 30 min of healthy history, then exit
//   node agents/push-agent.mjs --dry-run --tail       print what would be sent, send nothing
//
// Fire an incident ON DEMAND while --tail is running (to watch the dashboard react):
//   touch /tmp/rg-fire-incident            (path overridable via RG_TRIGGER)
//
// Env:  ROCKETGRAPH_API_KEY   (required)  rg_live_... ingestion key
//
//       ⚠ This key decides WHICH ACCOUNT the logs land in, and the dashboard's
//         PATROL detector reads the account named by ITS OWN token — the
//         dashboard's ANOMALY_LOKI_TOKEN (falling back to its ROCKETGRAPH_API_KEY).
//         Those two are NOT the same key in dashboard-on-prem/.env.local. Push
//         with the wrong one and everything looks healthy: the simulator reports
//         "pushed N records" and 200s, the dashboard just never sees a thing,
//         because the logs are sitting in another tenant. If incidents fire but
//         never surface, check this FIRST:
//           grep -E 'ANOMALY_LOKI_TOKEN|ROCKETGRAPH_API_KEY' ../dashboard-on-prem/.env.local
//         and push with whichever one PATROL reads.
//       RG_INGRESS            (optional)  default https://ingress.us-east-2.rocketgraph.app
//       RG_ENV                (optional)  deployment.environment, default production
//       RG_SOURCE             (optional)  origin label added as an attribute
//       RG_INCIDENT_MIN_GAP   (optional)  seconds; min gap between incidents (default 360 = 6m)
//       RG_INCIDENT_MAX_GAP   (optional)  seconds; max gap between incidents (default 900 = 15m)
//       RG_TRIGGER            (optional)  on-demand incident trigger file (default /tmp/rg-fire-incident)
//       RG_NO_BACKFILL=1      (optional)  skip the startup baseline backfill

import { existsSync, unlinkSync, readFileSync } from 'node:fs'

const API_KEY = process.env.ROCKETGRAPH_API_KEY
const INGRESS = (process.env.RG_INGRESS || 'https://ingress.us-east-2.rocketgraph.app').replace(/\/+$/, '')
const RG_ENV = process.env.RG_ENV || 'production'
const RG_SOURCE = process.env.RG_SOURCE || ''
const TRIGGER = process.env.RG_TRIGGER || '/tmp/rg-fire-incident'
const MIN_GAP_S = Math.max(30, parseInt(process.env.RG_INCIDENT_MIN_GAP || '360', 10))
const MAX_GAP_S = Math.max(MIN_GAP_S, parseInt(process.env.RG_INCIDENT_MAX_GAP || '900', 10))

const DRY = process.argv.includes('--dry-run')
const TAIL = process.argv.includes('--tail')
const NOISE = process.argv.includes('--noise')
const NO_BACKFILL = process.argv.includes('--no-backfill') || process.env.RG_NO_BACKFILL === '1'
const backfillIdx = process.argv.indexOf('--backfill')
const BACKFILL_MIN = backfillIdx > -1 ? Math.min(60, parseInt(process.argv[backfillIdx + 1], 10) || 30) : 0
const incidentArgIdx = process.argv.indexOf('--incident')
const INCIDENT_ARG = incidentArgIdx > -1 ? process.argv[incidentArgIdx + 1] : null

const TICK_S = 15                 // push cadence in --tail
const INCIDENT_SPREAD_S = 75      // an incident's lines unfold over ~this long

if (!API_KEY && !DRY) {
  console.error('ROCKETGRAPH_API_KEY is required (or use --dry-run)')
  process.exit(1)
}

// ── randomness ───────────────────────────────────────────────────────────────
const rand = () => Math.random()
const int = (a, b) => a + Math.floor(rand() * (b - a + 1))
const pick = (xs) => xs[Math.floor(rand() * xs.length)]
const hex = (n) => Array.from({ length: n }, () => '0123456789abcdef'[int(0, 15)]).join('')
const reqId = () => `req_${hex(12)}`
const traceId = () => hex(32)

// ── the fleet: real service names, healthy steady-state generators ────────────
// `rates` are logs/min per level in steady state. Errors come from incidents,
// not steady state, so error rate is ~0 here. `incidents` lists which incident
// scenarios this service can suffer.
const SERVICES = [
  { name: 'checkout-api', host: 'app-01', type: 'api', rates: { info: 7, warn: 0.15, debug: 0 },
    info: () => { const m = pick(['GET','GET','POST','PUT']); const p = pick(['/v1/checkout','/v1/checkout/session','/v1/cart','/healthz','/v1/orders']); const s = pick([200,200,200,201,204,304]); return `event=http.access method=${m} path=${p} status=${s} duration_ms=${int(4,240)} client_ip=10.4.${int(1,3)}.${int(2,250)} request_id=${reqId()} trace_id=${traceId()}` },
    warn: () => `event=http.slow_request method=POST path=/v1/checkout duration_ms=${int(800,1500)} request_id=${reqId()}`,
    incidents: ['upstream_timeout', 'db_pool', 'ratelimit'] },
  { name: 'payments-api', host: 'app-02', type: 'api', rates: { info: 5, warn: 0.1, debug: 0 },
    info: () => `event=http.access method=POST path=/v1/charges status=${pick([200,200,201,402])} duration_ms=${int(20,380)} amount_cents=${int(500,90000)} request_id=${reqId()} trace_id=${traceId()}`,
    warn: () => `event=upstream.latency upstream=stripe-api p99_ms=${int(700,1400)}`,
    incidents: ['upstream_timeout', 'ratelimit', 'cert_expiry'] },
  { name: 'orders-api', host: 'app-03', type: 'api', rates: { info: 5, warn: 0.1, debug: 0 },
    info: () => `event=http.access method=${pick(['GET','GET','POST'])} path=${pick(['/v1/orders','/v1/orders/{id}'])} status=${pick([200,200,201,404])} duration_ms=${int(6,220)} request_id=${reqId()} trace_id=${traceId()}`,
    warn: () => `event=http.slow_request path=/v1/orders duration_ms=${int(800,1600)} request_id=${reqId()}`,
    incidents: ['db_pool', 'upstream_timeout'] },
  { name: 'order-events-consumer', host: 'worker-01', type: 'consumer', rates: { info: 6, warn: 0, debug: 0 },
    info: () => `event=message.processed topic=${pick(['orders.created','orders.paid','payments.captured'])} partition=${int(0,5)} offset=${int(1000000,9999999)} lag=${int(0,40)} trace_id=${traceId()}`,
    incidents: ['kafka_rebalance', 'deadlock', 'oom'] },
  { name: 'payment-events-consumer', host: 'worker-02', type: 'consumer', rates: { info: 4, warn: 0, debug: 0 },
    info: () => `event=message.processed topic=${pick(['payments.captured','payments.refunded'])} partition=${int(0,3)} offset=${int(1000000,9999999)} lag=${int(0,30)} trace_id=${traceId()}`,
    incidents: ['kafka_rebalance', 'deadlock'] },
  { name: 'email-worker', host: 'worker-03', type: 'worker', rates: { info: 3, warn: 0.1, debug: 0 },
    info: () => `event=job.completed queue=${pick(['email.send','push.notify','invoice.render'])} job_id=${reqId()} duration_ms=${int(12,340)} attempts=1`,
    warn: () => `event=job.retry queue=email.send job_id=${reqId()} attempt=2 reason=transient`,
    incidents: ['upstream_timeout', 'oom'] },
  { name: 'catalog-cache', host: 'cache-01', type: 'cache', rates: { info: 0, warn: 0, debug: 5 },
    debug: () => `event=cache.refresh key=${pick(['catalog:v3','pricing:rules','feature:flags'])} hit_ratio=0.${int(80,99)} ttl_s=${int(30,300)} entries=${int(5000,90000)}`,
    incidents: ['cache_stampede'] },
  { name: 'auth-service', host: 'auth-01', type: 'auth', rates: { info: 2, warn: 0, debug: 0 },
    info: () => `event=token.refresh provider=${pick(['okta','auth0','cognito'])} subject=usr_${int(10000,99999)} expires_in_s=3600 trace_id=${traceId()}`,
    incidents: ['cert_expiry', 'ratelimit', 'upstream_timeout'] },
  { name: 'analytics-sync', host: 'data-01', type: 'dbsync', rates: { info: 0.8, warn: 0, debug: 0 },
    info: () => `event=sync.run table=${pick(['orders','users','ledger_entries'])} rows=${int(200,12000)} duration_ms=${int(120,1800)} status=ok`,
    incidents: ['deadlock', 'db_pool', 'disk_pressure'] },
  { name: 'postgres-replica-agent', host: 'db-02', type: 'replication', rates: { info: 1.2, warn: 0, debug: 0 },
    info: () => `event=replication.status role=replica lag_ms=${int(0,800)} applied_lsn=${int(10,99).toString(16)}/${int(100000,999999).toString(16).toUpperCase()}`,
    incidents: ['replication_lag'] },
]

// ── incident library: each returns an ARRAY of {level, message} lines ─────────
// mirrors services/lib/common.sh — correlated onset → failures (+traceback) →
// recovery. The caller stamps them onto the firing service and spreads their
// timestamps over ~INCIDENT_SPREAD_S so the burst unfolds believably.
const INCIDENTS = {
  db_pool: () => {
    const out = [{ level: 'warn', message: `event=db.pool.saturation pool=primary in_use=48 max=50 waiters=${int(6,30)}` }]
    for (let k = 0; k < int(5, 10); k++) out.push({ level: 'error', message: `event=db.query.failed error="timeout acquiring connection from pool after 5000ms" pool=primary request_id=${reqId()}` })
    out.push({ level: 'error', message: `Caused by: SQLSTATE[08006] connection limit exceeded for role app_rw` })
    out.push({ level: 'info', message: `event=db.pool.recovered pool=primary in_use=${int(10,28)} max=50` })
    return out
  },
  upstream_timeout: (up = 'payments-gateway') => {
    const out = [{ level: 'warn', message: `event=upstream.latency upstream=${up} p99_ms=${int(2500,4000)} threshold_ms=1500` }]
    for (let k = 0; k < int(4, 9); k++) out.push({ level: 'error', message: `event=upstream.request.failed upstream=${up} error="ETIMEDOUT after 3000ms" endpoint="POST /charge" request_id=${reqId()}` })
    out.push({ level: 'warn', message: `event=circuit.open upstream=${up} cooldown_s=30` })
    out.push({ level: 'info', message: `event=circuit.close upstream=${up} recovered_after_s=${int(20,45)}` })
    return out
  },
  ratelimit: (up = 'stripe-api') => {
    const out = [{ level: 'warn', message: `event=upstream.ratelimited upstream=${up} retry_after_s=${int(1,5)}` }]
    for (let k = 0; k < int(5, 11); k++) out.push({ level: 'error', message: `event=upstream.request.failed upstream=${up} status=429 error="rate_limit_exceeded" request_id=${reqId()}` })
    out.push({ level: 'info', message: `event=upstream.recovered upstream=${up}` })
    return out
  },
  oom: () => ([
    { level: 'warn', message: `event=memory.pressure rss_mb=${int(1700,1950)} limit_mb=2048 gc_pause_ms=${int(200,900)}` },
    { level: 'error', message: `event=oom.imminent rss_mb=${int(1980,2040)} limit_mb=2048` },
    { level: 'error', message: `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory` },
    { level: 'error', message: `event=process.exit code=137 reason=OOMKilled` },
    { level: 'info', message: `event=process.start pid=${int(2000,9000)} version=2.14.3` },
    { level: 'info', message: `event=health.ready checks=ok` },
  ]),
  deadlock: () => {
    const out = [
      { level: 'error', message: `event=db.deadlock detected=true victim=txn_${hex(8)} table=orders` },
      { level: 'error', message: `Caused by: SQLSTATE[40P01] deadlock detected` },
    ]
    for (let k = 1; k <= int(2, 5); k++) out.push({ level: 'warn', message: `event=db.txn.retry attempt=${k} backoff_ms=${int(50,400)}` })
    out.push({ level: 'info', message: `event=db.txn.committed after_retries=${int(2,5)}` })
    return out
  },
  disk_pressure: () => ([
    { level: 'warn', message: `event=disk.usage.high mount=/srv used_pct=${int(86,94)} inodes_pct=${int(60,80)}` },
    { level: 'error', message: `event=write.failed path=/srv/ingest/tmp-${hex(8)} error="ENOSPC: no space left on device"` },
    { level: 'info', message: `event=gc.reclaimed removed_files=${int(40,300)} freed_mb=${int(200,3000)}` },
    { level: 'info', message: `event=disk.usage.normal mount=/srv used_pct=${int(60,74)}` },
  ]),
  kafka_rebalance: (topic = 'orders.created') => {
    const out = [
      { level: 'warn', message: `event=consumer.lag.rising topic=${topic} lag=${int(5000,40000)}` },
      { level: 'warn', message: `event=consumer.group.rebalance state=PREPARING generation=${int(40,90)}` },
    ]
    for (let k = 0; k < int(2, 5); k++) out.push({ level: 'error', message: `event=commit.failed topic=${topic} error="RebalanceInProgress" partition=${int(0,5)}` })
    out.push({ level: 'info', message: `event=consumer.group.rebalance state=STABLE members=${int(3,8)}` })
    out.push({ level: 'info', message: `event=consumer.lag.recovered topic=${topic} lag=${int(0,120)}` })
    return out
  },
  cache_stampede: (key = 'catalog:v3') => {
    const out = [{ level: 'warn', message: `event=cache.stampede key=${key} concurrent_rebuilds=${int(40,200)}` }]
    for (let k = 0; k < int(3, 7); k++) out.push({ level: 'error', message: `event=cache.rebuild.failed key=${key} error="backend timeout" source=postgres` })
    out.push({ level: 'info', message: `event=cache.rebuilt key=${key} duration_ms=${int(800,4000)} entries=${int(10000,90000)}` })
    return out
  },
  cert_expiry: (peer = 'internal-mtls') => {
    const out = [{ level: 'error', message: `event=tls.handshake.failed peer=${peer} error="x509: certificate has expired or is not yet valid"` }]
    for (let k = 0; k < int(2, 6); k++) out.push({ level: 'error', message: `event=auth.upstream.unreachable peer=${peer} request_id=${reqId()}` })
    out.push({ level: 'warn', message: `event=cert.rotation.triggered peer=${peer}` })
    out.push({ level: 'info', message: `event=cert.rotated peer=${peer}` })
    return out
  },
  replication_lag: () => {
    const out = [{ level: 'warn', message: `event=replication.lag.high role=replica lag_ms=${int(8000,45000)}` }]
    for (let k = 0; k < int(3, 9); k++) out.push({ level: 'info', message: `event=wal.apply segment=${int(10,99).toString(16)}/${int(100000,999999).toString(16).toUpperCase()} bytes=${int(1000,500000)}` })
    out.push({ level: 'info', message: `event=replication.caught_up lag_ms=${int(0,250)}` })
    return out
  },
  // Fleet-wide: the PRIMARY database is OOM-killed and failover stalls, so many
  // services emit the SAME error pattern at once. One template, huge blast radius
  // → the dramatic shared-dependency root cause.
  db_primary_down: () => {
    const host = `pg-primary-${int(0,2)}`
    const hint = `primary postmaster OOM-killed at 03:14 UTC; failover to pg-replica-1 stalled (WAL replay lag)`
    const services = ['checkout-api', 'orders-api', 'payments-api', 'order-events-consumer', 'analytics-sync', 'auth-service']
    const out = []
    for (const s of services) {
      for (let k = 0; k < int(2, 4); k++) {
        out.push({ service: s, level: 'error', message: `event=db.connection.failed host=${host} error="connection refused" pool=primary hint="${hint}"` })
      }
    }
    return out
  },

  // ── Fleet-wide: the nightly ledger backfill starves the shared primary pool ──
  //
  // The shape that makes this worth watching: SIX services, each on a DIFFERENT
  // database driver, so the raw error lines read completely differently —
  // Hikari's "Connection is not available", SQLAlchemy's "QueuePool limit of
  // size 50", pgx's "context deadline exceeded", and so on. All the variance
  // lives inside quoted strings and numbers, which masking reduces to "<s>" and
  // <n> — so six dialects collapse to ONE template. Six services, one pattern.
  //
  // Nothing in the error lines names a cause: every one of them is a victim
  // reporting it could not get a connection. The cause is only inferable from
  // the pool-checkout lines analytics-sync emits at INFO alongside them — a
  // routine, non-erroring, entirely healthy-looking batch job holding 44 of 50
  // connections for ~10 minutes at a time. It is quiet because it is working.
  //
  // The reason it turned harmful is visible only as numbers: window_days=90
  // (it ran at 30 for a year) and parallelism=32. Nobody has to be told that a
  // job leasing 44/50 while everything else waits on the same pool is the root
  // cause — that has to be reasoned out of the two groups sitting side by side.
  //
  // Fire it with:  echo db_pool_starvation > /tmp/rg-fire-incident
  db_pool_starvation: () => {
    const HOSTS = {
      'checkout-api': 'app-01', 'payments-api': 'app-02', 'orders-api': 'app-03',
      'order-events-consumer': 'worker-01', 'email-worker': 'worker-03',
      'auth-service': 'auth-01', 'analytics-sync': 'data-01',
    }
    // Same event, same pool, same failure — six drivers, six ways of saying it.
    const VICTIMS = [
      ['checkout-api', 'timeout exceeded when trying to connect'],
      ['orders-api', 'Knex: Timeout acquiring a connection. The pool is probably full'],
      ['payments-api', 'failed to acquire connection from pool: context deadline exceeded'],
      ['order-events-consumer', 'HikariPool-1 - Connection is not available, request timed out after 5001ms'],
      ['auth-service', 'QueuePool limit of size 50 overflow 0 reached, connection timed out, timeout 5.00'],
      ['email-worker', 'could not obtain a connection from the pool within 5.000 seconds'],
    ]
    // 1) The job starts. One line, unremarkable, INFO. It scrolls past.
    const out = [{ service: 'analytics-sync', host: HOSTS['analytics-sync'], level: 'info',
      message: `event=job.start job=nightly-ledger-backfill window_days=90 parallelism=32 pool=primary table="ledger_entries"` }]

    const checkout = () => ({ service: 'analytics-sync', host: HOSTS['analytics-sync'], level: 'info',
      message: `event=db.pool.checkout job=nightly-ledger-backfill leased=${int(41,46)} max=50 held_s=${int(180,760)} window_days=90 parallelism=32 rows_scanned=${int(2000000,9000000)} table="ledger_entries"` })

    // 2) The job ramps up and takes the pool BEFORE anything starves. This
    //    ordering is load-bearing twice over:
    //      • causally — connections must be held before others can fail to get
    //        one; errors first would imply the job was a victim too;
    //      • mechanically — the detector only considers a non-erroring pattern
    //        once it has >= infoFloor (8) occurrences, and it enriches an
    //        incident ONCE, the moment it opens. If the cron were still at 3
    //        lines then, it would not be a candidate group, Claude would get the
    //        six victims with NO context, and it would blame one of them.
    //        The root cause has to be on the table before the incident opens.
    for (let k = 0; k < int(9, 11); k++) out.push(checkout())

    // 3) Now the body: the job is STILL checked out while everything else times
    //    out on the same 50 slots. That overlap is the evidence — a cron that
    //    had already finished could not be the culprit.
    const body = []
    for (let k = 0; k < int(4, 6); k++) body.push(checkout())
    for (let round = 0; round < int(3, 5); round++) {
      for (const [svc, driverErr] of VICTIMS) {
        body.push({ service: svc, host: HOSTS[svc], level: 'error',
          message: `event=db.pool.acquire.timeout pool=primary waited_ms=${int(5001,5240)} in_use=50 max=50 queue_depth=${int(12,61)} error="${driverErr}" request_id="${reqId()}"` })
      }
    }

    // Fisher–Yates: the caller stamps timestamps by array index, so shuffling
    // here is what actually makes the cron and the failures concurrent.
    for (let i = body.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      ;[body[i], body[j]] = [body[j], body[i]]
    }
    out.push(...body)

    // 3) The job finishes, the pool drains, everything recovers on its own —
    //    which is exactly why this survives untriaged night after night.
    out.push({ service: 'analytics-sync', host: HOSTS['analytics-sync'], level: 'info',
      message: `event=job.completed job=nightly-ledger-backfill window_days=90 duration_s=${int(2200,3400)} rows=${int(8000000,20000000)} status=ok` })
    out.push({ service: 'checkout-api', host: HOSTS['checkout-api'], level: 'info',
      message: `event=db.pool.recovered pool=primary in_use=${int(8,22)} max=50` })
    return out
  },
}

// ── background imperfection ("small injuries") ───────────────────────────────
//
// No real fleet is ever perfectly clean. There is always a stray 500, a retry
// that succeeds, a flaky pod, a blip that heals itself before anyone looks.
// Steady state above emits ~zero errors, which makes "no incidents" a hollow
// result — of course nothing pages when nothing is wrong. This layer is the
// honest backdrop: continuous, low-level damage that a human on-call would
// glance at and call FINE.
//
// The detector is expected to SUSTAIN all of it and open no incident. That is a
// real claim about the alerting thresholds, so these lines are written the way a
// service would actually write them — no wording chosen to dodge the keyword
// rules. If realistic noise pages, that is a finding to fix in the detector, not
// something to paper over in the generator.
//
// Each entry returns lines for ONE occurrence. `p` is the per-tick probability,
// kept low so any single template stays a trickle rather than a burst.
const IMPERFECTIONS = [
  // a request that just failed — the single most common "is this fine?" line
  { p: 0.22, gen: () => [{ service: 'checkout-api', host: 'app-01', level: 'error',
      message: `event=http.request.failed method=POST path=/v1/cart status=500 duration_ms=${int(40,180)} request_id="${reqId()}"` }] },
  // a job that failed once and then succeeded — self-healing by design
  { p: 0.3, gen: () => [
      { service: 'email-worker', host: 'worker-03', level: 'warn', message: `event=job.retry queue=email.send job_id="${reqId()}" attempt=2 reason=transient` },
      { service: 'email-worker', host: 'worker-03', level: 'info', message: `event=job.completed queue=email.send job_id="${reqId()}" attempts=2 duration_ms=${int(120,600)}` }] },
  // tail latency — noisy, never actionable on its own
  { p: 0.3, gen: () => [{ service: 'checkout-api', host: 'app-01', level: 'warn',
      message: `event=http.slow_request method=POST path=/v1/checkout duration_ms=${int(900,1600)} request_id="${reqId()}"` }] },
  // one flaky pod bouncing — annoying, known, not a page
  { p: 0.1, gen: () => [{ service: 'email-worker', host: 'worker-03', level: 'warn',
      message: `event=pod.restarted pod=email-worker-${hex(4)} reason=liveness_probe restart_count=${int(2,5)}` }] },
  // a transient upstream blip that trips and closes the circuit by itself
  { p: 0.12, gen: () => [
      { service: 'payments-api', host: 'app-02', level: 'error', message: `event=upstream.request.failed upstream=stripe-api error="ETIMEDOUT after 3000ms" endpoint="POST /charge" request_id="${reqId()}"` },
      { service: 'payments-api', host: 'app-02', level: 'info', message: `event=circuit.close upstream=stripe-api recovered_after_s=${int(12,40)}` }] },
  // backpressure from a third party — routine throttling
  { p: 0.14, gen: () => [
      { service: 'payments-api', host: 'app-02', level: 'error', message: `event=upstream.ratelimited upstream=stripe-api status=429 error="rate_limit_exceeded" retry_after_s=${int(1,4)}` },
      { service: 'payments-api', host: 'app-02', level: 'info', message: `event=upstream.recovered upstream=stripe-api` }] },
  // a probe that missed once
  { p: 0.1, gen: () => [{ service: 'orders-api', host: 'app-03', level: 'error',
      message: `event=healthz.probe.failed path=/healthz attempt=1 timeout_ms=500` }] },
  // a single bad record — one-off, no pattern
  { p: 0.12, gen: () => [{ service: 'orders-api', host: 'app-03', level: 'error',
      message: `event=serializer.failed field=shipping_address reason=unsupported_format order_id="${reqId()}"` }] },
]

function noiseLogs(tsMs, windowS) {
  const out = []
  for (const { p, gen } of IMPERFECTIONS) {
    if (rand() > p) continue
    for (const l of gen()) out.push({ ...l, tsMs: tsMs + rand() * windowS * 1000 })
  }
  return out
}

// ── OTLP JSON encoding ────────────────────────────────────────────────────────
const SEV_NUM = { debug: 5, info: 9, warn: 13, error: 17 }

function otlpPayload(records) {
  const byService = new Map()
  for (const r of records) {
    if (!byService.has(r.service)) byService.set(r.service, [])
    byService.get(r.service).push(r)
  }
  return {
    resourceLogs: [...byService.entries()].map(([service, recs]) => ({
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: service } },
          { key: 'host.name', value: { stringValue: recs[0].host } },
          { key: 'deployment.environment', value: { stringValue: RG_ENV } },
          ...(RG_SOURCE ? [{ key: 'rg.source', value: { stringValue: RG_SOURCE } }] : []),
        ],
      },
      scopeLogs: [{
        scope: { name: 'rocketgraph-fleet-simulator' },
        logRecords: recs.map(r => ({
          timeUnixNano: String(BigInt(Math.floor(r.tsMs)) * 1000000n),
          severityText: r.level.toUpperCase(),
          severityNumber: SEV_NUM[r.level] || 9,
          body: { stringValue: `${r.level.toUpperCase()} ${r.message}` },
        })),
      }],
    })),
  }
}

async function push(records) {
  if (!records.length) return
  if (DRY) {
    console.log(`[dry-run] would push ${records.length} records`)
    // Print the exact bodies that would go on the wire, so the lines an incident
    // generates can be piped straight into the masker to check they group the
    // way the scenario claims they do.
    for (const r of [...records].sort((a, b) => a.tsMs - b.tsMs)) {
      console.log(`[dry-run] ${r.service}\t${r.level.toUpperCase()} ${r.message}`)
    }
    return
  }
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${INGRESS}/v1/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify(otlpPayload(records)),
    })
    if (r.ok) return
    const text = await r.text()
    if ((r.status === 429 || r.status >= 500) && attempt < 4) {
      const wait = Math.min(30, 2 ** (attempt + 1))
      console.error(`  ingress ${r.status} — retrying in ${wait}s`)
      await new Promise(res => setTimeout(res, wait * 1000))
      continue
    }
    throw new Error(`ingress ${r.status}: ${text.slice(0, 300)}`)
  }
}

// ── generation ────────────────────────────────────────────────────────────────
function poisson(mu) {
  if (mu <= 0) return 0
  const L = Math.exp(-mu)
  let k = 0, p = 1
  do { k++; p *= rand() } while (p > L)
  return k - 1
}

// healthy steady-state logs for a [tsMs, tsMs+windowS] slice
function steadyLogs(tsMs, windowS) {
  const out = []
  const scale = windowS / 60
  for (const svc of SERVICES) {
    for (const level of ['info', 'warn', 'debug']) {
      const fn = svc[level]
      if (!fn) continue
      const n = poisson((svc.rates[level] || 0) * scale)
      for (let i = 0; i < n; i++) out.push({ service: svc.name, host: svc.host, level, message: fn(), tsMs: tsMs + rand() * windowS * 1000 })
    }
  }
  return out
}

// build one incident (named or random) as timestamped records to enqueue
function buildIncident(now, name) {
  // choose a service that supports the requested incident (or any)
  let candidates = SERVICES
  if (name) candidates = SERVICES.filter(s => s.incidents.includes(name))
  if (!candidates.length) candidates = SERVICES
  const svc = pick(candidates)
  const inc = name && INCIDENTS[name] ? name : pick(svc.incidents)
  const lines = INCIDENTS[inc]()
  const recs = lines.map((l, i) => ({
    // a line may override service/host (fleet-wide incidents span many services)
    service: l.service || svc.name, host: l.host || svc.host, level: l.level, message: l.message,
    tsMs: now + (i / Math.max(1, lines.length - 1)) * INCIDENT_SPREAD_S * 1000,
  }))
  const svcs = [...new Set(recs.map(r => r.service))]
  return { inc, svc: svcs.length > 1 ? `${svcs.length} services` : svc.name, recs }
}

// ── modes ─────────────────────────────────────────────────────────────────────
async function backfill(minutes, label = 'backfill') {
  const start = Date.now() - minutes * 60e3
  const batch = []
  for (let m = 0; m < minutes; m++) batch.push(...steadyLogs(start + m * 60e3, 60))
  batch.sort((a, b) => a.tsMs - b.tsMs)   // oldest first — kind to Loki ordering
  for (let i = 0; i < batch.length; i += 500) {
    await push(batch.slice(i, i + 500))
    process.stdout.write(`\r  ${label}: ${Math.min(i + 500, batch.length)}/${batch.length}`)
    await new Promise(r => setTimeout(r, 150))
  }
  console.log(`\n✅ ${label}: ${batch.length} healthy logs over the last ${minutes} min across ${SERVICES.length} services`)
}

if (BACKFILL_MIN > 0 && !TAIL) {
  await backfill(BACKFILL_MIN)
} else if (TAIL) {
  // 1) baseline so the Anomalies "before" window isn't empty on first detection
  if (!NO_BACKFILL) {
    console.log('seeding a 20-min healthy baseline so incidents stand out immediately…')
    await backfill(20, 'baseline')
  }
  console.log(`\ntailing ${SERVICES.length} services → ${INGRESS} (env=${RG_ENV})`)
  console.log(`incidents: random every ${Math.round(MIN_GAP_S/60)}–${Math.round(MAX_GAP_S/60)} min · fire one now with:  touch ${TRIGGER}\n`)

  const queue = []                                   // pending incident records
  let nextIncidentAt = Date.now() + int(60, MAX_GAP_S) * 1000
  if (INCIDENT_ARG) {                                // --incident <name>: fire at start
    const { inc, svc, recs } = buildIncident(Date.now(), INCIDENT_ARG)
    queue.push(...recs)
    console.log(`🔥 firing incident '${inc}' on ${svc} now`)
  }

  for (;;) {
    const now = Date.now()

    // on-demand trigger file → fire immediately. If the file names a known
    // incident (e.g. `echo oom > /tmp/rg-fire-incident`) fire that one, else random.
    if (existsSync(TRIGGER)) {
      let want = null
      try { want = readFileSync(TRIGGER, 'utf8').trim() || null } catch {}
      try { unlinkSync(TRIGGER) } catch {}
      const { inc, svc, recs } = buildIncident(now, want && INCIDENTS[want] ? want : null)
      queue.push(...recs)
      console.log(`${new Date(now).toISOString().slice(11,19)} 🔥 triggered incident '${inc}' on ${svc}`)
    }

    // scheduled incident
    if (now >= nextIncidentAt) {
      const { inc, svc, recs } = buildIncident(now, null)
      queue.push(...recs)
      nextIncidentAt = now + int(MIN_GAP_S, MAX_GAP_S) * 1000
      console.log(`${new Date(now).toISOString().slice(11,19)} 🔥 incident '${inc}' on ${svc} (next in ~${Math.round((nextIncidentAt-now)/60000)}m)`)
    }

    // steady logs for this tick + background imperfection + any due incident lines
    const records = steadyLogs(now - TICK_S * 1000, TICK_S)
    if (NOISE) records.push(...noiseLogs(now - TICK_S * 1000, TICK_S))
    const due = queue.filter(r => r.tsMs <= now)
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].tsMs <= now) queue.splice(i, 1)
    records.push(...due)

    try {
      await push(records)
      const errs = records.filter(r => r.level === 'error').length
      console.log(`${new Date(now).toISOString().slice(11,19)} pushed ${records.length} records${errs ? `  ⚠ ${errs} error lines (incident active)` : ''}`)
    } catch (err) {
      console.error(`push failed: ${err.message}`)
    }
    await new Promise(r => setTimeout(r, TICK_S * 1000))
  }
} else {
  console.log('nothing to do — pass --tail (live), --backfill <min>, or --dry-run. See header for details.')
}

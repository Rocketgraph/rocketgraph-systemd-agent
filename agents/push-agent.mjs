// push-agent.mjs — lightweight Rocketgraph log agent (no systemd, no otelcol).
//
// Simulates a fleet of services pushing logs straight to the Rocketgraph
// OTLP/HTTP ingress as JSON — the same wire format otelcol-contrib emits, so
// everything lands in the same Loki the dashboard reads. Complements the
// journald agent in this repo for cases where you just want traffic fast:
// demos, smoke tests, and load for the Logs / Patterns / Anomalies tabs.
//
// Modes:
//   node agents/push-agent.mjs --backfill 60      one-shot: last 60 min of history, then exit
//   node agents/push-agent.mjs --tail             continuous: emit forever at steady rates
//   node agents/push-agent.mjs --tail --burst     continuous + a redis-outage incident every ~20 min
//   node agents/push-agent.mjs --dry-run          print what would be sent, send nothing
//
// Env:  ROCKETGRAPH_API_KEY   (required)  rg_live_... ingestion key
//       RG_INGRESS            (optional)  default https://ingress.us-east-2.rocketgraph.app
//       RG_ENV                (optional)  deployment.environment, default push-agent
//
// Loki accepts recent timestamps only (out-of-order window is minutes, not
// hours, on typical configs) — so --backfill pushes at most the last hour
// and sends oldest-first.

const API_KEY = process.env.ROCKETGRAPH_API_KEY
const INGRESS = (process.env.RG_INGRESS || 'https://ingress.us-east-2.rocketgraph.app').replace(/\/+$/, '')
const RG_ENV = process.env.RG_ENV || 'push-agent'

const DRY = process.argv.includes('--dry-run')
const TAIL = process.argv.includes('--tail')
const BURST = process.argv.includes('--burst')
const backfillIdx = process.argv.indexOf('--backfill')
const BACKFILL_MIN = backfillIdx > -1 ? Math.min(60, parseInt(process.argv[backfillIdx + 1], 10) || 30) : 0

if (!API_KEY && !DRY) {
  console.error('ROCKETGRAPH_API_KEY is required (or use --dry-run)')
  process.exit(1)
}

// ── randomness ───────────────────────────────────────────────────────────────
let seed = (Date.now() % 0x7fffffff) | 1
const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
const int = (a, b) => a + Math.floor(rand() * (b - a + 1))
const pick = (xs) => xs[Math.floor(rand() * xs.length)]
const hex = (n) => Array.from({ length: n }, () => '0123456789abcdef'[int(0, 15)]).join('')
const reqId = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10)

// ── the fleet: services this agent impersonates ──────────────────────────────
// Distinct from the journald rg-* units so both agents can run side by side.
const REGIONS = ['eu-west-1', 'us-east-2']
const PATHS = ['/api/v2/quotes', '/api/v2/policies', '/api/v2/claims', '/api/v2/customers', '/healthz']

const SERVICES = [
  { name: 'edge-router', host: 'edge-01', rates: { info: 5, warn: 0.2, error: 0.03 },
    info: () => `${pick(['GET', 'POST'])} ${pick(PATHS)} ${pick([200, 200, 200, 201, 204])} ${int(4, 180)}ms req_id=${reqId()}`,
    warn: () => `upstream latency high: ${pick(PATHS)} took ${int(700, 2500)}ms`,
    error: () => `upstream returned 502 for ${pick(PATHS)} req_id=${reqId()}` },
  { name: 'billing-service', host: 'billing-01', rates: { info: 1.6, warn: 0.1, error: 0.05 },
    info: () => `invoice ${int(400000, 999999)} generated for account acc_${int(1000, 9999)} amount=${int(20, 900)}.${int(10, 99)} EUR`,
    warn: () => `payment retry ${int(1, 3)}/3 scheduled for invoice ${int(400000, 999999)}`,
    error: () => `charge failed for invoice ${int(400000, 999999)}: card_declined` },
  { name: 'email-sender', host: 'worker-05', rates: { info: 1.2, warn: 0.08, error: 0.03 },
    info: () => `sent template=${pick(['invoice-ready', 'welcome', 'password-reset'])} batch=${int(1, 40)} in ${int(60, 900)}ms`,
    warn: () => `smtp slow: ${int(900, 4000)}ms for relay-${int(1, 3)}.mail.internal`,
    error: () => `smtp 4xx from relay-${int(1, 3)}.mail.internal: 421 too many connections` },
  { name: 'inventory-sync', host: 'sync-02', rates: { info: 0.8, warn: 0.1, error: 0.02 },
    info: () => `synced ${int(50, 2500)} SKUs from ${pick(REGIONS)} warehouse in ${(rand() * 6 + 0.4).toFixed(2)}s`,
    warn: () => `stale inventory snapshot for warehouse ${pick(REGIONS)}${pick(['a', 'b'])}: ${int(6, 40)}min old`,
    error: () => `sync aborted: version conflict on SKU-${int(10000, 99999)}` },
  { name: 'session-store', host: 'redis-02', rates: { info: 0.9, warn: 0.06, error: 0.01 },
    info: () => `Accepted connection from 10.1.${int(1, 6)}.${int(2, 250)}:${int(40000, 65000)}`,
    warn: () => `used_memory ${int(68, 85)}% of maxmemory`,
    error: () => `MISCONF snapshot save failed, writes may be blocked` },
  { name: 'report-builder', host: 'batch-01', rates: { info: 0.4, warn: 0.05, error: 0.02 },
    info: () => `report ${hex(8)} rendered pages=${int(2, 60)} in ${(rand() * 20 + 1).toFixed(1)}s`,
    warn: () => `render queue depth ${int(10, 80)} above soft limit 8`,
    error: () => `render failed for report ${hex(8)}: TimeoutError after 120s` },
]

// burst scenario (with --burst): session-store dies, edge+billing co-fire
const BURST_SERVICES = [
  { name: 'session-store', host: 'redis-02', level: 'error', rate: 3,
    msg: () => `OOM command not allowed when used memory > 'maxmemory'` },
  { name: 'edge-router', host: 'edge-01', level: 'error', rate: 2.5,
    msg: () => `session lookup failed: connect ECONNREFUSED 10.1.3.9:6379 req_id=${reqId()}` },
  { name: 'billing-service', host: 'billing-01', level: 'error', rate: 2,
    msg: () => `checkout session missing (session-store unavailable): connect ECONNREFUSED 10.1.3.9:6379` },
]

// ── OTLP JSON encoding ───────────────────────────────────────────────────────

const SEV_NUM = { debug: 5, info: 9, warn: 13, error: 17 }

function otlpPayload(records) {
  // group by service so resource attributes are shared per block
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
        ],
      },
      scopeLogs: [{
        scope: { name: 'rocketgraph-push-agent' },
        logRecords: recs.map(r => ({
          timeUnixNano: String(BigInt(Math.floor(r.tsMs)) * 1000000n),
          severityText: r.level.toUpperCase(),
          severityNumber: SEV_NUM[r.level] || 9,
          body: { stringValue: r.message },
        })),
      }],
    })),
  }
}

async function push(records) {
  if (!records.length) return
  if (DRY) { console.log(`[dry-run] would push ${records.length} records`); return }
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

// ── generation ───────────────────────────────────────────────────────────────

function poisson(mu) {
  const L = Math.exp(-mu)
  let k = 0, p = 1
  do { k++; p *= rand() } while (p > L)
  return k - 1
}

function minuteOfLogs(tsMinuteMs, burstActive) {
  const out = []
  for (const svc of SERVICES) {
    for (const level of ['info', 'warn', 'error']) {
      const n = poisson(svc.rates[level])
      for (let i = 0; i < n; i++) {
        out.push({ service: svc.name, host: svc.host, level, message: svc[level](), tsMs: tsMinuteMs + rand() * 60e3 })
      }
    }
  }
  if (burstActive) {
    for (const b of BURST_SERVICES) {
      const n = poisson(b.rate)
      for (let i = 0; i < n; i++) {
        out.push({ service: b.name, host: b.host, level: b.level, message: b.msg(), tsMs: tsMinuteMs + rand() * 60e3 })
      }
    }
  }
  return out
}

// ── modes ────────────────────────────────────────────────────────────────────

if (BACKFILL_MIN > 0) {
  const start = Date.now() - BACKFILL_MIN * 60e3
  let total = 0
  const batch = []
  for (let m = 0; m < BACKFILL_MIN; m++) {
    batch.push(...minuteOfLogs(start + m * 60e3, false))
  }
  batch.sort((a, b) => a.tsMs - b.tsMs)   // oldest first — kind to Loki's ordering rules
  for (let i = 0; i < batch.length; i += 500) {
    await push(batch.slice(i, i + 500))
    total += Math.min(500, batch.length - i)
    process.stdout.write(`\r  backfill: ${total}/${batch.length}`)
    await new Promise(r => setTimeout(r, 200))
  }
  console.log(`\n✅ backfilled ${batch.length} logs over the last ${BACKFILL_MIN} min across ${SERVICES.length} services`)
} else if (TAIL) {
  console.log(`tailing: ${SERVICES.length} services → ${INGRESS} (env=${RG_ENV})${BURST ? ' with periodic bursts' : ''}`)
  let minute = 0
  for (;;) {
    // burst window: with --burst, minutes 20–27 of every 30-minute cycle
    const burstActive = BURST && (minute % 30) >= 20 && (minute % 30) < 27
    const records = minuteOfLogs(Date.now() - 60e3, burstActive)
    try {
      await push(records)
      console.log(`${new Date().toISOString().slice(11, 19)} pushed ${records.length} records${burstActive ? '  ⚡ burst active' : ''}`)
    } catch (err) {
      console.error(`push failed: ${err.message}`)
    }
    minute++
    await new Promise(r => setTimeout(r, 60e3))
  }
} else {
  console.log('nothing to do — pass --backfill <minutes>, --tail, or --dry-run (see header comment)')
}

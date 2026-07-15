# RUNBOOK — running the whole fleet

Everything runs through `docker-compose.systemd-test.yml`. Two independent
log producers, one Rocketgraph destination:

- **systemd fleet** (`rg-systemd-test` container): 10 `rg-*` services writing
  to journald, shipped by otelcol-contrib → OTLP → Rocketgraph. Loud,
  realistic bare-metal noise.
- **push agent** (`push-agent` / `push-backfill` services): 6 extra services
  (`edge-router`, `billing-service`, `email-sender`, `inventory-sync`,
  `session-store`, `report-builder`) pushing OTLP/HTTP JSON directly — no
  systemd, no collector. Quiet, cleanly-drainable traffic with a scripted
  session-store OOM incident every ~30 min (`--burst`) for the Anomalies tab.

## Start everything

```bash
cd ~/Desktop/experiments/rocketgraph-systemd-agent
export ROCKETGRAPH_API_KEY=rg_live_...   # ingestion key

# 1) one-shot: backfill 45 min of push-agent history, then exits
docker compose -f docker-compose.systemd-test.yml --profile backfill run --rm push-backfill

# 2) continuous push agent (with periodic incident bursts)
docker compose -f docker-compose.systemd-test.yml up -d push-agent

# 3) systemd fleet + collector
docker compose -f docker-compose.systemd-test.yml up -d --build rg-systemd-test
docker compose -f docker-compose.systemd-test.yml exec \
  -e ROCKETGRAPH_API_KEY="$ROCKETGRAPH_API_KEY" \
  rg-systemd-test bash -c 'cd /opt/rocketgraph-systemd-agent && ./install-services.sh && ./install-collector.sh'
```

## Verify

```bash
# push agent heartbeat — one line per minute ("pushed 12 records ⚡ burst active")
docker compose -f docker-compose.systemd-test.yml logs -f push-agent

# collector export counters — sent should climb, failed should stay 0
docker compose -f docker-compose.systemd-test.yml exec rg-systemd-test \
  curl -s localhost:8888/metrics | grep -E 'otelcol_exporter_(sent|send_failed)_log_records'

# raw journald sanity check on the loudest unit
docker compose -f docker-compose.systemd-test.yml exec rg-systemd-test \
  journalctl -u rg-api-server.service -n 5 -f
```

Then open the dashboard's **Logs** tab: exact total should be climbing, and
the service facet should list both the `rg-*` units and the push-agent
services. The **Anomalies** tab (source: Loki, or the Rocketgraph logs path)
gets a fresh co-firing incident from the push agent every ~30 min.

## Volume budget (measured from the service scripts)

| Producer | Service | Cadence | ~records/min |
|---|---|---|---|
| systemd | rg-api-server | line per 0.1–0.3s + multiline ERROR every 13th | ~320 |
| systemd | rg-cache-warmer | DEBUG per 0.1–0.5s + WARN every 40th | ~205 |
| systemd | rg-message-consumer | per 0.2–0.6s + DLQ ERROR every 17th | ~160 |
| systemd | rg-file-watcher | bursty (0.1–0.9s, occasional 5–25s idle) | ~50 |
| systemd | rg-queue-worker | per 2s + WARN/7th + ERROR/11th | ~37 |
| systemd | rg-replication-agent | lag checks + WAL bursts of 3–9 lines | ~15 |
| systemd | rg-db-sync | per 10s | ~7 |
| systemd | rg-cron-batch-report | timer, every 60s | ~4 |
| systemd | rg-metrics-reporter | per 15s | ~4 |
| systemd | rg-auth-token-refresher | per 30s | ~2 |
| push | all 6 services combined | Poisson, 1 OTLP request/min | ~11 |
| push | `--burst` incident window | minutes 20–27 of every 30 | +7.5 |

**Totals:** systemd fleet ≈ 800/min (~48K/hour, ~1.1M/day); push agent
≈ 11/min (~16K/day incl. bursts). Multiline stack traces count as one record
after the collector's recombine. Collector ships 5s batches; push agent one
request per minute.

## Scaling down

Too loud for continuous ingestion? Inside the container:

```bash
docker compose -f docker-compose.systemd-test.yml exec rg-systemd-test \
  systemctl stop rg-api-server rg-cache-warmer rg-message-consumer
```

drops the fleet to ~120/min (~170K/day). Or skip step 3 entirely and run only
the push agent: demo-scale ~15K/day.

## Teardown

```bash
docker compose -f docker-compose.systemd-test.yml down
```

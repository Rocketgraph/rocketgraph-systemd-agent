# Plan: 10-service systemd fleet → OTel → Rocketgraph

## Context / what's already true

- **Production today:** container workloads ship logs via Grafana **Alloy → Prometheus**. Bare-metal systemd services (1,000–2,000 of them across the fleet) report nowhere.
- **Prior art exists** in `../systemd-scraping` (untracked scratch dir, same machine): 3 fake systemd services (`fake-api-server`, `fake-queue-worker`, `fake-db-sync`) + `otelcol-contrib` configs that ship journald → Rocketgraph OTLP. It works end-to-end on an amd64 EC2 box but is hardcoded to 3 services and was never containerized/tested locally. This repo's empty scaffold (`services/`, `services/lib/`, `units/`, `otel/`) is clearly meant to be the generalized, scaled-up version of that.
- **Rocketgraph ingestion, confirmed by reading `../dashboard`:**
  - External ingress, not part of the dashboard repo: `https://ingress.us-east-2.rocketgraph.app`, paths `/v1/logs`, `/v1/traces`, `/v1/metrics`. Accepts **OTLP/HTTP (JSON or protobuf)**; gRPC is "coming soon" — don't use it.
  - Auth: `Authorization: Bearer rg_live_<uuid>`, minted per-user/tenant in Settings, stored in Postgres `api_tokens`.
  - Backing store is **Loki (logs) / Mimir (metrics) / Tempo (traces)** behind a Caddy forward-auth proxy that injects `X-Scope-OrgID` per tenant — **not ClickHouse**. `systemd-scraping`'s ClickHouse export mode (`enterprise-clickhouse.rocketlog.io`) doesn't correspond to anything in the current dashboard — treat it as stale/legacy and **not worth reproducing**.
  - "Onboarding a service into Rocketgraph" == its logs show up in the dashboard's Logs view grouped by `service.name`, with `host.name`/`deployment.environment` attached. There's no separate registration/CMDB API to call.
  - No on-prem stack (Helm/compose) exists in the repo today — on-prem is marketing copy only. Out of scope for this pass; flag as a later gap.

## Goal for this pass

Prove the pattern at small scale (10 services) before it's trusted at fleet scale (1,000–2,000): recreate 10 representative bare-metal systemd services, run them somewhere real (systemd + journald), and get their logs flowing into Rocketgraph via an OTel Collector, visible in the dashboard grouped by service name.

## 1. The 10 services

Reuse the 3 that already exist and add 7 more, each deliberately varied in cadence/log-shape/error-pattern so the collector's multiline + scoping logic gets actually exercised (not just 10 copies of the same shape):

| # | Service | Pattern | Why it's a useful test case |
|---|---------|---------|------------------------------|
| 1 | `api-server` | HTTP access-log stream, ~5-7 lines/sec, 5xx w/ traceback every ~13 reqs | high volume, multiline recombine |
| 2 | `queue-worker` | steady INFO/WARN, periodic multi-line ERROR | baseline (already built) |
| 3 | `db-sync` | quiet, one run/10s, occasional slow-run WARN + retry-storm ERROR | low volume, bursty errors |
| 4 | `cron-batch-report` | fires once/minute, short burst of lines, clean exit 0 each time | tests `Type=oneshot`-style short-lived units, not just long-running daemons |
| 5 | `cache-warmer` | continuous, mostly DEBUG-level noise, rare WARN on cache miss storm | tests log-level filtering / noisy-service scoping |
| 6 | `message-consumer` | consumes from a fake queue, occasional poison-message ERROR with JSON payload dump | tests structured-looking (JSON-in-message) bodies |
| 7 | `replication-agent` | long quiet periods, then a burst of catch-up lines, occasional lag WARN | tests bursty/irregular cadence |
| 8 | `auth-token-refresher` | ticks every ~30s, rare hard failure that should looks like a crash (non-zero exit, `Restart=always` kicks in) | tests restart-loop visibility (`_SYSTEMD_UNIT` continuity across restarts) |
| 9 | `file-watcher` | event-driven-looking (random inter-arrival), path/event fields per line | tests irregular timestamps |
| 10 | `metrics-reporter` | fixed 15s tick, always clean, basically silent failure mode (never errors) | control group — confirms "no noise" services are being no less well transmitted than noisy ones |

Each is a small bash script (as in `systemd-scraping`) — not real workloads, just enough to produce realistic journald-shaped log lines.

## 2. Repo layout (fills the existing empty scaffold)

```
services/
  lib/
    common.sh          # shared helpers: timestamp(), rand_sleep(), emit_error_stack()
                        # (systemd-scraping duplicated this logic 3x; don't repeat that 10x)
  api-server.sh
  queue-worker.sh
  db-sync.sh
  cron-batch-report.sh
  cache-warmer.sh
  message-consumer.sh
  replication-agent.sh
  auth-token-refresher.sh
  file-watcher.sh
  metrics-reporter.sh

units/
  rg-api-server.service            # SyslogIdentifier + unit naming: rg-<name>
  rg-queue-worker.service
  ... (10 total, one per service, modeled on systemd-scraping's .service files)

otel/
  otelcol-rocketgraph.yaml          # journald receiver, units: [] = all 10 rg-* units,
                                     # same recombine/copy operators as systemd-scraping,
                                     # OTLP-only exporter (ClickHouse mode dropped)

install-services.sh                 # loops over services/units directories instead of
                                     # hardcoding 3 names — scales to N without editing
install-collector.sh                # ~unchanged from systemd-scraping, points at
                                     # otel/otelcol-rocketgraph.yaml
```

Naming services `rg-*` keeps them visually distinct from real host units when scoping the journald receiver / grepping `systemctl`.

## 3. Where to actually run it

Dev machine is macOS — no native systemd. Options, cheapest first:

- **(Recommended) Privileged Docker container running systemd**, e.g. `debian:12`-based image with `systemd` installed, run with `--privileged -v /sys/fs/cgroup:/sys/fs/cgroup:rw`. Real `systemctl`/`journalctl`/journald semantics, no cloud cost, fast iterate loop. This is the standard trick for testing systemd units without a VM.
- **Fallback if that's flaky on this Docker Desktop setup:** a local Lima/multipass Linux VM. (Checked: neither is installed right now, Docker is.)
- **Final validation (optional, not required to prove the concept):** one real EC2 box per `systemd-scraping/README-rocketgraph.md`, to confirm bare-metal parity before trusting this for the real 1,000–2,000-service fleet.

Plan is to build/test entirely in the Docker container first, and only reach for EC2 if you want production-parity proof.

## 4. Steps

1. Write `services/lib/common.sh` + the 10 service scripts + 10 `.service` unit files.
2. Write `otel/otelcol-rocketgraph.yaml` (journald receiver scoped to the 10 `rg-*` units → OTLP exporter → `https://ingress.us-east-2.rocketgraph.app`, Bearer token from env).
3. Write `install-services.sh` (generalized) and `install-collector.sh` (adapted from `systemd-scraping`).
4. Build the systemd-capable Docker test image + a `docker-compose.yml`/`Dockerfile` in this repo to run it.
5. Inside the container: install all 10 units, confirm `journalctl` is capturing all of them; install the collector, confirm `otelcol_exporter_sent_log_records` climbs for all 10 `service.name` values with zero `send_failed`.
6. Point it at a **real Rocketgraph API token** (you'll need to supply `ROCKETGRAPH_API_KEY` — mint one from Settings) and confirm the 10 services actually appear in the dashboard's Logs view.
7. Write a short README in this repo capturing what was proven + what's still open (on-prem path, real EC2 parity, scaling story from 10 → 1,000-2,000).

## Open questions before I start building

1. **Test environment:** OK with the privileged-Docker-container approach for local validation, or do you want to go straight to a real EC2 box (per the existing `systemd-scraping/README-rocketgraph.md` runbook)?
2. **Rocketgraph credentials:** I'll need a real `ROCKETGRAPH_API_KEY` from you (or a sandbox/dev tenant) to verify step 6 end-to-end — otherwise I can only prove it up to "otelcol says it sent successfully."
3. **The 10 services above are invented analogs** (no literal customer list exists) — good enough as a stand-in, or do you want to swap any of them for something closer to what you actually run on bare metal?
4. **Drop ClickHouse export entirely**, or keep an unused-but-present `otel-rocketgraph-clickhouse.yaml`-equivalent around for later, matching `systemd-scraping`'s "both" mode? (Recommend: drop it — nothing in the current dashboard/ingress reads from it.)

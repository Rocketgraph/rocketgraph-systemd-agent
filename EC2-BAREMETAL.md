# Running the fleet on bare-metal EC2 — no Docker, no push agent

This is the production path: a fleet of **1,000+ unmanaged systemd microservices**
on a real x86 Ubuntu EC2 instance, with their journald logs **pulled** into
Rocketgraph by a single `otelcol-contrib` collector. There is **no push agent** —
the workloads only write to stdout → journald, and the collector tails the
journal and ships OTLP. New services are **auto-discovered**: drop in an `rg-*`
unit and its logs start flowing with zero collector edits.

Everything is tagged with an origin label (`RG_SOURCE`) so the same fleet run
from different boxes never collides. For this box: `ubuntu-ec2-x86`.

```
workload scripts ──stdout──▶ journald ──tail──▶ otelcol-contrib ──OTLP/HTTP──▶ Rocketgraph
  (systemd units)            (/var/log/journal)   (journald receiver,           (ingress)
                                                    pull, no agent)
```

---

## 0. Prerequisites

- An **x86_64 (amd64) Ubuntu 22.04/24.04** EC2 instance. A `c7i.2xlarge`
  (8 vCPU / 16 GiB) comfortably runs 1,000 chatty bash services + the collector;
  a `c7i.xlarge` is the practical floor. This is CPU/scheduler-bound (1,000
  `sleep`-looping bash processes), not memory-bound.
- Root/sudo on the box.
- A Rocketgraph ingestion key (`rg_live_...`).
- Outbound HTTPS (443) to `ingress.us-east-2.rocketgraph.app` allowed in the
  security group. **No inbound ports required** — nothing pushes to this box.

Confirm the arch before you start (this whole doc assumes amd64):

```bash
uname -m          # expect: x86_64
. /etc/os-release && echo "$NAME $VERSION"   # expect: Ubuntu 22.04/24.04
```

---

## 1. Make journald persistent

Bare-metal EC2 defaults vary; make sure the journal is on disk so a collector
restart doesn't lose the tail, and cap its size so 1,000 services can't fill the
root volume.

```bash
sudo mkdir -p /var/log/journal
sudo tee /etc/systemd/journald.conf.d/rg-fleet.conf >/dev/null <<'EOF'
[Journal]
Storage=persistent
SystemMaxUse=4G
RateLimitIntervalSec=0
RateLimitBurst=0
EOF
sudo systemctl restart systemd-journald
```

> `RateLimit*=0` disables journald's per-service rate limiter. Leave it on
> (the default) and journald will silently drop lines from the loud services
> once they exceed ~10k messages/30s — which looks like data loss in Rocketgraph.

---

## 2. Get the repo onto the box + install Node

```bash
sudo apt-get update
sudo apt-get install -y git curl nodejs   # nodejs only needed to generate the fleet

git clone <this-repo-url> rocketgraph-systemd-agent
cd rocketgraph-systemd-agent
```

(Node is only used once, to generate the unit files. The runtime has no Node
dependency.)

---

## 3. Generate a 1,000-service fleet

`generate-fleet.mjs` writes `services/*.sh` + `units/rg-*.service` and cycles
through the 10 archetypes (api, worker, cache, consumer, dbsync, filewatcher,
replication, metrics, auth, cron):

```bash
node generate-fleet.mjs --count 1000
```

**Volume knob — read this before installing 1,000 loud services.** At full rate
the fleet emits on the order of **hundreds of thousands of records/minute**.
Throttle every service at once with `RG_PACE` (multiplies every sleep — higher =
quieter). Set it fleet-wide via the env file each generated unit already reads:

```bash
echo 'RG_PACE=10' | sudo tee /etc/rg-fleet.env    # ~1/10th the log rate
```

Start conservative (`RG_PACE=10` or higher) for a 1,000-service box, watch the
collector's send rate, then lower it if you want more volume. You can change it
and `sudo systemctl restart 'rg-*'` at any time.

---

## 4. Install the services (as systemd units)

```bash
sudo ./install-services.sh
```

This copies each script to `/usr/local/bin/`, installs the units into
`/etc/systemd/system/`, and `enable --now`s all 1,000. They begin writing to
journald immediately.

Sanity check before wiring up shipping:

```bash
systemctl list-units 'rg-*' --no-legend --state=running | wc -l   # ~1000
journalctl -u rg-svc-001-api.service -n 5 --no-pager
```

---

## 5. Install the collector — with the origin flag

This is the pull agent. The `--ec2` flag selects the auto-discovery config
(`otel/otelcol-rocketgraph-ec2.yaml`) and `--source` sets where this box reports
from. **`--source` is the flag that names the fleet by where you're running it**:

```bash
sudo ROCKETGRAPH_API_KEY=rg_live_... \
  RG_DEPLOYMENT_ENVIRONMENT=production \
  ./install-collector.sh --ec2 --source ubuntu-ec2-x86
```

What this does:

- Downloads + installs `otelcol-contrib` (amd64 `.deb`), pinned to `0.110.0`
  (override with `OTELCOL_VERSION=`).
- Installs the EC2 config to `/etc/otelcol-contrib/config.yaml`.
- Writes `ROCKETGRAPH_API_KEY`, `RG_DEPLOYMENT_ENVIRONMENT`, and
  `RG_SOURCE=ubuntu-ec2-x86` to `/etc/otelcol-contrib/otelcol-contrib.conf`.
- Adds the collector user to `systemd-journal` so it can read the journal.
- Enables + starts `otelcol-contrib.service`.

Every log record now arrives in Rocketgraph:

- prefixed — `service.name` = **`ubuntu-ec2-x86/rg-svc-001-api.service`**
- with a facet — `rg.source` = **`ubuntu-ec2-x86`**
- and `deployment.environment` = `production`, `host.name` = the EC2 hostname.

Run the identical fleet from another machine with `--source ubuntu-onprem-x86`
(or `--source datacenter-rack7`, etc.) and the two show up as distinct,
non-colliding sources in the Logs facet.

### Why auto-discovery (no 1,000-line units list)

The `--ec2` config does **not** enumerate units. It tails the whole journal and
keeps only units matching `^rg-` (a `filter` processor). Consequences:

- Adding service #1,001 later = drop in the unit, `systemctl enable --now` it —
  **no collector change, no restart.** Logs appear automatically.
- If your real services aren't named `rg-*`, edit the `filter/rg-only` regex in
  `otel/otelcol-rocketgraph-ec2.yaml` to your prefix and restart the collector.

---

## 6. Verify

```bash
# export counters — sent should climb continuously, failed should stay 0
curl -s localhost:8888/metrics | grep -E 'otelcol_exporter_(sent|send_failed)_log_records'

# collector health
sudo systemctl status otelcol-contrib --no-pager
sudo journalctl -u otelcol-contrib -n 50 --no-pager
```

Then in Rocketgraph's **Logs** tab: total climbing, and the service facet
populated with `ubuntu-ec2-x86/rg-svc-*` entries. Facet/group by `rg.source` to
isolate this box.

If `send_failed` is climbing: check the API key, and that the security group
allows outbound 443 to the ingress host.

---

## 7. Tuning at 1,000-service scale

- **Too much volume:** raise `RG_PACE` in `/etc/rg-fleet.env` and
  `sudo systemctl restart 'rg-*'`. Or stop the loudest archetypes:
  `sudo systemctl stop 'rg-svc-*-api' 'rg-svc-*-cache' 'rg-svc-*-consumer'`.
- **Collector backpressure** (`send_failed` or queue-full warnings): the EC2
  config already runs `num_consumers: 8`, `queue_size: 10000`. Push higher if
  the box has spare CPU, or raise `batch.send_batch_size`.
- **journald drops:** confirm step 1 disabled the rate limiter; check
  `journalctl --disk-usage` against the `SystemMaxUse` cap.

---

## 8. Teardown

```bash
# stop shipping
sudo systemctl disable --now otelcol-contrib.service

# stop + remove the fleet
sudo systemctl disable --now 'rg-*'
sudo rm /etc/systemd/system/rg-svc-*.service /usr/local/bin/rg-svc-*.sh
sudo systemctl daemon-reload
```

The collector and the workloads are fully independent — removing one never
touches the other.

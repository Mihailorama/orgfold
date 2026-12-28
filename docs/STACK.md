# Stack

## Resource budget

The optional `solidtime` profile reserves 1,152 MiB across HTTP, scheduler, and queue
containers. It uses the existing PostgreSQL server and the operator sign-in gate.

Alertmanager adds a 128 MiB limit to the observability profile beyond the snapshot below.
It used about 12 MiB at idle with the null receiver in a separate local check.

`docker stats --no-stream` snapshot, 2026-11-06, after ~45 minutes of uptime and a few
sign-up / create-project flows: the whole default stack (built `api`, `worker`, `web`) plus the
`observability` and `glitchtip` profiles, on an 8-core x86_64 Linux host. One-shot containers
(`migrate`, `temporal-setup`, `temporal-namespace`, `glitchtip-db`) have exited and are not
listed. "Limit" is the `mem_limit` in `docker-compose.yml`, set to roughly 1.5-4x the
observed use; raise it when a service is OOM-killed (`docker compose ps` shows exit code 137).

| Service          | Profile       | Memory used (MiB) | Limit (MiB) | CPU (idle) |
| ---------------- | ------------- | ----------------: | ----------: | ---------: |
| postgres         | default       |               147 |         512 |       6.4% |
| redis            | default       |                 6 |          64 |       2.9% |
| mailpit          | default       |                26 |          64 |       4.4% |
| s3 (SeaweedFS)   | default       |                52 |         256 |       5.1% |
| temporal         | default       |               120 |         512 |       5.3% |
| temporal-ui      | default       |                 8 |         128 |       0.0% |
| api              | default       |               142 |         384 |       0.0% |
| worker           | default       |               129 |         512 |       0.1% |
| web (nginx)      | default       |                 8 |          64 |       0.0% |
| otel-collector   | observability |               111 |         384 |       6.1% |
| jaeger           | observability |                30 |         512 |       0.2% |
| prometheus       | observability |               108 |         512 |       1.0% |
| loki             | observability |               116 |         512 |       1.7% |
| grafana          | observability |               305 |         512 |       2.5% |
| glitchtip        | glitchtip     |               182 |         512 |       2.6% |
| pii (Presidio)   | pii           |           136-189 |         384 |       0.0% |
| chatwoot         | support       |               411 |        1024 |       1.4% |
| chatwoot-sidekiq | support       |               445 |        1024 |       0.3% |
| --------------   | ------------- | ----------------: | ----------: | ---------: |
| site (nginx)     | marketing     |                 7 |          64 |       0.0% |
| postiz           | marketing     |             1,264 |        2048 |       ~20% |
| serpbear         | marketing     |                71 |         512 |       0.0% |
| twenty           | crm           |               650 |        1536 |       0.9% |
| twenty-worker    | crm           |               792 |        1024 |       0.8% |
| caldiy           | booking       |               708 |        1024 |          - |
| vault            | vault         |                44 |         128 |       0.0% |
| vault-tls        | vault         |                12 |          64 |       0.0% |
| openseo-runtime  | openseo       |           183-292 |        2048 |       2.9% |
| openseo-storage  | openseo       |               407 |         768 |       2.6% |
| openseo-crawl-gw | openseo       |                12 |         128 |       0.0% |
| openseo-web      | openseo       |                 8 |          64 |       0.0% |

Since ADR 0024 the worker imports LiteLLM: measured 2026-11-07, the worker process' RSS after
importing the gateway is ~194 MiB (~81 MiB without LiteLLM), so its limit is now 512 MiB. The
`llm-cli` container (default service, not in the snapshot) is a small Node server plus one CLI
process per running request (Claude Code and Gemini CLI are Node programs); its limit of 2 GiB
fits a few concurrent runs, raise it with the subscriptions' `concurrency`. The `local-llm`
profiles are sized by the model (docs/llm-providers.md "VRAM sizing").

Totals (used / limit): default stack ~612 / 2432 MiB, observability ~670 / 2432 MiB,
GlitchTip ~182 / 512 MiB; everything ~1.46 / 5.2 GiB. Jaeger keeps traces in memory, so its
use grows with traffic until the limit; Prometheus and Loki grow with retention (volumes, not
RAM, for Loki). The permissive twin drops Loki and Grafana (~420 MiB used); Valkey uses about
what Redis does.

Marketing profile (2026-11-07, separate run, docs/marketing.md): `site`, Postiz v2.25.3 and
SerpBear 3.1.2 on postgres, redis and temporal only. Postiz 1,264 MiB is idle 3 minutes after a
restart with no traffic (1,381 MiB after a smoke test: register, one draft); its idle CPU stays at
18-28 % of one core. SerpBear 71 MiB idle, 176 MiB after its smoke test (login, domain, keyword).
Postiz's Temporal workers raise `temporal` to ~228 MiB and Postgres grows ~25 MiB; Redis is
unchanged. Marketing profile ~1.3 / 2.6 GiB (used / limit) on top of the shared services.

OpenSEO 0.1.31 (`openseo` profile, 2026-11-23, the demo server, no DataForSEO key): 183 MiB for
the runtime right after start, 262-292 MiB after creating the admin account; RustFS ~400 MiB and
steady (with a 256 MiB limit it restarted during the first start, hence 768). Profile ~0.7 / 3.0
GiB (used / limit; the `openseo-init` one-shot, 512 MiB, runs only at start). Upstream sizes the
runtime at 2 GiB and the whole stack at 1-2 GiB under use.
The `support` rows (Chatwoot CE, measured 2026-11-07 after start-up, separately from the snapshot
above) peak at ~442 / 572 MiB under a small load: plan ~1.1 GiB for the profile
(docs/support.md). Since Chatwoot's database moved onto the stack's Postgres (2026-11-07, same
host, idle ~3 minutes after start, postgres + redis + s3 + chatwoot + chatwoot-sidekiq): the two
Postgres containers used 25 + 90 = 115 MiB, the one shared server now uses 71 MiB, so the
profile needs ~44 MiB less RAM and 512 MiB less `mem_limit` budget.

CRM profile (2026-11-07, separate run, docs/crm.md): Twenty v2.56.1 (`twenty` server +
`twenty-worker`) on postgres and redis only, rows above 4 minutes after start with no traffic. After
a smoke test (workspace, API key, custom fields via `pnpm crm:sync`, people, companies, a deal and
notes through the worker's client) server 750 MiB, worker 702 MiB; Postgres grew from ~68 to
~121 MiB (Twenty's schema and data), Redis to 16 MiB (db 4). CRM profile ~1.45 / 2.5 GiB (used /
limit), more than twice the default stack: run it on another host or use Twenty Cloud on a small
server. The worker needs `NODE_OPTIONS=--max-old-space-size=768`: with Node's default heap for a
1 GiB container it died of heap exhaustion during start-up. First start ~11 minutes (migrations) on
this loaded host.

Booking profile (Cal.diy at the commit pinned in `infra/caldiy/build.sh`, docs/crm.md): measured 2026-11-07 in CI (job `caldiy-image`, GitHub runner) on postgres and mailpit only, one
minute after the first request: 708 MiB (limit 1 GiB), Postgres ~51 MiB. Idle CPU was not
measured. The image build needs ~6 GB RAM (Next.js heap), so it runs in CI, not on the server.

Vault profile (Vaultwarden 1.37.5 on the shared Postgres, docs/secrets.md): measured 2026-11-08 on
a loaded shared host after a smoke test (invite, register, items saved and read through
`scripts/vault.mjs` and the `bw` CLI): `vault` 44 MiB, `vault-tls` (Caddy) 12 MiB; its database
adds a few MiB to Postgres. The `bw` CLI runs on the developer machine, not in the stack.

Reproduce: `docker compose --profile observability --profile glitchtip up -d --build`, run a
few flows, then
`docker stats --no-stream $(docker compose --profile observability --profile glitchtip ps -q)`.

## PII redaction (Presidio)

Measured 2026-11-07 on the same host (docs/support.md "Personal data"), `en_core_web_sm` only:

- Worker with support triage configured: it loads Presidio at start, ~270 MiB RSS against
  ~169 MiB without triage (host process, `ps`), so about **+100 MiB**; `mem_limit` raised from
  384 to 512 MiB. Without triage nothing is loaded.
- `pii` sidecar (`--profile pii`, worker image, `python -m worker.pii`): healthy 15 s after start,
  136 MiB idle, 143 MiB after ten ~2.6 KB requests, up to 189 MiB seen (`docker stats`); ~20 ms
  per short text.
- Each additional language: one more small spaCy model, ~160-190 MiB (an earlier measurement the
  same day: ~360 MiB for English plus one more language; not re-run here).
- Image: the worker venv is 565 MB, of which ~325 MB are Presidio, spaCy, numpy and the model;
  worker image 927 MB.

## Backup overlay

`compose.backup.yaml` (ADR 0015), measured 2026-11-07 on the same host with a 784 MB database
(`pgbench -i -s 50`), sampling `docker stats` every second while each job ran:

| Service                      | Memory idle (MiB) | Peak (MiB) | Limit (MiB) | Peak during                          |
| ---------------------------- | ----------------: | ---------: | ----------: | ------------------------------------ |
| backup (sidecar)             |                 9 |         44 |         256 | full backup, restore check           |
| pushgateway                  |                 6 |          7 |          64 |                                      |
| postgres (with archiving)    |    same as before |          - |         512 | archive-push adds nothing measurable |
| backup-s3 (local stand-in)   |                70 |        512 |         512 | grows to its limit as cache          |
| postgres-restore (on demand) |                19 |          - |         512 | only after `pnpm run restore`        |

Added RAM in production (repository off-site, so no `backup-s3`): ~15 MiB steady, ~50 MiB while
a backup or restore check runs. Locally, `backup-s3` adds up to 512 MiB more. Timings on that
database: full backup 30 s, differential 14 s, restore check 11-16 s, `pnpm run restore` to a
new instance 24 s (restore 14 s of it).

## LLM-ops tiers (ADR 0009)

- **S tier (one 8 CPU / 24 GB server): PostHog Cloud by default.** Generations, feedback and
  online judges live in PostHog; the stack adds no container and no RAM (the worker posts one
  small HTTP event per LLM call). Promptfoo runs only during `pnpm eval` (a short-lived
  container).
- **Langfuse (`--profile llmops`), optional**, when data must not leave the servers (client
  requirement, RU contour). Measured 2026-11-06 on the same kind of 8 vCPU / 23.5 GiB host,
  `docker stats` after an e2e warm-up (5 runs) and again after a burst of 10,000 spans sent in
  2.7 s (the client queue dropped part of them):

  | Container       | After warm-up, MiB | After the burst, MiB |                  `mem_limit` |
  | --------------- | -----------------: | -------------------: | ---------------------------: |
  | langfuse-web    |                679 |                  701 | 1536 MiB (Node heap 768 MiB) |
  | clickhouse      |                658 |           669 to 690 |                     1536 MiB |
  | langfuse-worker |                455 |                  513 | 1024 MiB (Node heap 768 MiB) |

  Langfuse's share is about **1.8 to 1.9 GiB** (plus about 15 MiB in Postgres for its database);
  the Langfuse worker peaked at about 200 % CPU while ingesting; nothing was OOM-killed. It fits
  a 24 GB box by memory, but Langfuse's own guidance is at least 4 cores / 16 GiB and it calls a
  single-container ClickHouse "development only"; at real traffic give it its own host. Whether
  the S tier runs it at all is an open owner decision (ADR 0009).

  [Wizard setup](setup.md#llm-tracing-with-langfuse) budgets 1,946 MiB. The production
  `llmops` profile uses a dedicated `langfuse` role and database on the stack's Postgres,
  Redis database 1 and the `langfuse` bucket for events and media. The [backup overlay](backups.md)
  covers Postgres and that bucket. Trace history lives on the separate `clickhousedata`
  volume and needs its own backup. Keep the encrypted env with the salt, encryption key
  and original project keys even when disabling the profile. Re-enabling reuses them.

  For both install and connect, deploy derives the worker's trace endpoint and Basic auth
  header from `LANGFUSE_HOST`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`. Local
  ingestion stays on the Compose network. Only worker traces switch destinations. Metrics
  and API traces still use the configured collector. Skipping restores any trace overrides
  saved separately in the encrypted env. Browser feedback uses separate build settings.

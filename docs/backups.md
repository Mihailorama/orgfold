# Backups and restore

Design and trade-offs: [ADR 0015](adr/0015-backups.md). Everything here runs from the overlay
`compose.backup.yaml`; nothing is backed up without it.

## Connect a bucket in setup

For a server running its own Postgres, choose **Connect an existing bucket** in
[setup](setup.md) or run `pnpm run infra -- add backups` from the management checkout.
Use a private bucket dedicated to this installation on another machine or provider.
Create it first, preferably with versioning. The bucket credentials must allow listing,
reading, writing and deleting objects for retention. Leave room on the server for a second
copy of the database during the scheduled restore check.

For unattended setup, put only the public settings under `components` in the answers file.
For example, the following uses the default HTTPS port and path-style addressing.

```json
{
  "backups": {
    "mode": "connect",
    "BACKUP_S3_ENDPOINT": "storage.example.com",
    "BACKUP_S3_HTTPS_PORT": "443",
    "BACKUP_S3_REGION": "us-east-1",
    "BACKUP_S3_BUCKET": "example-app-backups",
    "BACKUP_S3_URI_STYLE": "path"
  }
}
```

Use the hostname alone and a certificate trusted by the system CA bundle. Choose `host`
for AWS. Enter `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY` at the hidden
prompts or pipe the two `KEY=value` lines from your secret manager to
`pnpm run infra -- --answers deploy/setup/production.answers.json --yes --secrets-stdin`.
Changing the backup host or port requires entering the keys again.

Setup writes `COMPOSE_FILE=compose.yaml:compose.backup.yaml`, disables the local stand-in
(`BACKUP_S3_LOCAL=0`) and derives the object copy's source from the application's S3
settings. It generates `BACKUP_ENCRYPTION_PASSPHRASE` once and keeps it in the SOPS
environment, including when you disable backups. **Keep the encrypted file and a separate
[backup of the age key](setup.md#back-up-the-age-key) off the server.** Setup does not
send this passphrase to the vault. Losing it makes the repository unreadable.

On an existing installation, the first connection restarts Postgres to enable WAL archiving
and takes a backup before migration. Allow for downtime and the first full upload.
Later deployments require a running sidecar and a successful differential backup.
`pnpm run infra -- verify` runs `pgbackrest check` to test WAL archiving. For a recovery
drill, run [the backup and scratch restore commands](#commands). The object copy runs hourly.
[ORGFOLD-86 · Off-site backups](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-86/)

## Turn it on manually

```sh
# .env (append :compose.permissive.yaml if you use the permissive twin)
COMPOSE_FILE=docker-compose.yml:compose.backup.yaml
docker compose up -d --wait
```

That gives you, locally, an encrypted pgBackRest repository in `backup-s3` (a second SeaweedFS
standing in for off-site storage), continuous WAL archiving, a first full backup and a first
restore check within a minute, then the schedule below. Watch it with
`docker compose logs -f backup`; metrics are on the Pushgateway (`:9091/metrics`) and, with the
`observability` profile, in Prometheus (`/alerts`, group `backups`) and Grafana.

**Production checklist** (in `.env` or the orchestrator):

1. Repository on another machine or provider than the server: `BACKUP_S3_ENDPOINT` (host
   only, e.g. `s3.eu-central-1.amazonaws.com`), `BACKUP_S3_HTTPS_PORT=443`,
   `BACKUP_S3_REGION`, `BACKUP_S3_BUCKET` (create it first, private, ideally versioned),
   `BACKUP_S3_URI_STYLE` (`host` for AWS, `path` for most others),
   `BACKUP_S3_CA_FILE=/etc/ssl/certs/ca-certificates.crt`, and credentials
   `BACKUP_S3_ACCESS_KEY_ID` / `BACKUP_S3_SECRET_ACCESS_KEY` limited to that bucket. Then stop
   the local stand-in: `BACKUP_S3_LOCAL=0`. With `pnpm run deploy` (compose.prod.yaml) the env
   file carries all of this; see docs/deploy.md section 6.
2. `BACKUP_ENCRYPTION_PASSPHRASE`: long and random, set **before the first start** (it cannot be
   changed for an existing repository) and stored outside this server, e.g. in your password
   manager. Without it the backups cannot be decrypted.
3. App storage credentials for the object copy if they are not the local defaults:
   `BACKUP_APP_S3_ENDPOINT`, `BACKUP_APP_S3_REGION`, `BACKUP_APP_S3_ACCESS_KEY_ID`,
   `BACKUP_APP_S3_SECRET_ACCESS_KEY`, `BACKUP_APP_BUCKETS`.
4. Run the `observability` profile (or scrape the Pushgateway from your Prometheus) and route
   the alerts through [Alertmanager](observability.md).
5. Do one restore drill (below) and write down how long it took.

## Backups that survive server compromise

[ORGFOLD-163 · Safer installation](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-163/).
Off-site storage alone does not protect against a root intruder: the running backup container
holds its repository credentials. The current overlay expires pgBackRest backups and uses
`rclone sync` plus version pruning. Its ordinary writable repository is not an immutable
archive. Do not remove delete permissions from that existing job and assume it keeps working.

Keep an additional recovery copy controlled by another machine/account. One supported operator
arrangement is to copy a completed, verified backup and its required WAL/object data to a new
dated prefix in a separate S3 archive with versioning and default Object Lock retention.
Run that copy and retention from the backup machine, not the application server. Do not put
archive administration, delete, retention-change or governance-bypass credentials on the
application host. Set the retention window before the first copy and verify it on actual object
versions. Monitor failed copies and missed backups from outside the application server.

Object Lock protects specific versions. New versions and delete markers can still hide an
older version in an ordinary listing. A recovery procedure must select the known-good retained
versions and reconstruct a consistent repository before restoring. AWS's COMPLIANCE retention
cannot be shortened or bypassed during its protected period. GOVERNANCE retention needs careful
separation of bypass privileges. Verify equivalent behavior with an S3-compatible provider
instead of assuming its API implements these guarantees. See
[S3 Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html).

An append-only/no-delete writer is another design, but it is not a drop-in credential change
for this overlay. pgBackRest needs repository reads and metadata updates, automatic expiration
must be moved away from the writer, and the object job currently deletes/replaces keys. A
separate uploader must write new backup sets without overwriting existing ones. Give expiration
and purge rights only to a separately administered retention job. Do not describe a normal
read/write S3 key as write-only or ransomware-resistant.

Keep decryption material in an independent recovery vault. During a drill, simulate loss of
the application host and revocation of its credentials. From the recovery machine, prove that
the retained backup still exists, recover its matching WAL/objects, restore into an isolated
instance and check application data. Also test that the application host cannot delete or
shorten retention on a test archive object. These archive and monitoring arrangements are
operator configuration, not resources automatically provisioned by this starter.

## What is backed up

| Data                                                                                                                                                                                    | How                                               | Point in time            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------ |
| Postgres server, all databases: `app`, `temporal`, `temporal_visibility`                                                                                                                | pgBackRest: WAL archive + weekly full, daily diff | any second in the window |
| `glitchtip` (`glitchtip`), `umami` (`analytics`), `langfuse` (`llmops`), `postiz` (`marketing`), `twenty` (`crm`), `caldiy` (`booking`), `vaultwarden` (`vault`), `docmost` (`docmost`) | same: they live on the same Postgres server       | same                     |
| `chatwoot` (`support`): conversations, contacts, messages                                                                                                                               | same                                              | same                     |
| Any database a future profile creates on this server                                                                                                                                    | same, automatically                               | same                     |
| Buckets `attachments`, `ai-calls`, `langfuse`, `chatwoot`, `docmost` (`BACKUP_APP_BUCKETS`; missing = skipped)                                                                          | rclone, hourly encrypted copy + dated versions    | hourly                   |

When Paperclip is installed, the backup overlay includes its configured
`PAPERCLIP_S3_BUCKET` in backup and restore, including when you set a custom
`BACKUP_APP_BUCKETS` list. pgBackRest covers the `paperclip` database.

**Not backed up:**

- Monitoring history and Grafana changes in `grafana_data`. The release restores provisioned
  dashboards and data sources. Export any custom dashboards separately before a rebuild.
- **Analytics copy** (`dbhub_copy`, `dbhub` profile). This separate Postgres instance is
  disposable and excluded from the application's pgBackRest backup. Reload it from the approved
  export after rebuilding it. Keep the export procedure and its allowlist under version control.

- **Redis / Valkey**: rate-limit counters only, they rebuild themselves. GlitchTip's queue in
  Redis db 1 is lost too (events in flight).
- **Prometheus, Loki, Jaeger** (observability profile): telemetry, not customer data.
- Alertmanager silences and notification history. The receiver settings come from the deployment env.
- **Unlogged tables** on any database: Postgres does not write them to WAL, restores have them
  empty (the e2e test relies on this to prove the restore check fails on a difference).
- **ClickHouse** (`llmops` profile): Langfuse's traces and scores in the `clickhousedata`
  volume. Langfuse's Postgres database and its `langfuse` bucket are covered (above); losing
  ClickHouse loses trace history, not prompts or configuration. Back it up with ClickHouse's own
  `BACKUP ... TO S3` if that history matters.
- **Chatwoot's queue** (`support` profile): Sidekiq jobs in Redis db 2 (jobs in flight, e.g.
  a notification email, are lost). Its conversations and attachments are covered (above).
- **App builders** (docs/app-builders.md): OpenHands' `openhands_state` (settings, model keys,
  conversations) and `openhands_projects` (the code its agents write) volumes. Push the apps you
  keep to a git repository from OpenHands; that is their backup. bolt.diy keeps projects in the
  visitor's browser.
- **Personal agent** (docs/app-builders.md): Hermes' `hermes_data` volume (settings, sessions,
  memories, skills, schedules, the agent's files). If the agent's memory matters,
  `docker compose exec hermes hermes backup -o /opt/data/hermes-backup.zip` zips it (keys included:
  keep it private); copy that file off the server. `hermes import <zip>` restores it.
- **AI subscriptions**. The `llm-cli` login directory stays on the server. After a restore to
  another host, [sign in again](llm-providers.md#signing-in-over-ssh).
- **[Coding-agent consoles](coding-agents.md)**. The `t3code_home`, `paseo_home`, `paseo_workspace`,
  `bb_home` and `orca_home` volumes contain working files, threads, pairing state and agent logins.
  Push branches to the repository. Archive these volumes separately with encryption if you need
  unpushed changes or session history. A fresh home requires pairing and signing in again.
- **Paperclip** ([ORGFOLD-158](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-158/)):
  the `paperclip_data` volume contains local worktrees and runtime state. Archive it
  separately if you need to recover those files. The database and object bucket are
  covered by the overlay.
- **Managed staff workspaces** ([ORGFOLD-142](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-142/)):
  back up each generated `staff-<seat>-agent` separately with the same Hermes command.
  Restore a workspace only to its original organization, user, and membership. Before running
  `hermes import` on a fresh volume, make `/opt/data` writable by the image's `hermes` user.
  Keep the encrypted staff configuration and the deployment directory's private
  `staff-credential-bindings` file with the recovery material. The file preserves credential
  ownership when moving to a new server.
- **Test reports** (docs/test-reports.md): Allure's `allure_projects` volume and ReportPortal's
  own Postgres, OpenSearch and file volumes (`rp_postgres`, `rp_opensearch`, `rp_storage`,
  `rp_analyzer`). Test history can be rebuilt by the next CI runs; ReportPortal's dashboards,
  users and triage decisions cannot. Dump `rp_postgres` with `pg_dump` if they matter.
- **SEO research** (`openseo` profile, docs/marketing.md): OpenSEO's projects, trackers and
  accounts live in its own RustFS bucket (`openseo_storage` volume) and the secrets it generated
  at the first start in `openseo_config`; keep the two together. Stop the `openseo-*` services and
  copy both volumes if that history matters; upstream's own backup script expects its own service
  names and does not run against this stack.
- **Marketing profile files**: Postiz uploads (`postiz-uploads` volume, `STORAGE_PROVIDER=local`)
  and SerpBear's SQLite data (`serpbear-data` volume). Postiz's database is covered (above).
  Copy those two volumes yourself if they matter, or point Postiz storage at a bucket listed in
  `BACKUP_APP_BUCKETS`.
- **CRM attachments** (`crm` profile): files uploaded in Twenty (`twenty-data` volume,
  `STORAGE_TYPE=local`). Twenty's records (people, companies, deals, notes) are in the `twenty`
  database and covered (above). Set Twenty's `STORAGE_TYPE=s3` with a bucket in
  `BACKUP_APP_BUCKETS` if attachments matter. Bookings: Cal.diy from the `booking` profile keeps
  them in its `caldiy` database on this Postgres server (covered, above); a connected Cal.diy only
  if its database is here too, Cal.com Cloud under its own backups (docs/crm.md).
- **Solidtime files and keys** ([ORGFOLD-99](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-99/)):
  pgBackRest covers the `solidtime` database on the shared server. Back up `solidtime_storage`
  separately in encrypted storage. Restore that volume alongside the database before starting
  Solidtime. It holds local files, the application key and the Passport signing keys. The
  installer refuses to generate replacement keys when it finds an existing schema.
- **Vaultwarden's `/data` volume** (`vault` profile): its JWT signing key (`rsa_key.pem`; a new
  one only logs every client out once) and the icon cache. Every vault item, organization and
  user is in its `vaultwarden` database on this Postgres server (covered, above); attachments and
  Sends are switched off so nothing else lands on the volume (docs/secrets.md). A connected
  Bitwarden Cloud or Vaultwarden is under its own backups.
- Container images, `.env` and secrets: rebuild from git; secrets live in the vault
  (docs/secrets.md), which this backup covers when it runs here.
- The backup bucket itself: protect it with the provider's versioning / object lock and keep it
  in another account or region if you need to survive a compromised server.

## RPO and RTO

Measured with this repository's scripts (e2e numbers in the CI log of the `backup` job):

- **RPO (Postgres): at most `BACKUP_ARCHIVE_TIMEOUT` (60 s) of commits.** A busy server ships
  each 16 MB WAL segment as soon as it is full; a quiet one ships a partial segment every 60 s.
  Measured in the e2e runs: a commit on a quiet server reached the repository after 53-56 s.
- **RPO (objects): up to 1 hour** (`BACKUP_OBJECTS_CRON`, hourly). A file uploaded after the
  last copy (an app attachment, a Chatwoot attachment) can come back as a database row without
  its file.
- **RTO (Postgres)**, measured locally (repository on the same host, docs/STACK.md): a 784 MB
  database restored to a new instance in 24 s (the pgBackRest restore itself 14 s, about
  55 MB/s); the e2e in-place disaster restore of a small database, including stopping and
  starting the services, took 23 s on a GitHub runner and 33-56 s on a busy shared host. Off-site, restore time grows with database size over the
  download bandwidth: about 14 minutes for 10 GB at 100 Mbit/s, plus WAL replay since the last
  backup (at most a day of changes with daily backups). Measure your own with a drill.
- **RTO (objects)**: one `rclone copy` of every bucket, bounded by size and bandwidth.
- Backup window and retention: `BACKUP_RETENTION_FULL=4` weekly full backups, so point-in-time
  recovery reaches back three to four weeks; object versions `BACKUP_OBJECTS_RETENTION_DAYS=30`.

## Schedule and settings

| Variable                        | Default                                                                                         | Meaning                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `BACKUP_FULL_CRON`              | `0 2 * * 0`                                                                                     | full backup (Sunday 02:00, container time)                     |
| `BACKUP_DIFF_CRON`              | `0 2 * * 1-6`                                                                                   | differential backup, other days                                |
| `BACKUP_OBJECTS_CRON`           | `15 * * * *`                                                                                    | app bucket copy                                                |
| `RESTORE_CHECK_CRON`            | `0 4 * * 0`                                                                                     | restore check                                                  |
| `BACKUP_RETENTION_FULL`         | `4`                                                                                             | full backups kept (and the WAL they need)                      |
| `BACKUP_OBJECTS_RETENTION_DAYS` | `30`                                                                                            | overwritten/deleted object versions kept                       |
| `BACKUP_ARCHIVE_TIMEOUT`        | `60`                                                                                            | max seconds before a WAL segment is shipped                    |
| `BACKUP_PROCESS_MAX`            | `4`                                                                                             | parallel file transfers in backup/restore                      |
| `RESTORE_CHECK_TABLES`          | `app.public.{organization,user,projects,audit_log}`, `chatwoot.public.{conversations,messages}` | row counts compared (tables of a missing database are skipped) |
| `RESTORE_CHECK_TOLERANCE`       | `0.05`                                                                                          | allowed relative difference per table                          |

Alert thresholds in `infra/otel/alerts.yml` assume these schedules; change both together.

## Commands

From the checkout used to manage a remote installation, run `pnpm run infra -- backup` for a
full Postgres backup and an app bucket copy. Run `pnpm run infra -- verify-backup` to compare a
scratch Postgres restore with the source. Append the environment name when it differs from
`production`. The commands use the installation's encrypted environment. Stack displays
both commands when the server uses the overlay.

After updating an existing installation to a release with these commands, refresh the backup
sidecar from its deploy directory. This uses the project's installed `.env` and holds the
deployment lock through the refresh:

```sh
(
  unset COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_DISABLE_ENV_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES
  flock .deploy.lock docker compose --env-file .env up -d --build --no-deps --wait backup
)
```

The updated sidecar serializes manual and scheduled runs that use the same scratch directory
or object repository.

```sh
pnpm run backup:now                       # full backup now (-- --type diff|incr for smaller ones)
pnpm run restore                          # latest state -> NEW instance on :5433 (RESTORE_POSTGRES_PORT)
pnpm run restore -- --target-time 2026-11-07T09:59:00Z   # point in time -> new instance
pnpm run restore -- --in-place --yes-overwrite-live [--target-time ...]   # replace the live database
docker compose exec backup /backup/bin/restore-check.sh   # restore check now
docker compose exec backup /backup/bin/objects.sh backup  # object copy now
docker compose exec backup /backup/bin/objects.sh restore # copy objects back into the app buckets
docker compose exec backup pgbackrest info                # backups, WAL range, sizes
```

The new instance (`postgres-restore`, `restore` profile) has its own volume, never archives and
leaves the live server alone: query it, `pg_dump` what you need from it, then remove it with
`docker compose --profile restore rm -sf postgres-restore`. A new restore replaces the previous
copy.

## Restore step by step

**Someone deleted or broke data (the server is fine).** Recover the rows from a copy:

1. Find the time just before the mistake (audit log, API logs in Loki, Temporal history). Times
   are ISO 8601 with a zone, e.g. `2026-11-07T09:59:00Z`.
2. `pnpm run restore -- --target-time <time>`; it prints the connection string of the copy.
3. Check the copy (`psql postgres://postgres:postgres@localhost:5433/app`), then move the rows
   back, e.g. `pg_dump --data-only -t <table>` from the copy into a staging table on the live
   database and merge them. Do not point the app at the copy.
4. `docker compose --profile restore rm -sf postgres-restore`.

**The whole database must go back in time** (bad migration, corrupted data everywhere):

1. Restore a copy at the target time first (as above) and confirm it is the state you want.
2. `pnpm run restore -- --in-place --yes-overwrite-live --target-time <time>`. It stops every
   running service except the backup storage, restores into the live data directory, starts
   Postgres on a new timeline, waits for recovery and starts the services again.
   **Everything written after the target time is gone** (it stays in the repository until
   retention removes it, so a second restore to a later time is still possible).
3. `pnpm run backup:now`, then `docker compose exec backup /backup/bin/restore-check.sh`.

**The server or its disk is gone** (the repository is off-site):

1. New server, same repository checkout, same `.env` (including `BACKUP_ENCRYPTION_PASSPHRASE`
   and the `BACKUP_S3_*` settings). For the local `backup-s3` stand-in this only works while its
   volume survives; that is why production uses off-site storage.
2. `docker compose up -d --wait s3` (empty app storage), then
   `pnpm run restore -- --in-place --yes-overwrite-live` (latest state; the data volume is
   created empty and filled from the repository).
3. `docker compose exec backup /backup/bin/objects.sh restore` (app buckets).
4. `docker compose up -d --wait`, sign in, check recent data. Then `pnpm run backup:now`.

This exact sequence (minus the new server) runs in CI on every push: `scripts/backup-e2e.sh`.
Run it locally with `./scripts/backup-e2e.sh` (own compose project and ports 2753x/2759x, torn
down at the end, `KEEP=1` to keep it).

## When an alert fires

- `BackupMetricsMissing`: the overlay is not running, or the Pushgateway lost its volume. Check
  `docker compose ps backup pushgateway`; `docker compose restart backup` re-pushes the backup
  state, `restore-check.sh` the restore check.
- `BackupTooOld`, `BackupFailed`: `docker compose logs backup`. Usual causes: repository
  unreachable or credentials, disk full, a long-running full backup.
- `WalArchiveFailing`: `docker compose logs postgres | grep archive`. Fix the repository access
  quickly: until then `pg_wal` grows and point-in-time recovery stops at the last archived
  segment. `docker compose exec backup pgbackrest check` confirms the fix.
- `BackupStatusStale`: the sidecar died; `docker compose up -d backup`.
- `RestoreCheckFailed`: the log line names the failing check (`docker compose logs backup`).
  A row-count difference beyond tolerance right after heavy writes can be a false positive;
  rerun the check. A failed restore or a missing database is real: fix it before anything else.
- `RestoreCheckTooOld`: the weekly check has not succeeded in 35 days; run it by hand.

# 0034. Let the host pull an approved official release

Accepted 2026-12-31 for unmodified installations.
[ORGFOLD-98, Stack console](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)

## Context

ADRs 0016 and 0032 put deployment authority on the management machine. That boundary
protects the host and the age key, but even a routine patch requires someone with a
checkout and SSH access. An operator should be able to review the notes, approve once
and see the outcome after the application restarts.

## Decision

Allow one operation behind `console-update`, off by default. A systemd timer installed by
the bootstrap administrator runs as the deploy user. Only that user needs Docker access.
The API and web receive no new host capabilities. The updater exchanges typed messages
through a short-lived CLI inside the API container. The database holds one installation-wide
offer, approval, phase and last outcome. Component plan claims and release approvals lock
that same row. The approval requires an operator's recent two-factor sign-in and records
the reviewed manifest, configuration revision, target commit and image digests in the audit.
An unclaimed approval expires ten minutes after approval, independently of the last
host report. The API view, host poll, first progress transition, management deploy and
plan claim check expiry under the same row lock. Started work has no time limit on its
claim because the host might already have changed the installation.

The host treats even an approved row as untrusted. It resolves the release again under the
deploy lock from the repository and registry in its root-owned configuration. It checks
the verified snapshot, running images, official digests for both releases and strict
version increase. It uses only locally resolved inputs to stage files and launch probes.
A compromised API could request an eligible official upgrade or misreport status.
Letting it select a registry, Git ref, command or deployment directory would grant it
control of the Docker host. The trust boundary includes the upstream release publishers
and the administrator who installs the updater.

## Consequences

The timer invokes the same deploy, accept and rollback paths as the management CLI.
It reuses the installed configuration. Missing settings, contract migrations, custom
images, source builds and absent backups require the management path. No approval can
skip the backup. The timer runs the installed catalog checks before staging or backup
and reports failing component IDs. It runs the target checks before acceptance.
The rollback command already probes the restored application. Its success and the
restored manifest determine recovery, so a provider outage cannot turn a healthy
rollback into a failed one. Expand migrations stay applied.

A private host journal survives API downtime. After interruption the timer resolves the
pending attempt from the journal and release files without retrying the migration.
A failed rollback stops further updates. See [recovery](../deploy.md#console-approval-and-recovery).
The management checkout checks for a newer console release when it can reach the
deployment directory before bootstrap. The check under the deploy lock is mandatory
even when that directory was unreachable. Refresh the installed scripts explicitly
when the updater protocol changes.

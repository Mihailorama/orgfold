# Install Orgfold

One command on your Mac (or Linux machine) takes a fresh VPS to the running, verified stack:
it asks a few questions, prepares the server, writes the encrypted settings, deploys and checks
every component. Re-run it any time: it shows what would change and keeps everything it already
generated. Decision and alternatives: [ADR 0032](adr/0032-infra-setup.md). The deploy it drives:
[deploy.md](deploy.md).

## Start on a Mac

Have your VPS address and administrator login ready. Open Terminal and run the setup command
provided with the Orgfold release. It prepares the Mac, then asks you where to install Orgfold.
The first run sets up the database and file storage on your VPS automatically.
Choose the temporary web address and set up email later if you do not have a domain or mail
provider yet. At the end, open the private one-time link in your browser.

For a checkout of this repository, use `bash scripts/setup-mac.sh`. Release instructions can point
the same launcher at the full GitHub commit and published tag using `--ref <commit> --version <tag>`.
The command downloads the matching source archive and container images. A Git checkout can also
build images on the server. The launcher prepares the local runtime and dependencies without administrator
access or Homebrew. Node, SOPS and age downloads are pinned by checksum. The package manager comes
from the project manifest. See [ORGFOLD-89](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-89/)
and [ORGFOLD-131](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-131/).

## Installation details

- **A server**: Debian 12+ or Ubuntu 22.04+, 4 GB RAM or more (the plan prints what your choices
  need), a public IP, and SSH as `root` (or a user with passwordless `sudo`). A password is fine:
  you type it once into OpenSSH, the tool never sees it.
- **An app address**. Leave it blank in interactive setup to derive a temporary `sslip.io`
  address from a single public IPv4 target (ORGFOLD-130). Alternatively, point your domain
  and the required service subdomains at the server. Setup checks DNS before provisioning.
- **On your machine**: OpenSSH and an SSH key. If you do not already have a key,
  `ssh-keygen -t ed25519` creates one. On a Mac, the launcher prepares the rest. When running
  the infrastructure command directly, install Node 22.18+, pnpm, SOPS and age separately.
- For each component you **connect** rather than install: its URL and credentials (SMTP server,
  managed Postgres or S3, PostHog key, LLM provider key).

For a first installation with no mail provider, choose **Do it later** when setup asks for SMTP.
The interactive installer prints a private, one-use sign-in link for the first configured
operator (ORGFOLD-130). Open it within five minutes. If it expires before use, run the installer
again or issue a new link on the server from the deploy directory:

```sh
docker compose exec -T api node apps/api/src/bootstrap-owner.ts
```

Treat that terminal output as a sign-in credential. The link takes you to Security after sign-in.
Set up two-factor authentication and add a passkey so you can sign in again while email is
deferred. Choose **Open Stack** to see which setup steps you can do later: domain, email and
payments. Connect email to enable emailed codes and invitations.

## Run the infrastructure command directly

```sh
pnpm i
pnpm run infra                # environment "production"; `pnpm run infra -- staging` for another
```

(`pnpm setup` is a pnpm built-in, hence `run infra`.)

Rather talk it through? In Claude Code, `/setup-infra [environment]` asks the same questions in
the chat, recommends choices for your case, writes `deploy/setup/<env>.answers.json` and explains
the `plan`. It never asks for a secret. Use `pnpm run infra -- <env> --answers deploy/setup/<env>.answers.json`
to apply the prepared first-install answers and enter secrets in the terminal.

Setup asks only for the base. Add other components later from Stack or with
`pnpm run infra -- add <component>`. [ORGFOLD-98](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)

1. The product: its name (the app's `APP_NAME`) and a sentence or two about it, and your e-mail:
   the operator console's admin (`OPERATOR_EMAILS`, docs/admin.md).
2. Connect an AI model after setup. Use **Stack → Model** for the planner's provider API key or a supported
   ChatGPT or Claude CLI subscription. The subscription bridge runs in llm-cli on the Orgfold
   server and sends requests to the vendor. For self-hosted inference, run the model on a separate
   GPU server, on your own infrastructure or with a GPU hosting provider. Run
   `pnpm run infra -- add llm` to configure that endpoint from the management checkout. Staff
   workflows that call tools need a provider endpoint with tool calling. See
   [model providers](llm-providers.md) and [staff workspaces](app-builders.md).
3. The server's address (IP, host name or an alias from `~/.ssh/config`), the admin user, and the
   [staff workspace and peak session counts](#size-staff-agent-sessions).
4. The app's address. Setup uses the operator's email for the temporary address it derives from
   the server's public IPv4. For a domain you control, enter the email for public TLS or choose
   `internal` for an intranet that trusts Caddy's local CA.
5. Postgres and S3 (install on the server or connect yours). Connect mail now or choose
   **Do it later** and use the one-time owner setup link. With Postgres on the server, you can
   also connect [off-site backups](backups.md#connect-a-bucket-in-setup). Enter secrets in hidden fields.
6. For a new interactive setup, the default is to build API, worker and web images from the
   checkout's committed Git revision on the target server (ORGFOLD-134). Commit product
   changes before setup. The installer transfers the committed source over SSH and records
   the built image IDs in the release manifest for rollback. This needs Git on the operator's
   machine and build resources on the target. It does not need a GitHub Packages token.
   For unattended setups, set `images.source` to `server` in the answers file to use this path.
   Existing answers without that setting still use registry images. Select `registry` to use
   the newest `v*` release, `images.repo` to select the repository, and `images.version` to pin
   a release. The optional Cal.diy image in server-build mode comes from the upstream release.

The run ends with a receipt: what is installed and where, what is connected, and what is not
added yet with the command that adds it. Each component below can be added later: **install** it
on the server, **connect** one you already have, or **skip** it.

| Component | Install (on the server)                 | Connect                                                 | Skip                         |
| --------- | --------------------------------------- | ------------------------------------------------------- | ---------------------------- |
| Postgres  | Postgres 17 (`db` profile)              | owner URL, app URL, Temporal's role                     | -                            |
| S3        | SeaweedFS (`s3` profile), `s3.<domain>` | endpoint, bucket, keys (AWS, R2, ...)                   | -                            |
| SMTP      | -                                       | `SMTP_URL`, verified sender                             | First sign-in via setup link |
| Backups   | -                                       | Private off-site S3 bucket for Postgres and files       | No automatic backups         |
| Analytics | Umami (`analytics`), `umami.<domain>`   | PostHog key and host                                    | off                          |
| LLM       | -                                       | Provider API, CLI subscription or separate GPU endpoint | AI features off              |
| Langfuse  | `llmops` at `langfuse.<domain>`         | HTTPS address and both project keys                     | No Langfuse traces           |
| Vault     | Vaultwarden (`vault`), `vault.<domain>` | Bitwarden Cloud or your Vaultwarden                     | -                            |
| CRM       | Twenty (`crm`), `crm.<domain>`          | your Twenty: address and API key                        | no CRM                       |

For **backups**, choose **Connect an existing bucket** during setup or run
`pnpm run infra -- add backups` later. Use a separate bucket on another host. Setup asks for
the hostname, HTTPS port, region, bucket name, addressing style and two access keys. It reserves
320 MiB on the server for the scheduler and Pushgateway. With **Skip off-site backups** and
no manually configured overlay, setup warns and deploys with `--skip-backup`. For managed
Postgres, configure recovery with your database provider.
[ORGFOLD-86 · Off-site backups](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-86/)

### LLM tracing with Langfuse

Run `pnpm run infra -- add langfuse` after base setup. **Skip** is the default.

**Install** needs local Postgres and SeaweedFS. Point `langfuse.<app domain>` at the server
and use publicly trusted HTTPS for the app and Langfuse. Sign in through Orgfold as an
operator with two-factor authentication. Setup creates the project and its keys automatically.
Allow about 1.9 GiB of extra RAM in the plan. The three persistent services have a combined
4 GiB ceiling. See [sizing and storage](STACK.md#llm-ops-tiers-adr-0009).

**Connect** uses an existing project. Enter its HTTPS origin without a trailing slash,
then its public and secret keys. Both keys stay out of the answers file. For unattended
setup, supply `components.langfuse.mode=connect` and `components.langfuse.LANGFUSE_HOST`
in the answers and pass `INFRA_LANGFUSE_PUBLIC_KEY` and `INFRA_LANGFUSE_SECRET_KEY` securely.
Changing the origin requires both keys again.

Data exports and deletions reach only the Langfuse project in use now. Before you skip Langfuse
or switch to another project, delete the old project's traces or move them, or later deletion
requests miss them ([privacy.md](privacy.md)).

With a custom `HTTPS_PORT`, setup writes the app's address to `BETTER_AUTH_URL`. Change both
when you change the port.

Both modes send worker traces to Langfuse. PostHog runs independently. When data must stay
on the server, choose **Install** and leave PostHog off. Setup and `pnpm run infra -- verify`
check `/api/public/health`, send one empty span named `orgfold.selfcheck` through the worker's
OTLP exporter and look up its trace ID in the project. This check makes no model call.
[🟡 P1 · ORGFOLD-86 · Langfuse setup](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-86/)

### Application storage

For managed **application S3**, enter the complete endpoint, including any path prefix, for example
`https://storage.example.com/storage/v1/s3`. Enter the complete browser upload endpoint too.
The browser origin is derived automatically. Allow the app origin in the storage service's CORS
configuration and make the configured attachments and AI content buckets available to the service
credentials. `S3_BUCKET` holds attachments and privacy exports. `AI_CONTENT_BUCKET` holds AI
request and response objects. See [ORGFOLD-99](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-99/).

To set the optional company logo, add `product.logoUrl` to the setup answers. Use a public HTTPS
image URL on the configured storage origin, which must differ from the app origin. Leave out
query parameters and credentials. Allow GET from the app in the storage service's CORS
configuration. Keep the image outside the private attachments and AI-content buckets.
The sign-in page, operator console
and Stack use this logo at runtime, so all installations can share the same release images.
Set `product.logoUrl` to an empty string to restore the first-letter mark.
[ORGFOLD-98](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)

For **Supabase**, choose **Connect** for Postgres and S3. Put Orgfold in a dedicated database
that is outside the schemas and database served by the Supabase Data API. Use direct Postgres
connections for migrations, the app and Temporal. The migration role needs to create and grant
roles and own the app schema. Use a separate restricted app login, and give the Temporal setup
role permission to create its persistence databases. Keep the storage API on its own database
configuration. Use the full S3 protocol endpoint and S3 credentials from Supabase Storage.
Orgfold continues to manage its own application accounts.
[Supabase database connections](https://supabase.com/docs/guides/database/connecting-to-postgres)
and [Supabase S3 protocol](https://supabase.com/docs/guides/self-hosting/self-hosted-s3).

### Browser uploads through a self-hosted Supabase gateway

The worker's S3 check uses server credentials. After connecting storage, upload a small file from a
project and download it again. The browser sends a cross-origin `OPTIONS` request before it can
`PUT` to the signed URL. If your gateway returns 404 on that request, add CORS at the gateway
serving `S3_PUBLIC_ENDPOINT`. Keep the full `/storage/v1/s3` endpoint in the setup answers.

For a Caddy gateway, add these directives inside its existing storage site block, before the
storage proxy. Replace `https://app.example.com` with the exact Orgfold app origin:

```caddyfile
@orgfoldUploadPreflight {
  method OPTIONS
  path /storage/v1/s3/*
  header Origin https://app.example.com
  header Access-Control-Request-Method PUT
}
handle @orgfoldUploadPreflight {
  header {
    Access-Control-Allow-Origin https://app.example.com
    Access-Control-Allow-Methods PUT
    Access-Control-Allow-Headers Content-Type
    +Vary Origin
    +Vary Access-Control-Request-Method
    +Vary Access-Control-Request-Headers
  }
  respond 204
}
@orgfoldUpload {
  method PUT
  path /storage/v1/s3/*
  header Origin https://app.example.com
}
header @orgfoldUpload {
  >Access-Control-Allow-Origin https://app.example.com
  +Vary Origin
}
```

Keep the existing storage proxy and its signing headers in place. Verify an upload and download
from the deployed Orgfold page after the gateway reload.
[ORGFOLD-99](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-99/)

See [config/components.json](../config/components.json) for other components.
Entries marked `available: false` are still pending. The plan compares the choices with the
server's RAM using `mem_limit` sums or measured usage for Langfuse ([STACK.md](STACK.md)). The limits
are ceilings: idle use is about a third of them, so a sum above the server's RAM is a recommendation
to grow, not a stop. Start on the server you have; when load or new components need more, resize it
at your provider (the data stays on its disk) or run a heavy component (CRM, support) on a second
server and connect it.

### Size staff agent sessions

The installer asks how many employees need an agent workspace and how many sessions they expect to
run at once. Enter `0` if you aren't planning employee workspaces. For unattended installation, add
`"staffSizing": { "seats": 10, "peakSessions": 4 }` to the answers file. Re-run the plan when the
team or expected peak changes. Existing managed assignments still count toward the RAM estimate.
Count all simultaneous sessions across the team. This may exceed the number of workspaces when
one employee runs multiple sessions. Sessions in a workspace share its memory limit.

The plan shows a separate estimate for an agent-session host and an estimate for sharing the
business server. Each managed workspace includes Hermes and its sign-in proxy. The RAM estimate
covers their container limits with host headroom. The starting CPU estimate is one vCPU per
simultaneous session, at least two for the session host, plus two for the business stack when
shared. These are planning assumptions. Measure representative CPU, memory and disk I/O with
the site's normal traffic, CRM and database running. The peak input does not limit concurrency.

Even with Anthropic or OpenAI API inference, the harness and its tools use CPU, memory and storage
where the sessions run. Consider a separate CPU server to isolate this workload from critical
business services. The wizard estimates the host but does not provision a remote session host.
Self-hosted model inference uses a separate GPU server with [its own sizing](llm-providers.md#on-prem-and-self-hosted-models).
[ORGFOLD-142](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-142/)

### If the server already runs services

Before changing the firewall, setup lists TCP and UDP listeners and running Docker containers.
It keeps SSH, TCP 80/443 and UDP 443 open. Loopback listeners stay local. If setup finds
another port or an unrelated container, it stops for review even with `--yes`.

Use a dedicated server if possible. To keep an existing service publicly reachable, review the
list and rerun with the exact host ports and protocols you intend to expose. For example, for
a UDP service and a second HTTPS site, run

```sh
KEEP_PORTS="51820/udp 8443/tcp" pnpm run infra
```

For unattended runs, put `"keepPorts": "51820/udp 8443/tcp"` inside `server` in
`deploy/setup/<env>.answers.json`. The environment variable overrides that setting. A successful
interactive run saves the selection. Each run checks the list again. Missing approvals and
entries with no matching listener or Docker publication stop setup.

Use the **published host port** for Docker. For example, approve `8443/tcp` for `8443->443/tcp`.
Move or stop unrelated containers without an extra published port before continuing. Setup
recognizes its own Compose containers by the deploy directory. An exception allows public
traffic through both ufw and the Docker forwarding guard. Never approve a private service.
Removing an entry from the answers does not delete existing firewall rules. Review those
rules separately when retiring a service. A port exception does not configure VPN routing
or resolve a conflict with Caddy on 80 or 443. See [server installation defaults](security.md#server-installation-defaults).
[ORGFOLD-132](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-132/)

## What happens

1. **Preflight** checks the tools on this machine and where the app's web address resolves.
2. **Review** shows the target server, web address, admin email, services, and how the team will
   sign in. Choose **Install Orgfold** to prepare the server and run the checks. **Cancel** exits
   cleanly and leaves the server and saved settings as they were. The first run creates the
   encryption key and updates `.sops.yaml` after you confirm. For a technical preview with profiles
   and environment key names, run `pnpm run infra -- plan`.
   [ORGFOLD-145](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-145/)
3. **State**: `deploy/setup/<env>.answers.json` (choices, hosts, URLs, never a secret) and
   `deploy/env/<env>.enc.env` (every setting and secret, encrypted with sops; values generated with
   `crypto.randomBytes` and piped into sops on stdin, never written in plain text). Commit both.
4. **Server bootstrap** over `ssh ... sh -s` (`deploy/setup/bootstrap.sh`), each step checked
   before it acts: your key for the admin (`ssh-copy-id`, only if a password is all there is),
   Docker Engine and Compose from Docker's apt repository, a `deploy` user in the `docker` group
   with your key, the deploy directory, a firewall for SSH, web traffic and
   [approved extra ports](#if-the-server-already-runs-services). The SSH
   ports kept open are the one you connected to plus every port sshd and a socket-activated
   `ssh.socket` listen on; if none can be found the firewall is not turned on. Docker's apt key is
   checked against its published fingerprint. Only after a key login as `deploy` works does it
   turn password login off (an sshd drop-in sorted before cloud-init's `50-cloud-init.conf`,
   checked with `sshd -T`). Root keeps key-only login (`prohibit-password`, not `no`): every run
   bootstraps again as the admin, and the deploy user has no sudo.
5. **Deploy**: `scripts/deploy.mjs` with the release's digests (resolved from the registry's HTTP
   API), then the after-deploy steps: Umami's default `admin`/`umami` login is replaced by
   `UMAMI_ADMIN_PASSWORD`; until then its site answers 503 (`sites/umami.ready` opens it).
6. **Vault**: with the vault installed or connected and `node scripts/vault.mjs status` unlocked,
   generated values except the backup passphrase go to the item `app/<env>` (`put`, or `replace` after a
   rotation). You approve each in your terminal; values travel on stdin only. The answers file
   keeps a fingerprint per saved key (`vaultPushed`, a truncated SHA-256, never a value), so a
   run that stopped early saves the rest next time.
7. **Verify**: the deploy's health probe through Caddy, then each component's check on the
   server: `python -m worker.selfcheck s3` (put/get/delete), `smtp` (one test mail to the sender
   address, only on the first run, when the SMTP settings change, or with `--mail`), `llm` (a one-token call through the AI gateway, logged in `ai_calls`), Postgres,
   Umami and Vaultwarden health, Langfuse health and a synthetic trace, and
   `pgbackrest check` for connected backups.
   `pnpm run infra -- verify` runs them again any time. The LLM
   check needs an organization (the call is billed to it): sign up, then
   `pnpm run infra -- verify --org <organization id>`.

## Re-runs and changes

Run the same command again: the answers are the defaults, secrets already in the env file are
kept (you are asked whether to keep each connect secret), and the plan shows only what changes.
In server build mode, the target reuses locally built images for the same Git commit and build
arguments while those images are available.
Generated values (database passwords, `BETTER_AUTH_SECRET`, S3 keys) stay unless you rotate one:

```sh
pnpm run infra -- --rotate BETTER_AUTH_SECRET      # a new value; signs everyone out
pnpm run infra -- add analytics                    # answer for one component, then apply
pnpm run infra -- apply <plan id>                  # a plan approved on the Stack page (docs/admin.md)
pnpm run infra -- plan                             # what a run would change; touches nothing
```

`--rotate` accepts only keys the server applies again (`install.rotate` in the catalog):
`BETTER_AUTH_SECRET`, `DATABASE_URL` (the migration sets the role's password), `VAULT_DB_PASSWORD`
and `UMAMI_DB_PASSWORD` (their one-shots set it), `UMAMI_APP_SECRET`, `LANGFUSE_DB_PASSWORD`,
`SSO_LANGFUSE_SECRET` and `LANGFUSE_NEXTAUTH_SECRET`. It refuses the rest:
`POSTGRES_PASSWORD` (Postgres keeps its first password: `ALTER ROLE postgres` first, then edit the
env with `sops edit`), `UMAMI_ADMIN_PASSWORD` (change it in Umami), `WEBHOOK_ENCRYPTION_KEYS`
(add a key in front instead, docs/public-api.md), the S3 keys. Settings you added by hand
(`sops edit`) and that no component owns stay as they are.

If `deploy/env/<env>.enc.env` is missing while its answers file exists or the server already has
a `.env`, the run stops instead of generating new secrets that would replace the live ones:
restore the file from git or a backup (and the age key), or rebuild it from the vault item.

## Connect time tracking and internal IT support

With [ORGFOLD-99](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-99/), Stack can install Solidtime
or connect to an existing Solidtime instance and GLPI portal.

- **Solidtime:** choose **Time tracking (Solidtime)** or run `pnpm run infra -- add solidtime`.
  For **Connect**, enter the instance's HTTPS origin and a personal API token from its profile
  settings.
  `pnpm run infra -- verify` checks that the account can authenticate. For the report in
  **Stack → Hours by client and project**, set `SOLIDTIME_REPORT_ORG_ID` to the Solidtime
  organization UUID in the encrypted environment and re-run setup. Use an account that can see all
  entries in that organization. The report includes completed entries whose start is in the last
  30 complete UTC days. The report is read-only. [Solidtime API access](https://docs.solidtime.io/user-guide/access-api)
- **Solidtime self-hosted:** select **Install** with the on-box Postgres and operator sign-in gate
  enabled. The installer runs the upstream HTTP, scheduler and queue containers and creates a
  separate database and role on the shared Postgres server. Open the configured
  `time.<app-domain>` host from Stack. The perimeter uses Orgfold operator sign-in, and Solidtime
  keeps its own account and session. The upstream native OIDC extension is in its
  [On-Premise Business plan](https://github.com/solidtime-io/solidtime/releases/tag/v0.23.0).
  Run these commands from the deployment directory on the server. The first prompts for a
  password and marks the account verified without SMTP. Run the second once before issuing the
  first API token.

  ```sh
  docker compose exec solidtime sh -ec 'export APP_KEY="$(cat storage/.orgfold-app-key)"; php artisan admin:user:create "$1" "$2" --ask-for-password --verify-email' user 'Your Name' you@example.com
  docker compose exec solidtime sh -ec 'export APP_KEY="$(cat storage/.orgfold-app-key)"; php artisan passport:client --personal --name="Solidtime API" --no-interaction'
  ```

  Sign in to Solidtime, create a personal token from your profile, then put it in
  `SOLIDTIME_API_TOKEN` and set the organization UUID in the encrypted environment as above.
  Automatic Solidtime telemetry and update checks are disabled. Keep the `solidtime_storage`
  volume with your database backups as described in [Backups](backups.md).
  Each deployment of installed Solidtime uses the current company SMTP sender and transport
  for invitations and password resets. A plain `smtp://` URL requires STARTTLS by default.
  `smtps://` uses TLS from the start. Credential-free `?tls=none` is supported for a local
  mail catcher. With SMTP skipped, Solidtime continues to capture messages in memory.
  [ORGFOLD-98](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)
  [Solidtime Docker guide](https://docs.solidtime.io/self-hosting/guides/docker)
- **Send hours to CRM:** with the Twenty connector configured, add `SOLIDTIME_CRM_COMPANIES`
  to the encrypted deployment environment as a JSON object mapping each Solidtime client UUID
  to its existing Twenty company UUID. Re-run setup. In **Stack → Hours by client and project**,
  use **Send to CRM** next to a mapped client and confirm the destination. The worker attaches one
  note with that client's displayed period and project hours. Unmapped clients and billing
  amounts are excluded. A changed report needs a new confirmation. The console confirms
  queueing, and the `CrmSyncWorkflow` shows delivery status in Temporal. After a terminal failure,
  confirm the report again to retry without duplicating an existing note.
- **GLPI:** choose **Internal IT service desk (GLPI)** or run `pnpm run infra -- add glpi`.
  Enter the existing portal's HTTPS URL. Verification checks whether the portal responds.
  Operators can open the portal from Stack. Staff use the portal URL directly and sign in
  with their GLPI accounts. [GLPI ticketing](https://www.glpi-project.org/en/ticketing-tool/)

## Non-interactive (CI, managed setups)

```sh
INFRA_SMTP_URL=... INFRA_ANTHROPIC_API_KEY=... \
  pnpm run infra -- --answers deploy/setup/production.answers.json --yes
printf 'SMTP_URL=...\n' | pnpm run infra -- --answers a.json --yes --secrets-stdin
```

`--yes` asks nothing: secrets of connected components come from `INFRA_<KEY>` variables or from
`KEY=value` lines on stdin, otherwise from the existing env file; a missing one stops the run
before anything changes. It needs a key login as the admin already (no `ssh-copy-id`), sets
`SOPS_AGE_RECIPIENTS` or a real key in `.sops.yaml`, and skips the vault step. `DEPLOY_ENV_FILE`
and `DEPLOY_SSH_CONFIG` point at another env file or ssh config. Subscription logins: `INFRA_LLM_CLI_CLAUDE_TOKEN`
(the `claude setup-token` token) or `INFRA_LLM_CLI_CODEX_AUTH` (Codex's `auth.json`, base64).

## When a run fails half-way

The installer updates the local answers and encrypted environment only after the target
passes verification. When an ordinary setup fails after deployment begins, it prints the
paths to its encrypted candidate and matching answers. Keep both while resolving the failure.
To reuse the candidate's generated credentials, run setup with `DEPLOY_ENV_FILE` set to that
candidate and `--answers` set to the printed answers file. Keep the resulting verified files.

- **ssh fails**: `ssh root@<server>` by hand first. An unknown or changed host key stops the run
  (also with `--yes`): compare the fingerprint with your provider's console, accept it once by
  hand; a changed key is a real warning, find out why before you remove the old one from
  `~/.ssh/known_hosts`.
- **Locked out after hardening** (should not happen: it checks the key login first): use your
  provider's web console, remove `/etc/ssh/sshd_config.d/01-infra.conf`, reload ssh.
- **DNS**: Let's Encrypt fails while the records do not resolve; the run stops before deploying.
- **Deploy failed**: see [deploy.md](deploy.md) section 4; `pnpm run deploy -- <env> --status`,
  `--rollback`.
- **A check failed**: the line names the component; `ssh deploy@<server>`,
  `cd /opt/<project> && docker compose logs <service>`.

## Back up the age key

**The age private key is the single point of loss.** Every secret of every environment is
encrypted to it (`~/.config/sops/age/keys.txt`, or `SOPS_AGE_KEY_FILE`). Without it nobody can
decrypt `deploy/env/`, redeploy or rotate anything, and the server's copy (`.env` on the server)
is then the only one left. Right after the first run:

- copy the key file into your password manager (or the vault) and onto offline media;
- add a second recipient (a teammate's or an offline key) to `.sops.yaml` and run
  `sops updatekeys deploy/env/<env>.enc.env`;
- for CI deploys, a separate CI key (docs/deploy.md "GitHub Actions").

## Tests

`node --test scripts/infra.test.mjs` (in `pnpm check`): catalog check, answers validation, env
rendering and the dry-run plan, and that no generated value is printed. `pnpm check:components`
fails when a compose profile or an `example.env` key has no catalog entry.

`deploy/setup/e2e.sh` (workflow `Infra e2e`, on `main`, nightly-style manual runs and PRs labelled
`infra-e2e`; it builds the images and runs a whole server, too heavy for every PR) starts a fresh
Ubuntu container with sshd, root with a password, cloud-init's sshd drop-in and no Docker
(Docker-in-Docker, the Kamal integration-test pattern). The plan first sizes ten workspaces and
fifteen peak sessions using the initial SSH admin, then confirms the fixture is still uninstalled.
CI runs one fixture with a local registry and Mailpit and one with product images built on the
target and SMTP deferred. Both run setup twice, verify the env file survives the retry, run
`infra verify`, and check key-only SSH, the firewall and HTTPS. The registry fixture verifies
email delivery. The source-build fixture checks pinned image IDs and the first owner's single-use
sign-in. Use `INFRA_E2E_SOURCE_BUILD=1` and `INFRA_E2E_DEFER_SMTP=1` to run the latter locally.
Not covered: `ssh-copy-id` with a typed
password, real ACME certificates and DNS, the interactive questions, the vault push, the LLM
check against a real provider, macOS as the operator machine.

## Next

- `npm create saas-agent@latest`: a separate `create-saas-agent` package that clones the
  template, installs and starts this wizard (deferred, docs/TODO.md).
- A managed offering (we run it for you) uses the same answers file and `--yes`; it is not part of
  this repository.

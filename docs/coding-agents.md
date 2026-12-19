# Develop your product with coding agents

Open **Stack → Coding-agent consoles** and choose a console. Each installation gives a trusted
team one shared workspace on the server. Everyone with access can work with the same code,
terminals, agent sessions and signed-in accounts. Use separate installations for teams that
need different access to repositories or credentials.

- **T3 Code** (`t3code`) lets you switch between Claude Code and Codex threads and review diffs
  in a paired browser. This unofficial integration is independent of T3 Tools, Inc.
- **Paseo** (`paseo`) runs parallel worktrees behind a shared password.
- **bb** (`bb`, alpha) gives staff a browser IDE and an HTTP API. The staff gate is its only login.
- **Orca server** (`orca`) keeps sessions running for a paired desktop client over an SSH tunnel.

## Install a console

The stack owner can review the proposed installation in **Stack** and run the command shown
there. Alternatively, from the checkout used for setup, install the [staff gate](sso.md)
once for browser consoles, then choose the console ID. For example, to install T3 Code, run

```sh
pnpm run infra -- add gate production
pnpm run infra -- add t3code production
```

Replace `production` with your environment. For browser consoles, point the selected hostname
at the server and use the **Open** link in Stack. The gate requires operator sign-in with
two-factor authentication. Use a browser on desktop or mobile so it can complete sign-in.
Keep relay services and public port forwarding off so access goes through the gate.

Each console has a 4 GiB memory limit shared by the console and its agents. Allow additional
capacity on the host for concurrent builds and the rest of the stack. The installer builds
the images locally from pinned releases and CLI versions. Keep them private under the
[CLI license terms](LICENSES.md). The permissive stack excludes these profiles.

## Pair T3 Code

1. Open `T3CODE_PUBLIC_URL` (by default `https://code.example.com` for `example.com`) and sign in
   through the staff gate.
2. On the server, in the stack directory, run `docker compose exec t3code t3 pair --label laptop --ttl 5m`.
   Treat the output like a password. For a container address, keep the full `/pair#token=…`
   suffix and replace the origin with your HTTPS console address. Open it in the same browser.
3. Pair each browser separately. Remove old devices in **Settings → Sharing & access**.

The [managed policy](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/managed-policy.md)
sets the default for new threads to **Approval required**. Check the mode before resuming an
existing thread. **Full access** allows the agent to execute commands and change files with
the container user's permissions without asking first. That includes access to credentials
in the shared home. The policy sets the default and allows users to change individual threads.
Verify the loaded policy with `docker compose exec t3code t3 policy show`.

T3 Connect and usage telemetry are disabled. The container also sets `DO_NOT_TRACK=1` and
`T3CODE_TELEMETRY_ENABLED=false`. Docker log collection is disabled for this service because
startup prints a one-time pairing link. Use `docker compose exec t3code t3 status` for diagnostics.

## Open another console

**Paseo** opens at `PASEO_PUBLIC_URL`. After staff sign-in, choose a direct connection to that
address and enter the generated `PASEO_PASSWORD` from the encrypted setup settings. The relay
is disabled. **bb** opens at `BB_PUBLIC_URL`. Usage reporting and in-app updates are disabled.
Keep bb Connect and its Tailscale plugin off to preserve the staff gate.

**Orca** uses its own device pairing. The native server listens through a loopback-only host
port. Open an SSH tunnel from your computer and leave it running.

```sh
ssh -N -L 6768:127.0.0.1:6768 deploy@example.com
```

In the stack directory on the server, run `docker compose exec orca orca-ide pair --address 127.0.0.1`.
Paste the private link into **Settings → Remote Orca Servers → Add Server** in the desktop app.
Revoke clients under **Shared Server Access**. Orca usage reporting is disabled.

## Start the first task

Sign in to one provider inside the selected container. For T3 Code, run one of these commands
from the stack directory on the server.

```sh
docker compose exec t3code codex login --device-auth
docker compose exec t3code claude auth login
```

For bb or Orca replace `t3code` with `bb` or `orca`. For Paseo use
`docker compose exec --user paseo paseo codex login --device-auth` or
`docker compose exec --user paseo paseo claude auth login`.

Clone a repository with a credential scoped to that repository under `/home/node` (Paseo uses
`/workspace`). Add the folder as a project. Ask the agent to explain how to run the tests,
then review its proposed commands before approving changes. Agents use vendor CLIs directly.
Their usage is outside the product's AI audit log and spend limits.

Each console runs in its own network without the host Docker socket. Caddy joins only the
browser console networks. The containers can reach external model providers and Git hosts.
Treat repository contents and instructions as untrusted input. Push branches to the remote
and [archive local volumes separately](backups.md) to preserve unpushed changes and sessions.

## Give agents tools: CLI or API first, one MCP per product

Every stdio MCP server runs as its own process in each agent session, and its tool list loads
into every context. On one dev server with 18 sessions, search MCPs alone took about 100
processes and 5.8 GB of RAM (measured 2026-12-13), and their secret-loading launchers queued on
one shared vault lock. So the team's agents follow these rules:

1. If a tool has a CLI or a plain API, skills call it directly instead of loading a global MCP.
   Examples: the GitLab CLI (`glab`), the GitHub CLI (`gh`), the OpenSEO CLI.
2. Search goes through one search wrapper ([enrichfold](https://github.com/Mihailorama/enrichfold),
   `enrichfold search "q" --json`) and scraping through one scraping wrapper
   ([scrapefold](https://github.com/Mihailorama/scrapefold), `scrapefold fetch <url>`). Skills call
   the wrapper, never an individual vendor, so changing a vendor is one config change.
3. Keep an MCP only when nothing else covers it, and prefer one shared server over HTTP (no
   process per session). A remote MCP that needs secret headers gets them from a headers helper,
   not from a local proxy process. A product that offers MCP exposes one unified server, as
   Orgfold does at `/mcp` ([mcp.md](mcp.md)).
4. Keys live in a mode-0600 env file outside git, mirrored in the [vault](secrets.md). Tools read
   the vault only when that file is missing or a key is rejected, never per call.
5. Headless agent runs that need no MCP start with MCP off (Claude Code: `--strict-mcp-config`
   with no config).
6. When the host feels slow, remember that load average counts the run queue, not busy cores.
   Measure per cgroup: system services, user sessions and containers apart. Container
   healthchecks every 2-3 s cost a `docker exec` each (containerd used about 1.3 cores for 15
   containers); use `interval: 30s` with `start_interval: 2s`.

Wiki page for these rules (reading view, this file stays the source; see the knowledge-base
practice in [wiki.md](wiki.md)):
[Plane ORGFOLD, Инструменты агентов](https://tasks.aiagentlbs.com/sg/projects/897513de-3ffc-4ed6-87f1-577a0bad3b78/pages/b832ed5b-e662-404b-bbcf-1df01a4e809d/).

[ORGFOLD-128 · Coding-agent consoles](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-128/)

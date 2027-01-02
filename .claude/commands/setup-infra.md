---

description: Set up the servers in a conversation; writes the answers file, shows the plan, never sees a secret (docs/setup.md)
argument-hint: [environment, default production]
---

Set up the infrastructure for environment `$ARGUMENTS` (empty: `production`) by talking with the
human, as `pnpm run infra` would ask in the terminal (docs/setup.md, ADR 0032). You prepare the
answers and explain the plan; the human runs the step that types secrets and changes the server.
Done means: a valid `deploy/setup/<env>.answers.json`, its plan shown and explained, and the one
command the human runs next. Stop there.

1. Read `docs/setup.md` and `config/components.json` (modes, `connect` fields, `requires`,
   `available`, `install.ramMiB`). Ask from the catalog, never from memory: it is the source.
   If `deploy/setup/<env>.answers.json` exists, start from it and ask only what changes.
2. Ask only the base, a few questions at a time, in the human's language: the product's name and
   a sentence about it, the server (host or `~/.ssh/config` alias, admin user), how many employees
   need agent workspaces and how many sessions may run at once, the app's address
   (the domain's owner decides: `app.` or the bare domain) and the Let's Encrypt e-mail (or
   `internal`), then the base components (`group: base`): Postgres and S3 install or connect, and
   mail (connect or defer). With Postgres on the server, offer an existing off-site S3 bucket
   for backups or skip. Offer Chatwoot (skip by default, connect an existing desk, or install
   with on-server Postgres). For install, check `support.<domain>` and explain the first-admin
   tunnel and webhook setup in docs/support.md. The release is always the newest. Other components are not part of
   setup: when the human wants one (a CRM, analytics, a vault), it is `pnpm run infra -- add <id>`
   after setup, with its RAM and what it turns on. Check that the domain and the subdomains the
   choices need resolve (`dig +short <name>`) and say which are missing. Save the counts as
   `staffSizing: { "seats": N, "peakSessions": M }` in the answers file. Use zero for both if
   employee workspaces are skipped. Peak sessions may exceed workspace count when one person
   starts several sessions.
3. Connect fields marked `"secret": true` are never asked for, written or repeated here, even if
   the human offers one: say they will type it into `pnpm run infra` (hidden), or store it first
   with `/save-secret` and pass it as `INFRA_<KEY>` from the vault. Non-secret fields go into the
   answers file.
4. Write the answers file (shape: `deploy/setup/e2e/ci.answers.json`), then run
   `pnpm run infra -- plan <env> --answers deploy/setup/<env>.answers.json`. It validates the
   answers without changing the server. Use the existing age recipient from `.sops.yaml` or set
   `SOPS_AGE_RECIPIENTS` to the operator's public age recipient for the preview if the repo has
   no recipient yet. `missing secrets: INFRA_<KEY>` is normal here: those are typed in step 6.
5. Explain the plan in plain words: what gets installed where, the subdomains, the RAM against
   the server's, and anything that needs the human first (DNS records, an SSH key, sops and age).
   For staff workspaces, explain shared-host RAM and CPU headroom and the recommendation for a
   separate CPU session host. Discuss GPU sizing only if the customer hosts model inference.
6. Hand over the next step, for the human to run in their own terminal (it asks the secrets
   hidden, bootstraps the server and deploys; approve nothing on their behalf):
   `pnpm run infra -- <env> --answers deploy/setup/<env>.answers.json`. Passing the prepared file
   explicitly keeps the first run from mistaking it for a previous installation. Afterwards offer
   `pnpm run infra -- verify` and, for staff single sign-on into the tools, docs/sso.md.

Never run the apply step yourself, never `--yes`, never read `deploy/env/*.enc.env` decrypted.

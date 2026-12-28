# Security

## Server installation defaults

[ORGFOLD-163 · Safer installation](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-163/).
The installer supports a dedicated Debian or Ubuntu server running systemd, Docker Engine/CLI
28 or newer, and Docker's iptables firewall backend. It installs current Docker packages when
Docker is absent. Do not use this bootstrap on a router or VPN gateway.

ufw protects host services, including every detected SSH port. Docker publishes ports before
ufw's forwarding rules, so the Docker service's guard hooks separately filter the
`DOCKER-USER` chain in IPv4 and IPv6. It matches the original published port: TCP 80/443 and
UDP 443 are allowed on default-route interfaces by default. Setup checks for existing services
before changing either firewall. [Explicitly approved extra ports](setup.md#if-the-server-already-runs-services)
also pass both filters. Other new forwarded connections from those
interfaces are dropped. Established connections and traffic from other interfaces are left to
the existing firewall. Host-network containers still rely on the host's ufw rules.

Host ufw is enabled before Docker installation/startup. The Docker service's pre-start hook
requires active ufw and installs the forwarding guard before the daemon can restore published
containers. Its post-start hook validates the actual backend reported by Docker and reapplies
the guard. Failure of either hook fails Docker startup. Both hooks run after a fresh boot and
Docker restart. The installer writes them before package installation can trigger Docker startup.
It checks an already-running daemon before changing startup files. If startup/compatibility
checks fail for an existing stopped installation, it restores the prior guard/drop-in files
without automatically restarting an unprotected daemon.
It does not flush Docker's rules. Re-running setup checks for existing rules instead of adding
duplicates. Changing routing or adding a public interface requires re-running the guard and
repeating the external probes. A missing Docker iptables chain is an installation error, not a
reason to continue with ufw alone. See Docker's
[iptables documentation](https://docs.docker.com/engine/network/firewall-iptables/).

The installer reports installed QEMU, Azure, Google, VMware and Xen guest-agent packages.
Removing them requires a separate interactive answer, defaulting to keeping them. `--yes`
never approves removal. The exact current package list must match the approved list. Verify
independent SSH access and the provider's recovery/networking requirements before removing
anything. Removing an agent can disable provider management, backups or recovery features.
Removal uses dpkg's dependency checks and removes only the named packages. If another package
depends on an agent, the installer stops rather than remove unapproved dependent packages.

Sixteen services covered by the clean-install rehearsal have `no-new-privileges` and
`cap_drop: [ALL]`: Caddy, migrations, API, worker, llm-cli, web, Redis, Temporal setup/server/
namespace, PostgreSQL, S3, Vaultwarden's initializer/server, and Umami's initializer/server.
PostgreSQL, Redis and S3 retain CHOWN, DAC_OVERRIDE, FOWNER, SETGID and SETUID for root entrypoints
that initialize files and switch users. Web retains CHOWN/SETGID/SETUID for nginx. Caddy and
Vaultwarden retain NET_BIND_SERVICE. No SYS_ADMIN, NET_ADMIN or NET_RAW capability is added.
Optional profiles outside this rehearsal retain their previous permissions pending individual
startup verification in [ORGFOLD-164](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-164/).
These controls do not isolate an application from its mounted data or
limit a process that can control the Docker socket. Docker group membership grants host-level
control.

`deploy/setup/e2e.sh` uses a disposable dual-stack server. It first proves a published test
port is reachable with the guard detached, then proves it is blocked from outside with the
guard attached. It configures dual-stack web publication for the fixture and checks SSH and
HTTP/HTTPS, repeated application, Docker restart, guard-failure startup and a fresh server boot.
It also checks each changed container's startup and runtime security options.

## Login and SSH-key alerts

These are operator deployment requirements, not alerts enabled by the installer. Send the
host's SSH authentication journal and file-integrity events to a separate monitoring machine.
Keep the alert destination and its administration outside the application server. A root
intruder can stop a local collector or rewrite a local allowlist.

Record an approved baseline of login user, source address/range and public-key fingerprint.
Alert on a successful login with a new address or fingerprint, password authentication,
unexpected root access, collector silence, or changed SSH configuration. Use sshd's verbose
logging when collecting key fingerprints. Never collect private keys, passwords, session
tokens or full environment files. Mobile addresses can change: alert for review instead of
automatically locking out the only administrator.

Watch each administrator's and deploy user's `.ssh` directory, not only the current
`authorized_keys` inode: replacing or renaming the file must also trigger an event. Include
`/etc/ssh/sshd_config`, its drop-ins and any configured `AuthorizedKeysFile` or
`AuthorizedKeysCommand` source. Use the host's audit or file-integrity service to report writes,
attribute changes, creation, deletion and rename, with the acting user/process. Forward these
events off host and alert on unexpected changes. Periodically reconcile fingerprints against
the baseline from the monitoring machine. Test an approved test-key addition/removal and a new
source login, and confirm the alert arrives before relying on the setup.

## Recover after suspected server compromise

Use a clean operator device and a separate communication channel. A root compromise means all
secrets available on that server must be treated as exposed, including secrets it could fetch
from a vault. Rebuilding the server does not revoke them at their issuers.

1. **Contain and preserve evidence.** Restrict network access through the hosting control
   plane. Preserve a restricted snapshot and off-host logs for investigation. Do not run repair
   scripts or credential generation on the suspect server. Review provider access and guest
   agents. Secure the provider account, DNS, registry/CI and vault administration first, with
   new recovery credentials and MFA from the clean device.
2. **Protect recovery material.** Secure the backup account and its immutable copies before
   rotating the application. Revoke the compromised host's backup credentials. Keep old backup
   decryption keys in a restricted offline recovery store: changing a passphrase does not
   re-encrypt old backups. Create a new repository and key for subsequent backups. See
   [protected off-host backups](backups.md#backups-that-survive-server-compromise).
3. **Build a fresh host.** Use a clean provider image, new SSH host/admin/deploy keys and
   reviewed infrastructure files from a known-good revision. Verify fingerprints from the
   provider's independent console. Revoke old public keys and review every sudo/docker-group
   member. Generate new SOPS/age recipients, re-encrypt deployment settings and rotate every
   secret previously protected by a compromised age key. The old encrypted Git history remains
   decryptable with that key.
4. **Replace infrastructure credentials at both ends.** Change PostgreSQL owner, application,
   Temporal and per-tool role passwords on the database and in the encrypted settings. Replace
   S3 administrator and scoped bucket credentials, backup keys and registry/deploy tokens at
   their issuers. Do not use `infra --rotate` as a substitute for changing a database role or
   external account. Test migrations, application reads/writes and a new backup independently.
5. **Replace application access.** Revoke database-backed sessions and organization API keys,
   rotate `BETTER_AUTH_SECRET`, staff OIDC client secrets (`SSO_*`), gate cookies and internal
   API/LLM-cli bearer tokens. Review OIDC signing keys and refresh tokens. This starter passes
   a single Better Auth secret: replacing it can invalidate encrypted authentication data such
   as MFA secrets. Plan verified account recovery and re-enrollment rather than assuming a
   cookie-secret change safely migrates it. Keep the two-factor requirement in place.
6. **Replace integration and agent credentials.** Inventory every active field in
   `config/components.json`, `deploy/env/example.env` and the deployment's private vault.
   Rotate SMTP, support/tracker/CRM, monitoring, payment/webhook, MCP, DBHub and other service
   keys at their issuers. Revoke vendor CLI/OAuth sessions and device pairings for each staff
   workspace. Require fresh logins on the rebuilt host. For `WEBHOOK_ENCRYPTION_KEYS`, make a
   new version active and migrate or re-enter encrypted BYO keys, MCP secrets and webhook
   secrets before removing the old version. Re-encryption alone does not revoke a provider
   credential. Rotate webhook signing secrets with the receiving systems as well.
7. **Restore reviewed data and verify.** Restore a known-good database/object snapshot into
   an isolated environment, verify schema and permissions, revoke restored sessions and
   replace restored credentials before exposure. Review stored automation, webhooks, plugins,
   triggers, executable attachments and agent instructions for persistence. Rebuild disposable
   analytics copies from approved exports. Verify sign-in, permissions, background work,
   external port probes, alerts and a restore drill before directing traffic to the new host.

Do not copy the old operating-system disk, root/deploy home, `.ssh`, old environment file,
Docker socket/configuration, unknown images, cron/systemd units, vendor CLI tokens, browser
profiles, paired-agent state, generated executable worktrees or entire tool data volumes into
the new runtime. Preserve them only as restricted evidence if needed. Import business data
selectively after review, never by starting a restored suspect image. Keep recovery logs and
credentials private, outside this public repository.

## Sign-up protection

Registration refuses temporary / disposable email addresses (temp-mail, mailinator and the
like), so they cannot be used to spam the system with throwaway accounts.

**What is checked.** Every place an address enters, with one rule (`apps/api/src/signup-guard.ts`):

| Entry point                                  | Where it is enforced                                    |
| -------------------------------------------- | ------------------------------------------------------- |
| Asking for a sign-in code (no code, no mail) | `before` hook on `/email-otp/send-verification-otp`     |
| First code sign-in (creates the account)     | Better Auth `databaseHooks.user.create.before`          |
| SSO (OIDC) first login                       | same hook: the IdP's address is checked too             |
| Users created by an operator (admin plugin)  | same hook                                               |
| Email change (off in this app; if turned on) | `databaseHooks.user.update.before` when `email` changes |
| Organization invitations (invited address)   | `organizationHooks.beforeCreateInvitation`              |

The answer is a `400` with code `EMAIL_NOT_ALLOWED` and a neutral message ("This email
address cannot be used. Please use another one."), never the list or the matched domain. The
sign-in page shows that message.

**SSO choice: reject.** An IdP vouches that the mailbox works, and a temporary mailbox works
too: an IdP with open self-registration would otherwise be a way around the check. An operator
who trusts its IdP completely adds that domain to the allow-list.

**Normalization.** The domain is compared case-insensitively, and a listed domain also covers
its subdomains (`a@x.mailinator.com` is refused). The local part is not touched: no
plus-addressing or dot rules, because mailchecker does not define any and we do not invent them.

**The list.** [`mailchecker`](https://github.com/FGRibreau/mailchecker) (MIT, about 56,000
domains, bundled in the npm package, released every few months). It
updates with the dependency (Dependabot's weekly npm group); nothing is downloaded at runtime.
Why not the alternatives: `better-auth-harmony` (MIT) uses the same mailchecker list but adds a
`normalizedEmail` column (a migration), pulls `validator` and `libphonenumber-js`, and does not
cover invitations; the `disposable-email-domains` list (CC0-1.0, accepted by the gate) reaches
npm only through third-party repackagings, so it would add a second maintainer to trust.

**Configuration** (API env, a plain setting and not a feature flag: it is protection, not new
user-visible behaviour):

| Variable                     | Default | Meaning                                                            |
| ---------------------------- | ------- | ------------------------------------------------------------------ |
| `SIGNUP_BLOCK_DISPOSABLE`    | `true`  | Refuse domains on mailchecker's list                               |
| `SIGNUP_EMAIL_ALLOW_DOMAINS` | empty   | Comma-separated domains (and subdomains) accepted despite the list |
| `SIGNUP_EMAIL_DENY_DOMAINS`  | empty   | Comma-separated domains always refused, even with the list off     |

Existing accounts are not touched: the check runs when an address is written, not on sign-in.

**Bot checks (not included).** Better Auth's built-in `captcha` plugin supports Cloudflare
Turnstile, Google reCAPTCHA, hCaptcha, CaptchaFox and Vercel BotID; it has no ALTCHA or other
self-hosted proof-of-work provider. Wiring it needs a widget on the sign-up form and CSP
changes, so it is a follow-up (docs/TODO.md).

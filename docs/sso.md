# Staff single sign-on into the tools

The app is the OpenID Connect provider for the web UIs of the tools around it (Grafana,
Vaultwarden, Temporal UI, Langfuse, ...). An operator signs in to the app once (email code, then
two-factor) and opens every tool without a separate account or password there. Customers never
see this: it is for the team that runs the product. Tracker: ORGFOLD-97.

This is the opposite direction of `OIDC_*` in `.env.example`, where the app signs its users in
with _your_ IdP. Both can be on at once.

## Who gets in

Team grants roll out behind the default-off `staff-tool-access` flag. Enable it for the
operator and the intended staff users. Self-hosted installations can set `FLAGS_ON=staff-tool-access`
on the API and `VITE_FLAGS_ON=staff-tool-access` when building the web app. Turning it off
blocks non-operator sign-in and new grants. Existing grants can still be removed through the API.

Operators listed in `OPERATOR_EMAILS` have access to all tools by default. In **Stack → Team tool
access**, an operator can grant an existing user access to an individual tool. Grafana offers Member
(Viewer) and Admin. Vaultwarden offers Member sign-in only, without assigning native vault or
collection rights. The shared gate admits operators only. Every user needs a verified email and
a session verified by a two-factor code. If Orgfold signed you in using a remembered device, open the tool from a
private browser window and enter your two-factor code. An ID token and UserInfo carry `tool_role` for the tool and a group of
`operators` or `staff`.

Revoking access stops new and refreshed tokens for that tool. Remove an operator from
`OPERATOR_EMAILS` and restart the API to remove their default access. Existing sessions last
until the tool expires them. On upgrade, users sign in with a two-factor code when a tool next needs a token.

## How it works

- `@better-auth/oauth-provider` (MIT, the same Better Auth line as the app's auth) serves
  discovery at `${BETTER_AUTH_URL}/api/auth/.well-known/openid-configuration`; the issuer is
  `${BETTER_AUTH_URL}/api/auth`. ID tokens are signed RS256 with keys from the `jwt` plugin
  (`/api/auth/jwks`, private keys encrypted in the `jwks` table).
- Clients come only from the environment: `SSO_<TOOL>_SECRET` (32+ random characters in
  production) and `SSO_<TOOL>_REDIRECT_URIS` (comma-separated). The API writes them at start and
  disables the ones whose variables are gone. Tool ids: `grafana`, `temporal-ui`, `langfuse`,
  `vaultwarden`, `glitchtip`, `postiz`, `oauth2-proxy` (`SSO_TEMPORAL_UI_SECRET` for
  `temporal-ui`). The provider's client and consent management endpoints are closed (404), as is
  dynamic registration.
- No consent screen (the tools are first-party). A signed-out visitor is sent to `/sign-in`; after
  the code and two-factor steps the web resumes the tool's request (`oauthResume` in
  `apps/web/src/pages/sign-in.tsx`).
- Each tool reaches the app twice: the browser at `BETTER_AUTH_URL`, and the tool's server at the
  token and UserInfo endpoints. In production both are the public `https://` domain. In local dev
  the tool's container cannot use `localhost`, so its server-side calls go to
  `SSO_BACKCHANNEL_URL` (default `http://host.docker.internal:3000`, the API on the host). A host
  firewall that blocks containers from host ports breaks that leg (the callback hangs).

## Tools

What each tool's free edition offers was checked against its source or docs on 2026-11-13.

| Tool                                              | How                                                                      | Settings                                                                                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Grafana                                           | Native generic OAuth, Viewer or Admin from `tool_role`                   | `observability` installer profile registers `grafana` and exposes `https://grafana.<app domain>`                                                                                                                          |
| Vaultwarden                                       | Native OIDC                                                              | `compose.prod.yaml` `vault` (on when `SSO_VAULTWARDEN_SECRET` is set); the master password still unlocks the vault                                                                                                        |
| Temporal UI                                       | Staff sign-in gate                                                       | `ops` installer profile uses the `gate` client and publishes `https://ops.<app domain>`                                                                                                                                   |
| Langfuse                                          | Native custom OIDC                                                       | `AUTH_CUSTOM_CLIENT_ID=langfuse`, `AUTH_CUSTOM_CLIENT_SECRET`, `AUTH_CUSTOM_ISSUER` = the issuer, `AUTH_CUSTOM_NAME`; callback `<langfuse>/api/auth/callback/custom`; `AUTH_DISABLE_USERNAME_PASSWORD=true` once it works |
| GlitchTip                                         | OpenID Connect through django-allauth                                    | Django admin, Social applications: provider "OpenID Connect", client `glitchtip`, settings `{"server_url": "<issuer>/.well-known/openid-configuration"}`                                                                  |
| Postiz                                            | Generic OAuth (UserInfo)                                                 | `POSTIZ_GENERIC_OAUTH=true`, `POSTIZ_OAUTH_AUTH_URL`, `POSTIZ_OAUTH_TOKEN_URL`, `POSTIZ_OAUTH_USERINFO_URL`, `POSTIZ_OAUTH_CLIENT_ID=postiz`, `POSTIZ_OAUTH_CLIENT_SECRET`; callback `<postiz>/settings`                  |
| Prometheus, Jaeger, Mailpit, SeaweedFS, Promptfoo | No login of their own: put oauth2-proxy in front (below)                 | client `oauth2-proxy`                                                                                                                                                                                                     |
| Twenty, Chatwoot CE, Plane CE, Cal.diy, Docmost   | SSO is a paid edition or removed                                         | own login stays; oauth2-proxy can only add a gate in front                                                                                                                                                                |
| Umami, SerpBear, OpenSEO                          | No OIDC at all                                                           | as above                                                                                                                                                                                                                  |
| Paperclip                                         | Orgfold operator sign-in followed by Paperclip account and company roles | client `oauth2-proxy`                                                                                                                                                                                                     |

The installer generates Grafana's OAuth secret and callback, and configures the OpenTelemetry collector
for the Orgfold API and worker. Deploy and rollback restart the monitoring configuration consumers
so their running configuration matches the selected release. The monitoring directories are managed
by that release. Keep custom dashboard source in the checkout before deployment.
If you already set `OTEL_EXPORTER_OTLP_ENDPOINT`, it takes precedence.
Temporal UI reuses the gate's OAuth client. Choose **Staff sign-in gate** and **Workflow console** in
setup to publish it. Existing loopback-only Temporal deployments keep working without a public URL.
The Temporal UI gate needs public HTTPS trusted by the gate container. Grafana exchanges tokens and
reads UserInfo over the application network, so it also works with a private Caddy CA that the browser
trusts. Point the generated subdomains at the same server and list the operator accounts during setup.

CI runs the Grafana and pinned Vaultwarden native-client browser cases. Langfuse, GlitchTip and
Postiz currently ship as local Compose profiles. Their notes above describe upstream sign-in options
for separately configured installs.

## Vaultwarden member sign-in

Installing the vault generates its OIDC client secret and callback. Enable `staff-tool-access`
for the operator and intended staff user, then grant **Vaultwarden → Member** in Stack. The user
opens the HTTPS vault, enters their email and selects **Use single sign-on**. The pinned
Vaultwarden web client requires HTTPS, including on localhost. It normally resolves its SSO
identifier automatically and continues to the app's sign-in. If the native **SSO identifier**
page appears, the pinned 1.37.5 server's exact fallback value is
`00000000-01DC-01DC-01DC-000000000000`. Enter it and select **Continue**.
A direct bookmark, `https://vault.app.example.com/#/sso?identifier=00000000-01DC-01DC-01DC-000000000000`,
skips this native identifier prompt. Replace the example hostname with your vault's HTTPS address.
This selects the server's one OIDC provider. It does not grant organization membership or bypass
Orgfold authentication, two-factor checks or the Member grant. Do not use an arbitrary organization
name or the older `VW_DUMMY_IDENTIFIER_FOR_OIDC` value for this pin. Sources: the pinned
[web client](https://github.com/vaultwarden/vw_web_builds/blob/2470758af0a606238bf8dc521dcb8fb6c57eaa6a/libs/auth/src/angular/sso/sso.component.ts),
[server lookup](https://github.com/dani-garcia/vaultwarden/blob/1.37.5/src/api/core/organizations.rs)
and [identifier constant](https://github.com/dani-garcia/vaultwarden/blob/1.37.5/src/sso.rs).

Native first-time password setup enables **Check known data breaches for this password** by
default. The browser needs access to `api.pwnedpasswords.com` while that option is selected.
A blocked request prevents password setup. Offline deployments must make an explicit choice
about that native option. The breach check is separate from the Orgfold sign-in grant.
After creating the password, the native web vault offers its browser extension. Choose
**Add it later**, then **Skip to web app**, to use the browser vault without installing an
extension. This prompt can appear again on a new browser profile.

A verified Orgfold email and a fresh session-level two-factor proof are required. The vault still needs a master password to create
or unlock its encryption keys. Native Vaultwarden organization membership and collection access
are assigned in Vaultwarden, independently of this sign-in grant. An Orgfold operator does not
automatically become a Vaultwarden administrator or receive anyone else's vault contents.

`VAULT_SSO_ONLY` defaults to `false`. **Revoking an Orgfold grant does not block a local-password
login while that setting is off.** Existing Vaultwarden sessions and per-user API keys also have
their own lifetime. To disable the user completely, use the native Vaultwarden admin page's user
disable action. This disables the account, resets its security stamp and signs out its devices.
Removing a collection membership alone is not the same as disabling an account.

`VAULT_SSO_ONLY=true` is an explicit opt-in for the installed vault. It blocks direct password
login, including password-based `bw login`; the master password is still needed for decryption.
Startup refuses an invalid boolean or a missing SSO client secret instead of falling back to
password login when this setting is enabled.
Before enabling it, prove your CLI access and the sign-in of existing users after linking SSO,
and test recovery when Orgfold is unavailable. Do not rely on an untested CLI SSO flow. Keep an
authorized administrator's deployment access so the setting can be returned to `false` and the
vault restarted during an IdP outage. Per-user API-key login is separate and is not disabled by
this setting. Orgfold does not turn it on automatically.

Connect mode still configures the isolated Bitwarden CLI profile. Automatic native-SSO setup for
an existing Vaultwarden is not part of this adapter yet. Bitwarden Cloud must not be assumed to
support a customer-controlled OIDC provider. These connect and cross-service acceptance gaps
remain in [ORGFOLD-97](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-97/).

The Linux-only `vault-sso-test` profile is a disposable, loopback-only browser fixture. It runs
the pinned 1.37.5 image with example credentials and in-memory state, never the team vault.
`docker compose --profile vault-sso-test up -d --wait vault-sso-test` starts it at
`https://localhost:8223`. Run the usual dev infrastructure and email worker, then
`E2E_VAULT_URL=https://localhost:8223 pnpm --filter web exec playwright test vault-sso.spec.ts`.
The fixture accepts only that exact address and the default `http://localhost:5173` app issuer;
external vault addresses and changed app ports are rejected before registering its callback.
The fixture generates a one-day localhost certificate inside its in-memory data directory and uses
Vaultwarden's built-in TLS. Its health check verifies that certificate. Only the isolated native
browser contexts accept this self-signed test certificate. Production still uses Caddy's normal TLS.
The browser test keeps the breach checkbox selected and stubs only the synthetic password's
public HIBP range lookup with a zero-count response. It does not verify live HIBP connectivity.
The test covers the normal email/button sign-in, encryption setup, the additional direct bookmark,
a denied fresh SSO attempt after revocation, and the intentionally retained local-password login. Remove only the fixture afterward with
`docker compose --profile vault-sso-test rm --stop --force vault-sso-test`.

## A tool without a login: the gate (oauth2-proxy behind Caddy)

The `gate` profile (component `gate` in config/components.json, `pnpm run infra -- add gate`) runs
oauth2-proxy (MIT) as the `gate` service. Caddy asks it on every request to a gated site
(`forward_auth`); without a valid cookie the visitor is sent to `GATE_PUBLIC_URL` (e.g.
`https://auth.app.example.com`), signs in with the app, and comes back. The token request is
refused for anyone who is not an operator with two-factor (above), and oauth2-proxy also requires
the `operators` group, so only operators get through. One callback for every gated site
(`SSO_OAUTH2_PROXY_REDIRECT_URIS` = `GATE_PUBLIC_URL` + `/oauth2/callback`); the cookie is set
for `.APP_DOMAIN`, so the gated sites are subdomains of the app's domain. A sign-in lasts 8 hours
(`OAUTH2_PROXY_COOKIE_EXPIRE`), then the gate asks the app again: removing someone from
`OPERATOR_EMAILS` locks them out of gated tools within that time. The gate reads the app's
discovery document at its HTTPS address through Caddy. With `CADDY_TLS=internal`, the
`gate-trust` one-shot copies Caddy's public root certificate into the gate's trust bundle.
Browsers on the intranet still need to trust that certificate. The gate has no access to Caddy's
private keys. [ORGFOLD-99](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-99/)

Gate a site: put `import gated <service>:<port>` in its `deploy/sites/<profile>.caddy` (the
snippet is in `deploy/Caddyfile`), and give the component `"requires": {"install":
["gate:install"]}`. The app builders (docs/app-builders.md) use it. A site that must let a few
paths through (CI sending results to Allure, docs/test-reports.md) uses `import gate_check` inside
a `handle` instead: see `deploy/sites/allure.caddy`. A tool on another host can use
the same gate by hand: point its Caddy `forward_auth` at this host's gate the same way.

## Test it

- API: `apps/api/test/sso.test.ts` runs the authorization code flow as a tool does (discovery,
  RS256 signature from JWKS, UserInfo, refusals, closed endpoints).
- Browser: `e2e/sso.spec.ts` starts signed out at Grafana and ends there as Admin. It runs when
  `E2E_GRAFANA_URL` is set and Grafana was started with the same secret:

```sh
GRAFANA_SSO=true GRAFANA_ANONYMOUS=false SSO_GRAFANA_SECRET=local-dev-grafana-sso-secret \
  docker compose --profile observability up -d --no-deps --wait grafana
E2E_GRAFANA_URL=http://localhost:3001 pnpm e2e
```

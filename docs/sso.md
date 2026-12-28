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
(Viewer) and Admin. The shared gate admits operators only. Every user needs a verified email and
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

| Tool                                              | How                                                                      | Settings                                                                                                                                                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Grafana                                           | Native generic OAuth, Viewer or Admin from `tool_role`                   | `observability` installer profile registers `grafana` and exposes `https://grafana.<app domain>`                                                                                                         |
| Vaultwarden                                       | Native OIDC                                                              | `compose.prod.yaml` `vault` (on when `SSO_VAULTWARDEN_SECRET` is set); the master password still unlocks the vault                                                                                       |
| Temporal UI                                       | Staff sign-in gate                                                       | `ops` installer profile uses the `gate` client and publishes `https://ops.<app domain>`                                                                                                                  |
| Langfuse                                          | Native custom OIDC                                                       | `llmops` registers `langfuse` with callback `https://langfuse.<app domain>/api/auth/callback/custom` and disables password sign-in                                                                       |
| GlitchTip                                         | OpenID Connect through django-allauth                                    | Django admin, Social applications: provider "OpenID Connect", client `glitchtip`, settings `{"server_url": "<issuer>/.well-known/openid-configuration"}`                                                 |
| Postiz                                            | Generic OAuth (UserInfo)                                                 | `POSTIZ_GENERIC_OAUTH=true`, `POSTIZ_OAUTH_AUTH_URL`, `POSTIZ_OAUTH_TOKEN_URL`, `POSTIZ_OAUTH_USERINFO_URL`, `POSTIZ_OAUTH_CLIENT_ID=postiz`, `POSTIZ_OAUTH_CLIENT_SECRET`; callback `<postiz>/settings` |
| Prometheus, Jaeger, Mailpit, SeaweedFS, Promptfoo | No login of their own: put oauth2-proxy in front (below)                 | client `oauth2-proxy`                                                                                                                                                                                    |
| Twenty, Chatwoot CE, Plane CE, Cal.diy, Docmost   | SSO is a paid edition or removed                                         | own login stays; oauth2-proxy can only add a gate in front                                                                                                                                               |
| Umami, SerpBear, OpenSEO                          | No OIDC at all                                                           | as above                                                                                                                                                                                                 |
| Paperclip                                         | Orgfold operator sign-in followed by Paperclip account and company roles | client `oauth2-proxy`                                                                                                                                                                                    |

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

Langfuse uses the public issuer for discovery and token exchange. Its web container must be
able to resolve the app domain and trust its HTTPS certificate. Only operators can sign in.
On first sign-in they become owners of the organization that holds the provisioned project.
[Setup and verification](setup.md#llm-tracing-with-langfuse)

Only Grafana runs end to end in CI. GlitchTip and Postiz currently ship as local Compose
profiles. Their notes above describe upstream sign-in options for separately configured installs.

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

# Container image licenses

All application code dependencies are checked automatically against the allowlist
(permissive + MPL-2.0; `pnpm check:licenses`, see [ADR 0005](adr/0005-license-policy.md)).
That allowlist does not apply here: infrastructure runs as separate containers, **run
unmodified, not distributed with the app**, so any license is acceptable, AGPL and
source-available included. Every image must still be listed below; `pnpm check:licenses` fails
on an image that is not. Their primary software licenses:

| Image                                              | Used for                                                          | License                                                |
| -------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| `postgres`                                         | database (app + Temporal)                                         | PostgreSQL                                             |
| `redis`                                            | rate-limit store                                                  | RSALv2 / SSPLv1 / AGPLv3                               |
| `valkey/valkey`                                    | rate-limit store (permissive twin)                                | BSD-3-Clause                                           |
| `chrislusf/seaweedfs`                              | local S3-compatible storage (dev only)                            | Apache-2.0                                             |
| `temporalio/server`                                | workflow engine                                                   | MIT                                                    |
| `temporalio/admin-tools`                           | Temporal schema setup, namespace                                  | MIT                                                    |
| `temporalio/ui`                                    | Temporal Web UI                                                   | MIT                                                    |
| `otel/opentelemetry-collector-contrib`             | telemetry pipeline, container logs (observability)                | Apache-2.0                                             |
| `jaegertracing/jaeger`                             | traces (observability profile)                                    | Apache-2.0                                             |
| `prom/prometheus`                                  | metrics, alert rules (observability)                              | Apache-2.0                                             |
| `prom/alertmanager`                                | email and webhook notifications (observability)                   | Apache-2.0                                             |
| `grafana/loki`                                     | logs (observability profile)                                      | AGPL-3.0                                               |
| `grafana/grafana`                                  | dashboards, single pane (observability)                           | AGPL-3.0                                               |
| `glitchtip/glitchtip`                              | error tracking, Sentry API (glitchtip profile)                    | MIT                                                    |
| `node`                                             | API runtime and web build                                         | MIT                                                    |
| `nginxinc/nginx-unprivileged`                      | web static files + `/api` proxy                                   | BSD-2-Clause                                           |
| `caddy`                                            | TLS + ingress in `compose.prod.yaml` (ADR 0016)                   | Apache-2.0                                             |
| `ghcr.io/astral-sh/uv`                             | worker build stage                                                | MIT OR Apache-2.0                                      |
| `python`                                           | worker runtime                                                    | Python-2.0 (PSF)                                       |
| `ghcr.io/umami-software/umami`                     | product analytics (`analytics` profile)                           | MIT                                                    |
| `bytebase/dbhub`                                   | read-only SQL/MCP on an isolated analytics copy (`dbhub` profile) | MIT                                                    |
| `axllent/mailpit`                                  | catches outgoing mail in dev (UI/API :8025)                       | MIT                                                    |
| `ghcr.io/promptfoo/promptfoo`                      | eval engine for `pnpm eval` (eval profile)                        | MIT                                                    |
| `langfuse/langfuse`                                | Langfuse web (llmops profile)                                     | MIT core + `ee/` commercial                            |
| `langfuse/langfuse-worker`                         | Langfuse worker (llmops profile)                                  | MIT core + `ee/` commercial                            |
| `clickhouse/clickhouse-server`                     | Langfuse trace store (llmops profile)                             | Apache-2.0                                             |
| `chatwoot/chatwoot`                                | service desk, `-ce` tag only (`support` profile)                  | MIT                                                    |
| `saas-agent-starter-postgres`                      | Postgres 17 + pgvector extension (built)                          | PostgreSQL                                             |
| `ghcr.io/gitroomhq/postiz-app`                     | social post scheduling (`marketing` profile)                      | AGPL-3.0                                               |
| `towfiqi/serpbear`                                 | keyword rank tracking (`marketing` profile)                       | MIT                                                    |
| `ghcr.io/every-app/open-seo-standalone`            | SEO research, OpenSEO (`openseo` profile)                         | MIT                                                    |
| `rustfs/rustfs`                                    | OpenSEO's state store (`openseo` profile)                         | Apache-2.0                                             |
| `nginx`                                            | OpenSEO's proxy (`openseo` profile)                               | BSD-2-Clause                                           |
| `twentycrm/twenty`                                 | CRM: people, companies, deals (`crm` profile)                     | AGPL-3.0 + app exception                               |
| `docmost/docmost`                                  | team wiki and docs (`docmost` profile)                            | AGPL-3.0 + `ee/` commercial                            |
| `solidtime/solidtime`                              | time tracking (`solidtime` profile)                               | AGPL-3.0-or-later                                      |
| `caldiy` (built from calcom/cal.diy)               | booking: "Book a demo" (`booking` profile)                        | MIT                                                    |
| `vaultwarden/server`                               | secrets vault for humans and agents (`vault` profile)             | AGPL-3.0                                               |
| `quay.io/oauth2-proxy/oauth2-proxy`                | staff sign-in gate for tools without a login (`gate` profile)     | MIT                                                    |
| `ghcr.io/openhands/agent-canvas`                   | app builder: coding agents on this server (`openhands` profile)   | MIT                                                    |
| `ghcr.io/stackblitz-labs/bolt.diy`                 | app builder in the browser (`bolt` profile)                       | MIT (+ WebContainers terms)                            |
| `orgfold-t3code`                                   | T3 Code coding console (`t3code` profile)                         | MIT (+ CLI terms)                                      |
| `orgfold-paseo`                                    | Paseo coding console (`paseo` profile)                            | Apache-2.0 (+ CLI terms)                               |
| `orgfold-bb`                                       | bb coding console (`bb` profile)                                  | MIT (+ CLI terms)                                      |
| `orgfold-orca`                                     | Orca coding console (`orca` profile)                              | MIT (+ CLI terms)                                      |
| `ghcr.io/paperclipai/paperclip`                    | agent coordination (`paperclip` profile)                          | MIT (Paperclip core; bundled CLIs have separate terms) |
| `nousresearch/hermes-agent`                        | personal agent for staff (`hermes` profile)                       | MIT                                                    |
| `frankescobar/allure-docker-service`               | test reports with history (`allure` profile)                      | Apache-2.0                                             |
| `reportportal/service-api`                         | ReportPortal API (`reportportal` profile)                         | Apache-2.0                                             |
| `reportportal/service-ui`                          | ReportPortal web UI (`reportportal` profile)                      | Apache-2.0                                             |
| `reportportal/service-index`                       | ReportPortal entry page (`reportportal` profile)                  | Apache-2.0                                             |
| `reportportal/service-authorization`               | ReportPortal sign-in (`reportportal` profile)                     | Apache-2.0                                             |
| `reportportal/service-jobs`                        | ReportPortal cleanup jobs (`reportportal` profile)                | Apache-2.0                                             |
| `reportportal/service-auto-analyzer`               | ReportPortal failure triage (`reportportal` profile)              | Apache-2.0                                             |
| `reportportal/migrations`                          | ReportPortal schema (`reportportal` profile)                      | Apache-2.0                                             |
| `traefik`                                          | ReportPortal path router (`reportportal` profile)                 | MIT                                                    |
| `rabbitmq`                                         | ReportPortal queue (`reportportal` profile)                       | MPL-2.0                                                |
| `opensearchproject/opensearch`                     | ReportPortal log search (`reportportal` profile)                  | Apache-2.0                                             |
| `stripe/stripe-mock`                               | Stripe API mock for tests/dev (`billing` profile)                 | MIT                                                    |
| `node` + `@modelcontextprotocol/server-everything` | reference MCP server, run unmodified via `npx` (`mcp` profile)    | MIT / Apache-2.0                                       |
| `vllm/vllm-openai`                                 | self-hosted models, GPU (`local-llm` profile)                     | Apache-2.0                                             |
| `vllm/vllm-openai-cpu`                             | self-hosted models, CPU smoke (`local-llm-cpu`)                   | Apache-2.0                                             |
| `ollama/ollama`                                    | self-hosted models, dev (`local-llm` profile)                     | MIT                                                    |
| `saas-agent-starter-pgbackup`                      | Postgres + backup tools (`compose.backup.yaml`)                   | PostgreSQL + MIT                                       |
| `prom/pushgateway`                                 | backup metrics for Prometheus (backup overlay)                    | Apache-2.0                                             |
| `ubuntu`                                           | fresh-server stand-in of the infra e2e (deploy/setup/e2e/)        | various (Debian/Ubuntu OS)                             |
| `registry`                                         | release image registry of the infra e2e (test only)               | Apache-2.0                                             |

Base OS layers (Alpine, Debian) contain packages under various licenses, including GPL
utilities. They are separate programs in the image, not linked into or distributed as part of
this project's code.

Notes:

- `redis`: Redis 8.0+ is tri-licensed RSALv2 / SSPLv1 / AGPLv3 at your option; 7.2 and earlier
  are BSD-3-Clause ([redis.io/legal/licenses](https://redis.io/legal/licenses/),
  [LICENSE.txt](https://github.com/redis/redis/blob/unstable/LICENSE.txt)). Run unmodified, not
  distributed with the app. Valkey (BSD-3-Clause) is a drop-in replacement if you prefer.
- Object storage is SeaweedFS, not MinIO, because MinIO no longer publishes a community image
  (checked 2026-11-05): [github.com/minio/minio](https://github.com/minio/minio) is archived and
  says "THIS REPOSITORY IS NO LONGER MAINTAINED" and "The MinIO community edition is now
  distributed as source code only"; the last [release](https://github.com/minio/minio/releases)
  is `RELEASE.2025-10-15T17-29-55Z` (2025-10-16); `hub.docker.com/r/minio/minio` returns 404.
  Details in [ADR 0007](adr/0007-infrastructure.md).
- Grafana and Loki are AGPL-3.0 ([grafana LICENSE](https://github.com/grafana/grafana/blob/main/LICENSE),
  [loki LICENSE](https://github.com/grafana/loki/blob/main/LICENSE)). Run unmodified, not
  distributed with the app; for deliveries that ban AGPL use the permissive twin below.
- `server-everything` (MCP reference server, `mcp` profile) comes from
  [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers), whose
  [LICENSE](https://github.com/modelcontextprotocol/servers/blob/main/LICENSE) says the project is
  moving from MIT to Apache-2.0: new contributions are Apache-2.0, older ones stay MIT until
  relicensed. Both are permissive; it runs unmodified in the `node` image, dev and tests only.
- GlitchTip is MIT ([LICENSE](https://gitlab.com/glitchtip/glitchtip-backend/-/blob/master/LICENSE)).
- Sentry (server, and its self-hosted package) is FSL-1.1-Apache-2.0, a source-available license
  that converts to Apache-2.0 two years after each release
  ([sentry LICENSE.md](https://github.com/getsentry/sentry/blob/master/LICENSE.md),
  [self-hosted LICENSE.md](https://github.com/getsentry/self-hosted/blob/master/LICENSE.md)). It
  is not in compose; use it as SaaS or self-host it from its own repository. The Sentry SDKs we
  use are MIT (`@sentry/react`, `@sentry/node-core`, `sentry-sdk`). `@sentry/node` 11 is not
  used: it depends on the `sentry` CLI package (FSL-1.1-Apache-2.0), which the code license gate
  rejects.
- `saas-agent-starter-pgbackup` is built locally from `infra/backup/Dockerfile`: the
  `saas-agent-starter-postgres` image (below) plus Alpine packages pgBackRest (MIT), rclone (MIT), supercronic (MIT), jq (MIT), curl
  (curl license, MIT-style) and openssl (Apache-2.0); licenses as declared in the Alpine package
  metadata (`apk info -a <pkg>`). `chrislusf/seaweedfs` also runs as `backup-s3`, the local
  stand-in for off-site backup storage. Every backup container is permissive, so the permissive
  twin needs no replacement (ADR 0015).
- Tooling, not part of the stack: `anchore/syft` (Apache-2.0) generates the SBOMs (`pnpm run sbom`).
- Deploy tooling on the operator machine or CI runner, not part of the stack or the images:
  [SOPS](https://github.com/getsops/sops) (MPL-2.0, run unmodified as a CLI) and
  [age](https://github.com/FiloSottile/age) (BSD-3-Clause) for the encrypted env files
  (docs/deploy.md).
- `caddy` is Apache-2.0 ([LICENSE](https://github.com/caddyserver/caddy/blob/master/LICENSE)),
  already permissive: the production stack needs no twin for it.

- `ghcr.io/umami-software/umami` (Umami 3, [MIT](https://github.com/umami-software/umami/blob/master/LICENSE)):
  self-hosted product analytics, see [docs/product-analytics.md](product-analytics.md). For an
  on-prem delivery MIT only asks to keep the copyright notice, which the image already carries;
  the client may run, copy and modify it freely. Its `umami-db` one-shot helper reuses the
  `postgres` image.
- Product-analytics code dependencies (checked by the gate like every npm package):
  `posthog-js` is `Apache-2.0 AND MIT` (both permissive; ship the notices), `@langfuse/browser`
  is MIT, `vanilla-cookieconsent` (consent banner) is MIT with no dependencies. PostHog Cloud, GA4 and Yandex Metrika are external services, not shipped software:
  an on-prem client gets none of them unless it sets their env vars.
- `ghcr.io/promptfoo/promptfoo`: Promptfoo itself is MIT, but its npm dependency tree is not
  (checked 2026-11-06 with `promptfoo@0.125.1`: `@img/sharp-libvips-*` LGPL-3.0-or-later,
  `binaryextensions`/`istextorbinary`/... Artistic-2.0, `sylvester` unknown), so it would fail
  the code-dependency gate. It runs as an unmodified dev-tool container instead
  ([ADR 0009](adr/0009-llm-ops.md)).
- `langfuse/*`: MIT for everything outside the `ee/` directories, which are under a commercial
  license and only active with a license key. Everything this repo uses (OTLP ingestion,
  scores, prompt management) is in the MIT core
  ([LICENSE](https://github.com/langfuse/langfuse/blob/main/LICENSE),
  [license key](https://langfuse.com/self-hosting/license-key)).
- Feature-flag code dependencies ([docs/feature-flags.md](feature-flags.md), checked by the gate):
  `posthog-node` (MIT, API); `posthog-js` (above) in the web; the official `posthog` Python SDK
  (MIT) in the worker, with `requests` (Apache-2.0), `backoff` (MIT) and `distro` (declares
  "Apache License, Version 2.0", an alias for `Apache-2.0` since 2026-11-07).
- GitHub Actions for releases ([docs/releases.md](releases.md)), CI tooling, not shipped and not
  scanned by the gate, pinned by commit SHA: `googleapis/release-please-action` v5.0.0
  ([Apache-2.0](https://github.com/googleapis/release-please-action/blob/main/LICENSE)) and
  `amannn/action-semantic-pull-request` v6.1.1
  ([MIT](https://github.com/amannn/action-semantic-pull-request/blob/main/LICENSE)).

- `axllent/mailpit` ([MIT](https://github.com/axllent/mailpit/blob/develop/LICENSE)): local
  SMTP catcher for transactional email, see [docs/email.md](email.md). Production sends through
  a provider over SMTP instead. Email code dependencies: `@react-email/render` (MIT; React
  Email's renderer, `react`/`react-dom` MIT); the worker sends with Python's standard
  `smtplib`, no package.
- Two-factor and passkey code dependencies ([ADR 0017](adr/0017-two-factor-and-passkeys.md)),
  checked by the gate like every npm package: `@better-auth/passkey` (MIT) with
  `@simplewebauthn/server` and `@simplewebauthn/browser` (MIT; the server's transitive deps are
  `@peculiar/*`, `@hexagon/base64`, `@levischuck/tiny-cbor`, `pvtsutils`, `tsyringe` (MIT),
  `asn1js` (BSD-3-Clause), `reflect-metadata` (Apache-2.0), `tslib` 1.x (0BSD)), `qrcode.react`
  (ISC) for the enrolment QR code, and `otpauth` (MIT, tests only) to generate TOTP codes. The
  TOTP plugin itself ships inside `better-auth` (MIT).

- Public API and webhooks (ADR 0018) add no container. Code dependencies, checked by the gate:
  `@better-auth/api-key` (MIT); in the worker, the official Standard Webhooks library
  `standardwebhooks` (PyPI, MIT, no dependencies), which signs deliveries, and `cryptography`
  (Apache-2.0 OR BSD-3-Clause; with `cffi` MIT-0 and `pycparser` BSD-3-Clause), which decrypts
  the signing secrets. Self-hosted Svix (`svix/svix-server`, MIT) was evaluated and not added:
  its open-source edition has no customer app portal.
- `chatwoot/chatwoot` (service desk, [docs/support.md](support.md)): the repository's
  [LICENSE](https://github.com/chatwoot/chatwoot/blob/develop/LICENSE) puts everything outside
  `enterprise/` under MIT (Expat) and `enterprise/` under its own license (`enterprise/LICENSE`).
  We run only the `-ce` tag (`v4.19.1-ce`), which Chatwoot's
  [publish_foss_docker.yml](https://github.com/chatwoot/chatwoot/blob/develop/.github/workflows/publish_foss_docker.yml)
  builds after `rm -rf enterprise`, so no enterprise code is in the image and none of its
  features (Captain AI, SLA, custom roles, audit logs) are used. The plain `vX.Y.Z` tag
  contains `enterprise/`: do not switch to it. Chatwoot Cloud is an external service, not shipped.
- `saas-agent-starter-postgres`: the stack's Postgres, built locally (`infra/backup/Dockerfile`,
  target `postgres`): `postgres:17-alpine` plus the pgvector extension compiled from its pinned
  release tarball (PostgreSQL License,
  [LICENSE](https://github.com/pgvector/pgvector/blob/master/LICENSE)). Chatwoot's schema enables
  `vector`, so its database can live on this server and be backed up with the rest.
  `saas-agent-starter-pgbackup` is the same image plus the backup tools.
- `stripe/stripe-mock` ([MIT](https://github.com/stripe/stripe-mock/blob/master/LICENSE),
  Stripe's official API mock, v0.206.0, checked 2026-11-07): tests and local development only,
  never deployed. Billing code dependency: `stripe` (official Node SDK, MIT, no runtime
  dependencies). Details in [docs/billing.md](billing.md).

- AI providers ([docs/llm-providers.md](llm-providers.md), [ADR 0024](adr/0024-llm-providers.md)).
  Code dependency: `litellm` (PyPI, MIT; checked 2026-11-07 with 1.108.2). Its repository is MIT
  outside `enterprise/` ([LICENSE](https://github.com/BerriAI/litellm/blob/main/LICENSE)); the
  enterprise code is the separate `litellm-enterprise` package (`LicenseRef-Proprietary`), pulled
  in only by the `proxy` extra, which the worker does not install, and nothing from it is used.
  Open: 8 of LiteLLM's transitive dependencies fail the gate on their metadata (ADR 0024,
  "Consequences"); no exception was added.
- Vendor CLIs in the `llm-cli` image (`services/llm-cli/Dockerfile`, base `node`), installed from
  npm at build time as separate tools, run unmodified, never code dependencies of this repo (no
  package.json lists them, so the gate never sees them):
  - `@anthropic-ai/claude-code` (Claude Code): proprietary, "© Anthropic PBC. All rights reserved.
    Use is subject to Anthropic's Commercial Terms of Service"
    ([LICENSE.md](https://github.com/anthropics/claude-code/blob/main/LICENSE.md)). Allowed only as
    a separately installed tool: CI does not build or publish the llm-cli image; operators build
    it and keep it in a private registry.
  - `@openai/codex` (Codex CLI): Apache-2.0 ([LICENSE](https://github.com/openai/codex/blob/main/LICENSE)).
  - `@google/gemini-cli` (Gemini CLI): Apache-2.0
    ([LICENSE](https://github.com/google-gemini/gemini-cli/blob/main/LICENSE)).
  - Not installed by default, configurable as a `command` CLI: Kimi Code (`MoonshotAI/kimi-code`,
    MIT), xAI Grok Build (`xai-org/grok-build`, Apache-2.0 as detected by GitHub).
    Using a subscription through these CLIs is governed by each vendor's terms of use, not by these
    licenses (docs/llm-providers.md, "Terms of use").
- `vllm/vllm-openai`, `vllm/vllm-openai-cpu` (vLLM, Apache-2.0,
  [LICENSE](https://github.com/vllm-project/vllm/blob/main/LICENSE)) and `ollama/ollama` (MIT,
  [LICENSE](https://github.com/ollama/ollama/blob/main/LICENSE)) are already permissive. Model
  weights have their own licenses: the compose defaults `Qwen/Qwen3-0.6B` (Apache-2.0) and
  `BAAI/bge-small-en-v1.5` (MIT), per their Hugging Face model cards.
- Marketing layer ([docs/marketing.md](marketing.md), [ADR 0021](adr/0021-marketing-layer.md)),
  `marketing` profile, all run unmodified:
  - `ghcr.io/gitroomhq/postiz-app` (Postiz,
    [AGPL-3.0](https://github.com/gitroomhq/postiz-app/blob/main/LICENSE)): social post
    scheduling. Not distributed with the app; the permissive twin disables it. Its `postiz-db`
    and `postiz-namespace` one-shots reuse the `postgres` and `temporalio/admin-tools` images.
  - `towfiqi/serpbear` (SerpBear, [MIT](https://github.com/towfiqi/serpbear/blob/main/LICENSE)):
    keyword rank tracking, SQLite in a volume.
  - The site image (`apps/site/Dockerfile`) is built from `node` and `nginxinc/nginx-unprivileged`,
    like the web app. Site code dependencies (checked by the gate): `astro`, `@astrojs/mdx`,
    `@astrojs/rss`, `@astrojs/sitemap` (MIT), Tailwind (MIT) as in the web. Astro's optional
    `sharp` is not installed (`ignoredOptionalDependencies` in `pnpm-workspace.yaml`): its
    `@img/sharp-libvips-*` binaries are LGPL-3.0-or-later; the site uses Astro's passthrough
    image service instead.
  - CI tooling, not a dependency: Lighthouse CI (`@lhci/cli` 0.16.0,
    [Apache-2.0](https://github.com/GoogleChrome/lighthouse-ci/blob/main/LICENSE)) runs through
    `pnpm dlx` in `.github/workflows/site.yml`. It is not in `package.json` because `lighthouse`
    depends on `@sentry/node` 11, which pulls the FSL-licensed `sentry` CLI (see the Sentry note
    above) that the code gate rejects; nothing of it ships with the app.
  - External services, not shipped software: Google Search Console, Bing Webmaster Tools /
    IndexNow, the social networks Postiz posts to, the SERP scraper SerpBear is configured with.
- SEO research, `openseo` profile ([docs/marketing.md](marketing.md)), checked 2026-11-23, all
  run unmodified, as upstream's `deploy/standalone/compose.yaml` pins them:
  - `ghcr.io/every-app/open-seo-standalone` (OpenSEO 0.1.31): MIT
    ([LICENSE](https://github.com/every-app/open-seo/blob/main/LICENSE)). It runs on celld, Apache-2.0
    ([denoland/celld](https://github.com/denoland/celld)), inside the same image.
  - `rustfs/rustfs` (1.0.3): Apache-2.0 ([rustfs/rustfs](https://github.com/rustfs/rustfs)).
  - `nginx` (1.28-alpine): the nginx license, BSD-2-Clause ([nginx.org/LICENSE](https://nginx.org/LICENSE)).
  - External service, not shipped software: DataForSEO (or the treg.to reseller), paid per call.

- CRM and booking ([docs/crm.md](crm.md), [ADR 0026](adr/0026-crm-and-booking.md)), checked
  2026-11-07:
  - `twentycrm/twenty` (Twenty v2.57.0, server and worker from one image): its
    [LICENSE](https://github.com/twentyhq/twenty/blob/main/LICENSE) is AGPL-3.0 for most of the
    code, a commercial license for files marked `/* @license Enterprise */`, and MIT for its SDK
    packages; it adds an AGPLv3 section 7 "Twenty Application Exception": an application that
    talks to Twenty only through its published APIs and webhooks is not governed by the AGPL. The
    worker does exactly that (REST). Run unmodified, not distributed with the app; the permissive
    twin disables it. Its `twenty-db` one-shot reuses the `postgres` image.
  - `caldiy` (Cal.diy, `booking` profile): Cal.com is closed source since 2026-04-14
    ([announcement](https://cal.com/blog/cal-com-goes-closed-source-why)); its open-source
    successor Cal.diy is MIT. Verified at the pinned commit `2eb48ecc` (infra/caldiy/build.sh):
    the root [LICENSE](https://github.com/calcom/cal.diy/blob/main/LICENSE) is MIT ("Copyright (c)
    2020-present Cal.com, Inc."), and so is every other LICENSE file in the tree
    (`apps/api/v2/src/platform`, `packages/app-store/hitpay`, `packages/app-store/stripepayment`,
    `packages/embeds/*`); there is no `ee/` directory and no license key. Upstream publishes no
    image, so CI builds it from that commit with upstream's own Dockerfile (on `node:22`, Debian)
    and pushes it with our release; we change no source. The image is an infrastructure container
    like the others, not distributed with the app; its npm dependencies are upstream's and are
    not part of our code gate (Trivy scans the image for vulnerabilities). The last
    `calcom/cal.com` image, v6.2.0 (2026-03-02, AGPL-3.0 with a commercial `ee/`), is unmaintained
    and not used. Cal.com Cloud, the documented alternative, is an external service. The web and
    the site load the booking host's `embed.js` by URL after consent: no npm dependency.
- Team wiki ([docs/wiki.md](wiki.md)), checked 2026-11-23:
  - `docmost/docmost` (Docmost 0.97.0, `docmost` profile, run unmodified): its
    [README](https://github.com/docmost/docmost#license) says the core is AGPL-3.0
    ([LICENSE](https://github.com/docmost/docmost/blob/main/LICENSE)) and the files under
    `apps/server/src/ee`, `apps/client/src/ee` and `packages/ee` are under the Docmost Enterprise
    license; those paid features (SSO, two-factor, AI) stay off without a license key. Not
    distributed with the app. Its `docmost-db` one-shot reuses the `postgres` image. It is in
    compose.prod.yaml only, so a delivery that bans AGPL leaves the component off (replacement
    map below).
  - AppFlowy (the `wiki` component's connect mode): nothing of it runs in the stack, we only link
    to the client's own instance. The app is AGPL-3.0; its self-hosted server is
    [AppFlowy-SelfHost-Commercial](https://github.com/AppFlowy-IO/AppFlowy-SelfHost-Commercial)
    under its own commercial license, and AppFlowy-Cloud (AGPL-3.0) is archived.
- App builders and their gate ([docs/app-builders.md](app-builders.md), [docs/sso.md](sso.md)),
  checked 2026-11-17, all run unmodified:
  - `quay.io/oauth2-proxy/oauth2-proxy` (v7.15.5, `gate` profile): MIT
    ([LICENSE](https://github.com/oauth2-proxy/oauth2-proxy/blob/master/LICENSE)).
  - `ghcr.io/openhands/agent-canvas` (1.38.0, `openhands` profile): the
    [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands/blob/main/LICENSE) repository is MIT.
  - `ghcr.io/stackblitz-labs/bolt.diy` (v1.0.3, `bolt` profile): MIT
    ([LICENSE](https://github.com/stackblitz-labs/bolt.diy/blob/main/LICENSE)). It runs the apps it
    builds with StackBlitz's WebContainer API in the visitor's browser; its README points to
    [webcontainers.io/enterprise](https://webcontainers.io/enterprise), which says production use
    in a commercial, for-profit setting (including for employees) needs a commercial license, and
    prototypes do not. That is a term of StackBlitz's service, not of the image: the catalog says
    it where the owner picks bolt.diy.
  - `nousresearch/hermes-agent` (v0.23.3, `hermes` profile, checked 2026-11-23): MIT
    ([LICENSE](https://github.com/NousResearch/hermes-agent/blob/main/LICENSE)), run unmodified.
- [Coding-agent consoles](coding-agents.md) build privately on the installation host.
  Each installs Claude Code (proprietary, Anthropic terms) and Codex (Apache-2.0).
  Keep the resulting images private. The console licenses apply to the respective upstream code.
  - [T3 Code v0.1.16](https://github.com/pingdotgg/t3code/blob/v0.1.16/LICENSE) uses
    the Linux release archive verified by SHA-256 for each architecture. This unofficial integration is independent of T3 Tools, Inc.
    Its MIT license excludes the name, logos and other [trademarks](https://github.com/pingdotgg/t3code/blob/v0.1.16/TRADEMARK.md).
  - [Paseo 0.17.1](https://github.com/getpaseo/paseo/blob/v0.17.1/LICENSE) uses its digest-pinned upstream image.
  - [bb](https://github.com/get-bb/bb/blob/main/LICENSE) uses `bb-app@0.50.1` (alpha).
  - [Orca v1.4.272](https://github.com/stablyai/orca/blob/v1.4.272/LICENSE) uses the upstream Linux
    server archive verified by SHA-256 for each architecture.
- Paperclip (`paperclip` profile, ORGFOLD-158): [MIT core at v2026.1207.0](https://github.com/paperclipai/paperclip/blob/v2026.1207.0/LICENSE).
  The [upstream release job](https://github.com/paperclipai/paperclip/actions/runs/47953893607/job/147105475836)
  pushed the Compose digest. The image is fetched and run unmodified. Upstream bundles vendor CLIs
  under their own terms, including proprietary CLIs. Orgfold does not redistribute the image.
- Test reports ([docs/test-reports.md](test-reports.md)), checked 2026-11-17, all run unmodified:
  - `frankescobar/allure-docker-service` (2.44.0, `allure` profile): Apache-2.0
    ([LICENSE](https://github.com/fescobar/allure-docker-service/blob/master/LICENSE)); it bundles
    Allure Report 2, Apache-2.0 ([allure2](https://github.com/allure-framework/allure2)).
  - ReportPortal 26.0.7 (`reportportal` profile): every `reportportal/*` service repository is
    Apache-2.0 ([reportportal/reportportal](https://github.com/reportportal/reportportal)). Its
    infrastructure: `traefik` MIT, `opensearchproject/opensearch` Apache-2.0, `rabbitmq` MPL-2.0
    (file-level copyleft, run unmodified; [LICENSE](https://github.com/rabbitmq/rabbitmq-server/blob/main/LICENSE)),
    and the `postgres` image above.
- Secrets vault ([docs/secrets.md](secrets.md), ADR 0029), checked 2026-11-08:
  - `vaultwarden/server` (Vaultwarden 1.37.5, `vault` profile): its
    [LICENSE.txt](https://github.com/dani-garcia/vaultwarden/blob/main/LICENSE.txt) is the GNU
    AGPL v3. Run unmodified, not distributed with the app; the permissive twin disables it. Its
    `vault-db` one-shot reuses the `postgres` image, and `vault-tls` (local TLS in dev) the `caddy`
    image. Vaultwarden is an unofficial Bitwarden-compatible server, not affiliated with Bitwarden.
  - Bitwarden CLI `bw` (`@bitwarden/cli` 2026.10.1 on npm, or Bitwarden's standalone binary):
    the [bitwarden/clients](https://github.com/bitwarden/clients/blob/main/LICENSE.txt) repository
    is GPL-3.0, with Bitwarden License v1.0 code only under `bitwarden_license/`; the npm package
    declares "SEE LICENSE IN LICENSE.txt". It is a tool each developer installs and
    `scripts/vault.mjs` starts as a separate program: no `package.json` lists it, nothing links or
    ships it, so the code gate never sees it. Do not add it as a dependency.
  - Evaluated as a permissive twin and not added: OpenBao (MPL-2.0,
    [LICENSE](https://github.com/openbao/openbao/blob/main/LICENSE), v2.7.2) and Infisical (MIT
    outside `ee/` directories, whose
    [Enterprise license](https://github.com/Infisical/infisical/blob/main/backend/src/ee/LICENSE.md)
    requires a subscription for production use; its CLI repository has the same split). Both are
    sound vaults, but neither speaks the Bitwarden API, so `bw` and `scripts/vault.mjs` would not
    work with them. The permissive contour connects to Bitwarden Cloud or a server the client
    licenses instead (docs/secrets.md "Connect").
- UI kit ([docs/ui.md](ui.md), [ADR 0023](adr/0023-ui-kit-and-checks.md)); code dependencies,
  checked by the gate: `radix-ui` (MIT; the shadcn/ui primitives, replacing the separate
  `@radix-ui/react-*` packages), `react-hook-form` and `@hookform/resolvers` (MIT), `zod` (MIT),
  `cmdk` (MIT, command palette and combobox), `react-day-picker` (MIT, calendar; brings
  `date-fns`/`@date-fns/tz`, MIT), and `@axe-core/playwright` with `axe-core` (MPL-2.0, tests
  only, unmodified; see ADR 0005). shadcn/ui itself is MIT and copied into the repo by its CLI,
  not installed. Not added: Storybook 10.6.6 and Ladle 5.1.1, which fail the gate through
  `caniuse-lite` (CC-BY-4.0) and, for Ladle, `only` (no license declared); the dev gallery at `/dev/ui`
  replaces them.
  - CI tooling, not dependencies: Lighthouse CI runs through `pnpm dlx` exactly as for the site
    (note above), in `.github/workflows/ui.yml`. The `impeccable` design detector
    ([Apache-2.0](https://github.com/pbakaus/impeccable/blob/main/LICENSE)) runs as the
    upstream release binary, pinned by version and SHA-256 in the same workflow; the impeccable
    skill is installed by developers who want it, not vendored.
- PII redaction ([docs/support.md](support.md#personal-data)) adds no new image: the `pii`
  profile runs the worker image with another command. Code dependencies, checked by the gate:
  `presidio-analyzer` and `presidio-anonymizer` (Microsoft Presidio, MIT), spaCy 3.8 (MIT) with
  `thinc`, `blis`, `srsly`, `cymem`, `preshed`, `murmurhash`, `wasabi`, `weasel`, `confection`,
  `catalogue` (MIT or BSD), the English model `en_core_web_sm` 3.8.0 (MIT, installed from its
  GitHub release wheel, pinned in `uv.lock` by hash), `phonenumbers` (Apache-2.0), `tldextract`
  (BSD-3-Clause), `numpy` (`BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0`) and `regex`
  (`Apache-2.0 AND CNRI-Python`). Zlib and CNRI-Python were added to the allowlist for the last
  two (owner decision 2026-11-07, ADR 0005), and the aliases "BSD License" (`Jinja2`, `blis`),
  "Apache 2.0" (`requests-file`) and "ISC License" (`shellingham`).
- LiteLLM gateway (ADR 0024): `litellm` (MIT) pulls `tiktoken` 0.14.0, whose metadata has no
  License-Expression and no classifiers; its License field is the full MIT text. Checked against
  its LICENSE file and accepted as `MIT` through a reviewed-package entry pinned to that exact
  version (`REVIEWED` in `scripts/license-check.mjs`, owner approval 2026-11-07, ADR 0005); any
  other version fails the gate again until reviewed.
- Sign-up protection (docs/security.md): `mailchecker` (MIT) bundles its disposable-domain list
  inside the package's JS file; the list is part of the MIT-licensed package, not a separate
  data file, and updates only with the dependency version.
- License gate tooling (dev group of the worker, not in the image): `license-expression`
  (Apache-2.0, parses the SPDX expressions) with `boolean.py` (BSD-2-Clause). Its wheel also
  carries the ScanCode LicenseDB index (`license_expression/data/scancode-licensedb-index.json`),
  which its `.ABOUT` file marks CC-BY-4.0 and whose license text ships next to it; the package
  metadata the gate reads says Apache-2.0. It is a data file of a dev tool, run unmodified and
  never shipped.

## Pending nao integration

nao is not bundled or installable. At v0.4.15 its core is Apache-2.0, while
[`LICENSE-ENTERPRISE`](https://github.com/getnao/nao/blob/v0.4.15/LICENSE-ENTERPRISE)
covers Enterprise-marked files. The ordinary startup path calls a marked helper even without
`NAO_LICENSE`. The image's core-only production boundary therefore needs upstream clarification.
See the [configuration draft](nao-draft.md) and
[ORGFOLD-162](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-162/). This pending image is excluded
from both the standard and permissive stack. DBHub uses MIT and runs in either contour.

## Permissive twin (replacement map)

Some enterprise clients ban AGPL (or any non-permissive license) in on-premises deliveries,
even for unmodified separate containers. Every non-permissive container has a permissive twin;
the app code and config do not change, only the compose files:

```sh
docker compose -f docker-compose.yml -f compose.permissive.yaml --profile observability up -d
# or once: COMPOSE_FILE=docker-compose.yml:compose.permissive.yaml in .env
```

| Component             | Default (license)                                   | Permissive twin (license)                                                                      | What you lose                                                                                                                                                                                          |
| --------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rate-limit store      | Redis 8 (RSALv2/SSPLv1/AGPLv3)                      | Valkey 9 (BSD-3-Clause), same protocol and `REDIS_URL`                                         | Nothing the app uses. Redis-only modules/features (e.g. Redis Query Engine) are not in Valkey.                                                                                                         |
| Logs                  | Loki (AGPL-3.0)                                     | none: `docker compose logs`, or ship the collector's logs to any OTLP backend you license      | Central log search, log-to-trace links, log retention. The collector still runs; its Loki log pipeline is dropped.                                                                                     |
| Dashboards/alerts UI  | Grafana (AGPL-3.0)                                  | Prometheus UI (graphs, `/alerts`) + Jaeger UI (traces), both Apache-2.0                        | Provisioned dashboards, one pane across logs/metrics/traces, Grafana alerting UI. Both stacks keep the Prometheus rules in `infra/otel/alerts.yml` and [Alertmanager notifications](observability.md). |
| Error tracking        | GlitchTip (MIT), already permissive                 | (Sentry SaaS / self-hosted is FSL: a bigger, not a more permissive, option)                    | n/a                                                                                                                                                                                                    |
| Object storage        | SeaweedFS (Apache-2.0), already permissive          | n/a                                                                                            | n/a                                                                                                                                                                                                    |
| Social posting        | Postiz (AGPL-3.0, `marketing` profile)              | none in compose: post natively, or run Mixpost Lite (MIT, Laravel + MySQL) separately          | One calendar for every network, scheduling, team approval. SerpBear (MIT) and the site are unaffected.                                                                                                 |
| CRM                   | Twenty (AGPL-3.0, `crm` profile)                    | none in compose: a SaaS CRM behind the same `Crm` class, or Krayin (MIT, Laravel) separately   | Customer records in the stack. The sync dry-runs until another CRM is wired in (docs/crm.md "Swapping the CRM").                                                                                       |
| Secrets vault         | Vaultwarden (AGPL-3.0, `vault` profile)             | none in compose: connect `scripts/vault.mjs` to Bitwarden Cloud or a licensed Bitwarden server | The vault in the stack. The wrapper, the agent rules and the deploy flow are unchanged (docs/secrets.md "Connect").                                                                                    |
| Team wiki             | Docmost (AGPL-3.0, `docmost` profile)               | none in compose: connect AppFlowy (paid licence), or run BookStack (MIT) separately            | The wiki in the stack. Nothing else depends on it.                                                                                                                                                     |
| Coding-agent consoles | T3 Code, Paseo, bb and Orca with proprietary CLIs   | Use a separately managed development environment                                               | All four install profiles are disabled.                                                                                                                                                                |
| Agent teams           | Paperclip (MIT core, with bundled proprietary CLIs) | Connect an existing Paperclip service                                                          | The on-stack Paperclip profile is disabled. Staff access remains behind Orgfold’s sign-in gate.                                                                                                        |

SBOMs and notices for a delivery: `pnpm run sbom` writes one CycloneDX SBOM per image (both
twins, all profiles) and `THIRD_PARTY_NOTICES.md` to `dist/sbom/` (also a CI artifact on
`v*` tags).

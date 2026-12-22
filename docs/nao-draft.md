# nao integration draft

Status as of 2026-12-22. nao is held pending clarification of the upstream license boundary.
It is absent from the installable catalog and the stack's marketing table. The nao core uses
Apache-2.0, while Enterprise-marked files use the commercial license. At tag v0.4.15, normal
startup calls `logLicenseStatus` from an Enterprise-marked file even without `NAO_LICENSE`.
Disabling paid features therefore does not establish that startup executes only core code.
Obtain upstream written clarification or an approved core-only image before enabling this draft.

The intended configuration for an approved image is the following. This is a configuration
outline and is not an executable Compose profile.

```yaml
environment:
  NAO_DEFAULT_PROJECT_PATH: /app/project
  DB_URI: sqlite:/state/db.sqlite
  POSTHOG_DISABLED: "true"
  BETTER_AUTH_URL: https://analytics.example.com
  BETTER_AUTH_SECRET: <generated deployment secret>
  OPENAI_API_KEY: <approved provider key>
volumes:
  - ./approved-nao-context:/app/project:ro
  - nao_state:/state
```

The context must use only the isolated analytics copy's reader role, with a statement timeout.
Prepare the `/state` volume for the image's `nao` user before starting. The first signup becomes
administrator, so complete it through the staff gate before granting other users access. One
project and no enterprise-only SSO or multi-project settings are planned. An LLM API key is
required for paid model inference. CLI subscriptions are not the provider interface here.

Before enabling, pin and verify the approved image, add an install/connect catalog entry,
document state backups and add a legal processor entry covering context, queries and results
sent to the selected LLM provider. The provider's processing region and retention settings need
to match the deployment's data policy. Verify with synthetic data before connecting a copy.

Primary sources at v0.4.15 are the [core license](https://github.com/getnao/nao/blob/v0.4.15/LICENSE),
[commercial license](https://github.com/getnao/nao/blob/v0.4.15/LICENSE-ENTERPRISE),
[startup helper](https://github.com/getnao/nao/blob/v0.4.15/apps/backend/src/services/license-startup.ts)
and [server startup](https://github.com/getnao/nao/blob/v0.4.15/apps/backend/src/app.ts).

[ORGFOLD-162 · Product analytics tools](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-162/)

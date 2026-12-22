# Query an analytics copy with DBHub

DBHub gives an agent SQL access over MCP. Install it from Stack or run
`pnpm run infra -- add dbhub production` from the setup checkout. Install the staff gate first.
The optional `dbhub` profile includes a separate PostgreSQL instance and a database reader.
It reserves 1.5 GiB across the two containers. The copy starts empty.

Populate this copy with an explicitly approved export that excludes personal columns and free
text. For example, load daily product totals and statuses. Do not copy users, emails, customer
records, prompts, attachments, session identifiers or raw event payloads. Pseudonymous user
identifiers still require a privacy review. Review small groups and rare events for disclosure
risks before exposing them. This integration does not automatically export production data.

Load the approved SQL export through the copy's administrator, from the setup directory.

```sh
docker compose exec -T dbhub-copy psql -U postgres -d analytics < approved-analytics.sql
```

Tables must be in the `public` schema and owned by `postgres` so the reader's default SELECT
grants apply. Include a snapshot timestamp in the export and have the agent check it before
answering. The copy administrator credentials stay in the database container. DBHub receives
only its separate reader password and bearer token. Neither container joins the application's
database network or publishes a host port. No production connection string is passed to DBHub.

The reader has SELECT access and database defaults of read-only transactions and a 30-second
statement timeout. It has no schema creation or temporary-table privileges. DBHub additionally
sets `readonly = true`, a 30-second query timeout and a maximum of 500 returned rows. The
database role is the permission boundary, and DBHub's SQL checks add another restriction.

## Connect your agent

The MCP endpoint is `DBHUB_PUBLIC_URL` plus `/mcp`, by default
`https://data.example.com/mcp`. Configure the agent's MCP client with that URL and
`Authorization: Bearer <DBHUB_AUTH_TOKEN>`. Obtain the token from the encrypted setup settings
through the approved secret workflow. Do not put it in a URL, a repository or a screenshot.
The token grants access to the whole approved copy. Give it only to trusted staff and agents.

Machine API and MCP requests require the bearer token. The browser workbench requires Orgfold
staff sign-in. For staff browser requests Caddy supplies DBHub's token after checking the
session, so staff do not need to paste the shared token into the workbench. DBHub's health endpoint has no
database content and is not exposed as a machine route. Rotating `DBHUB_AUTH_TOKEN` and
restarting DBHub invalidates the previous token. Agent queries may send results to that agent's
model provider. Use the same approved-data and provider policy as the rest of the team.
An explicit Authorization header on a machine route always takes precedence over a staff
cookie, so a revoked token cannot inherit browser credentials.

## Connect an existing DBHub

Choose **Connect** and supply its HTTPS origin and bearer token. Verify that it points to an
approved analytics copy, with a read-only database role and a server-side statement timeout.
The connection check verifies that anonymous API requests are refused and authenticated API
requests work. It cannot certify the connected server's export allowlist or database grants.
Review those on the database host before connecting. Do not use a production database endpoint.
The external credential is kept separately as `DBHUB_CONNECT_TOKEN`. Changing the server origin
requires entering a new token. Switching modes retains the installed copy's database passwords
for its existing volume, but never sends the installed server's bearer token to another server.

The `dbhub_copy` volume is disposable and is [not in application backups](backups.md).
To rebuild it, create a fresh copy, load the approved export and check its snapshot timestamp
and SELECT permissions before handing its token back to agents. Rotating a database password
requires updating the database role and encrypted setup settings together.

DBHub 2.4.0 is pinned by image digest and uses the upstream
[MIT license](https://github.com/bytebase/dbhub/blob/v2.4.0/LICENSE).
See upstream [bearer authentication](https://github.com/bytebase/dbhub/blob/v2.4.0/docs/docs/config/command-line.mdx#--auth-token)
and [read-only mode](https://github.com/bytebase/dbhub/blob/v2.4.0/docs/docs/config/read-only-mode.mdx).

[ORGFOLD-162 · Product analytics tools](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-162/)

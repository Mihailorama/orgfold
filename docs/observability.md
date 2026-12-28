# Alert notifications

In the `observability` profile, Prometheus evaluates `infra/otel/alerts.yml` and sends firing
alerts to `alertmanager:9093` on the Compose network. This also works with the permissive
override and in production. **Alerts go nowhere by default.** The null receiver discards
notifications until you set at least one destination. You can still inspect the rules at
[Prometheus /alerts](http://localhost:9090/alerts) locally.

## Configure receivers

Set any combination of these variables in the local Compose environment or the
[encrypted deployment env](secrets.md). Leave unused settings empty. Each configured
destination receives firing and resolved notifications grouped by alert name and severity.

- `ALERTMANAGER_EMAIL_TO` sets the recipient, for example `on-call@example.com`. It reuses
  [`SMTP_URL` and `MAIL_FROM`](email.md). Use `smtp://` for required STARTTLS or `smtps://`
  for implicit TLS. URL-encode credentials. Local Compose defaults to the Mailpit service
  at `smtp://mailpit:1025?tls=none`. Use that address inside Docker if your host env sets
  `localhost`. Plain SMTP is for local testing only and cannot include credentials.
- `ALERTMANAGER_WEBHOOK_URL` receives the [Alertmanager JSON payload](https://prometheus.io/docs/alerting/latest/configuration/#webhook_config)
  over HTTP POST.
- `ALERTMANAGER_SLACK_URL` takes a Slack-compatible incoming webhook URL. It sends a Slack
  message to the channel connected to that webhook.

Use HTTPS for remote endpoints. Treat webhook URLs as secrets. The container renders its
configuration on startup in a private file on tmpfs. Recreate it after changing settings.
Keep the backup rules in mind when enabling delivery. Without the [backup overlay](backups.md),
`BackupMetricsMissing` fires after one hour.

## Test a notification locally

For a Mailpit-only test, leave both webhook settings empty and run the following from the
repository root. The test alert goes to **all configured destinations**.

```sh
ALERTMANAGER_EMAIL_TO=on-call@example.com SMTP_URL='smtp://mailpit:1025?tls=none' \
  docker compose --profile observability up -d --wait mailpit alertmanager prometheus
docker compose exec alertmanager amtool check-config /tmp/alertmanager.yml
docker compose exec alertmanager amtool --alertmanager.url=http://127.0.0.1:9093 \
  alert add alertname=ReceiverCheck severity=ticket --annotation='summary="Test from amtool"'
```

Wait about 30 seconds for the first group, then check [Mailpit](http://localhost:8025)
for `ReceiverCheck`. This tests delivery directly from Alertmanager. To check the Prometheus
connection separately, look for `alertmanager:9093` in the active targets of the
[Alertmanagers API](http://localhost:9090/api/v1/alertmanagers). Validate any rule changes
with `docker compose exec prometheus promtool check config /etc/prometheus/prometheus.yml`.

See [ADR 0010](adr/0010-observability-twins-sbom.md) and
[🟡 P1 ORGFOLD-20, alert notifications](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-20/).

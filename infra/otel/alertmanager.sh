#!/bin/sh
# ORGFOLD-20: render only in the container's tmpfs. The official image includes BusyBox.
set -eu
umask 077
config=/tmp/alertmanager.yml
awk -f - > "$config" <<'AWK'
function invalid(key) {
    print "{\"level\":\"error\",\"msg\":\"Invalid " key " for Alertmanager\"}" > "/dev/stderr"
    exit 1
}

function quote(s) {
    if (s ~ /[[:cntrl:]]/) invalid("receiver setting")
    gsub(/'/, "''", s)
    return "'" s "'"
}

# Decode userinfo only after splitting the URL. A literal + stays a plus.
function decode(s,    out, hex) {
    while (match(s, /%/)) {
        hex = substr(s, RSTART + 1, 2)
        if (hex !~ /^[[:xdigit:]][[:xdigit:]]$/ || hex == "00") invalid("SMTP_URL")
        out = out substr(s, 1, RSTART - 1) sprintf("%c", ("0x" hex) + 0)
        s = substr(s, RSTART + 3)
    }
    return out s
}

function email(to,    url, sender, implicit, plain, host, userinfo, sep, port) {
    url = ENVIRON["SMTP_URL"]
    sender = ENVIRON["MAIL_FROM"]
    if (!index(sender, "@") || !index(to, "@") || index(sender, "{{") || index(to, "{{"))
        invalid("mail address")
    if (url !~ /^smtps?:\/\//) invalid("SMTP_URL")
    implicit = url ~ /^smtps:/
    plain = url ~ /[?&]tls=none(&|$)/
    sub(/^smtps?:\/\//, "", url)
    if (plain && implicit) invalid("SMTP_URL")
    sub(/\?.*$/, "", url)
    sub(/\/$/, "", url)
    host = url
    if (sub(/^.*@/, "", host)) {
        if (plain || url !~ /^[^:@]+:[^@]*@/) invalid("SMTP_URL")
        userinfo = substr(url, 1, length(url) - length(host) - 1)
    }
    if (host !~ /^([a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\])(:[0-9]+)?$/) invalid("SMTP_URL")
    if (match(host, /:[0-9]+$/)) {
        port = substr(host, RSTART + 1) + 0
        if (port < 1 || port > 65535) invalid("SMTP_URL")
    } else host = host (implicit ? ":465" : ":587")

    print "    email_configs:"
    print "      - to: " quote(to)
    print "        from: " quote(sender)
    print "        smarthost: " quote(host)
    print "        require_tls: " (plain ? "false" : "true")
    print "        force_implicit_tls: " (implicit ? "true" : "false")
    if (userinfo) {
        sep = index(userinfo, ":")
        print "        auth_username: " quote(decode(substr(userinfo, 1, sep - 1)))
        print "        auth_password: " quote(decode(substr(userinfo, sep + 1)))
    }
    print "        send_resolved: true"
}

BEGIN {
    to = ENVIRON["ALERTMANAGER_EMAIL_TO"]
    webhook = ENVIRON["ALERTMANAGER_WEBHOOK_URL"]
    slack = ENVIRON["ALERTMANAGER_SLACK_URL"]
    name = (to || webhook || slack) ? "notifications" : "null"
    print "route:"
    print "  receiver: " quote(name)
    print "  group_by: [alertname, severity]"
    print "receivers:"
    print "  - name: " quote(name)
    if (to) email(to)
    if (webhook) {
        print "    webhook_configs:"
        print "      - url: " quote(webhook)
        print "        send_resolved: true"
    }
    if (slack) {
        print "    slack_configs:"
        print "      - api_url: " quote(slack)
        print "        send_resolved: true"
    }
}
AWK
unset SMTP_URL MAIL_FROM ALERTMANAGER_EMAIL_TO ALERTMANAGER_WEBHOOK_URL ALERTMANAGER_SLACK_URL
# Parser errors can include the supplied webhook URL.
if ! amtool check-config "$config" >/dev/null 2>&1; then
    echo '{"level":"error","msg":"Invalid Alertmanager receiver configuration"}' >&2
    exit 1
fi
exec alertmanager --config.file="$config" --storage.path=/alertmanager --cluster.listen-address= --log.format=json

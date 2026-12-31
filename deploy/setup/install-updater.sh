# Run by infra --install-updater as the bootstrap administrator, once per installation.
set -eu
umask 022
command -v systemctl >/dev/null
if ! command -v git >/dev/null; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y git
fi
root=/usr/local/lib/orgfold-updater/$PROJECT
unit=orgfold-update-$PROJECT
install -d -o root -g root -m 755 "$root"
if ! "$root/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)' 2>/dev/null; then
  docker run --rm --entrypoint cat node:22-bookworm-slim /usr/local/bin/node > "$root/node.next"
  chmod 755 "$root/node.next"
  "$root/node.next" --version
  mv "$root/node.next" "$root/node"
fi
# Installation never interrupts an update.
exec 9>"$DEPLOY_PATH/.deploy.lock"
flock -n 9 || exit 5
printf %s "$BUNDLE" | base64 -d | tar --no-same-owner -xf - -C "$root"
chmod 644 "$root"/*.mjs "$root/upstream.json"
cat > "/etc/systemd/system/$unit.service" <<SERVICE
[Unit]
Description=Check approved Orgfold releases for $PROJECT
After=docker.service network-online.target
Requires=docker.service
[Service]
Type=oneshot
User=$DEPLOY_USER
WorkingDirectory=$DEPLOY_PATH
UMask=0077
TimeoutStartSec=45min
ExecStart=$root/node $root/console-update.mjs
SERVICE
cat > "/etc/systemd/system/$unit.timer" <<TIMER
[Unit]
Description=Poll for an approved Orgfold release for $PROJECT
[Timer]
OnBootSec=45s
OnUnitInactiveSec=30s
[Install]
WantedBy=timers.target
TIMER
systemctl daemon-reload
flock -u 9
systemctl enable --now "$unit.timer"

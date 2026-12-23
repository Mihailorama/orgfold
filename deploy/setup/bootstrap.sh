# Server bootstrap for `pnpm run infra` (scripts/infra.mjs, docs/setup.md). Runs as root on the
# server through `ssh <admin>@<host> sh -s` (or `sudo -n sh -s`); infra.mjs prepends
# DEPLOY_USER, DEPLOY_PATH, CLIENT_SSH_PORT (the port this client reached) and STEP. Debian or
# Ubuntu. Every step checks before it acts, so a
# re-run after a failure continues where it stopped.
#   STEP=base     Docker Engine + Compose from Docker's apt repository, the deploy user (docker
#                 group, the admin's authorized keys), DEPLOY_PATH, firewall (ufw: ssh, 80, 443)
#   STEP=harden   password login off (sshd drop-in), run only after a key login as the deploy
#                 user worked
#   STEP=ports    print the SSH ports the firewall keeps open (tests: SSHD_DUMP, SOCKET_LISTEN)
set -eu
export LC_ALL=C

# SSH ports to keep open: the one the client used, every `port` and `listenaddress host:port` of
# `sshd -T`, and the ListenStream of a socket-activated ssh.socket (it overrides sshd's Port).
ssh_ports() {
  dump=${SSHD_DUMP-$(sshd -T 2>/dev/null || :)}
  sock=${SOCKET_LISTEN-$(systemctl show -p Listen ssh.socket 2>/dev/null || :)}
  {
    printf '%s\n' "${CLIENT_SSH_PORT:-}"
    printf '%s\n' "$dump" | awk '$1 == "port" { print $2 } $1 == "listenaddress" { n = split($2, a, ":"); if (n > 1) print a[n] }'
    printf '%s\n' "$sock" | tr ' ' '\n' | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p'
  } | grep -E '^[0-9]+$' | sort -un | tr '\n' ' '
}
if [ "$STEP" = ports ]; then ssh_ports; exit 0; fi
provider_agents() {
  { dpkg-query -W -f='${db:Status-Status} ${binary:Package}\n' qemu-guest-agent walinuxagent google-guest-agent google-guest-agent-manager open-vm-tools xe-guest-utilities 2>/dev/null || :; } |
    awk '$1 == "installed" { sub(/:.*/, "", $2); print $2 }' | sort -u
}
if [ "$STEP" = provider-agents ]; then provider_agents; exit 0; fi
docker_activity() {
  state=$(systemctl show -p ActiveState --value docker.service) || return 1
  case "$state" in
    active|reloading|inactive|failed|activating|deactivating) printf '%s\n' "$state" ;;
    *) return 1 ;;
  esac
}
if [ "$STEP" = docker-state ]; then docker_activity; exit 0; fi
[ "$(id -u)" = 0 ] || { echo "bootstrap: needs root (log in as root, or a user with passwordless sudo)" >&2; exit 1; }
. /etc/os-release
case "$ID" in debian | ubuntu) ;; *) echo "bootstrap: $ID is not supported (Debian or Ubuntu)" >&2; exit 1 ;; esac
export DEBIAN_FRONTEND=noninteractive PATH="/usr/sbin:/sbin:$PATH"
say() { printf '  %s\n' "$*"; }

if [ "$STEP" = remove-provider-agents ]; then
  agents=$(provider_agents)
  [ -n "$agents" ] && [ "$agents" = "${PROVIDER_AGENTS_APPROVED:-}" ] || {
    echo "Provider agent removal needs explicit approval for the current package list" >&2; exit 1;
  }
  # dpkg refuses reverse dependencies instead of removing additional, unapproved packages.
  dpkg --no-act --remove $agents
  dpkg --remove $agents
fi

if [ "$STEP" = base ]; then
  guard_was_running=no
  guard_initial_state=$(docker_activity) || { echo "Cannot inspect Docker activity; startup files left unchanged" >&2; exit 1; }
  case "$guard_initial_state" in
    active|reloading)
      guard_was_running=yes
      # Read-only preflight: do not leave incompatible hooks on a running installation.
      printf '%s' "$DOCKER_PUBLIC_GUARD" | sh -s -- --check-backend ;;
    inactive|failed) ;;
    *) echo "Docker is changing state; wait for it to settle and run setup again" >&2; exit 1 ;;
  esac
  # Install before apt's Docker post-install scripts can start existing published containers.
  [ -d /run/systemd/system ] || { echo "Persistent Docker port protection requires systemd" >&2; exit 1; }
  guard_script=/usr/local/sbin/orgfold-docker-public-guard
  guard_hook=/etc/systemd/system/docker.service.d/10-orgfold-public-guard.conf
  for f in "$guard_script" "$guard_hook"; do
    [ ! -L "$f" ] && { [ ! -e "$f" ] || [ -f "$f" ]; } || { echo "Unexpected guard configuration file type" >&2; exit 1; }
  done
  guard_previous=$(mktemp -d)
  [ ! -f "$guard_script" ] || cp -p "$guard_script" "$guard_previous/script"
  [ ! -f "$guard_hook" ] || cp -p "$guard_hook" "$guard_previous/hook"
  guard_pending=yes
  restore_guard_on_failure() {
    result=$?
    trap - EXIT
    set +e
    if [ "$result" != 0 ] && [ "$guard_pending" = yes ]; then
      restored=yes
      if ! guard_current_state=$(docker_activity); then
        echo "Cannot verify Docker activity; previous startup files kept at $guard_previous" >&2
        exit "$result"
      fi
      if [ "$guard_was_running" != yes ] || { [ "$guard_current_state" != active ] && [ "$guard_current_state" != reloading ]; }; then
        for unit in docker.service docker.socket; do
          if state=$(systemctl show -p LoadState --value "$unit"); then
            case "$state" in
              loaded) systemctl stop "$unit" || restored=no ;;
              not-found) ;;
              *) restored=no ;;
            esac
          else restored=no; fi
        done
      fi
      if [ "$restored" != yes ]; then
        echo "Cannot stop pending Docker activation safely; previous startup files kept at $guard_previous" >&2
        exit "$result"
      fi
      for kind in script hook; do
        if [ "$kind" = script ]; then target=$guard_script; else target=$guard_hook; fi
        if [ -f "$guard_previous/$kind" ]; then cp -p "$guard_previous/$kind" "$target" || restored=no
        else rm -f "$target" || restored=no; fi
      done
      systemctl daemon-reload || restored=no
      if [ "$restored" != yes ]; then
        echo "Cannot fully restore Docker startup files; recovery copies kept at $guard_previous" >&2
        exit "$result"
      fi
      echo "Bootstrap failed; previous Docker startup configuration restored. Docker was not restarted without protection." >&2
    fi
    rm -f "$guard_previous/script" "$guard_previous/hook"
    rmdir "$guard_previous"
    exit "$result"
  }
  trap restore_guard_on_failure EXIT
  install -d -m 755 /usr/local/sbin /etc/systemd/system/docker.service.d
  printf '%s' "$DOCKER_PUBLIC_GUARD" >/usr/local/sbin/orgfold-docker-public-guard
  chmod 755 /usr/local/sbin/orgfold-docker-public-guard
  printf '%s' "$DOCKER_PUBLIC_GUARD_DOCKER" >/etc/systemd/system/docker.service.d/10-orgfold-public-guard.conf
  systemctl daemon-reload
  if ! command -v ufw >/dev/null || ! command -v ip >/dev/null || ! command -v iptables >/dev/null || ! command -v ip6tables >/dev/null; then
    apt-get update -qq
    apt-get install -yqq ufw iproute2 iptables >/dev/null
  fi
  systemctl daemon-reload
  systemctl enable ufw.service >/dev/null
  # Cover host-network listeners and IPv6 userland proxies before Docker can start.
  sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw
  ports=$(ssh_ports)
  [ -n "$ports" ] || { echo "bootstrap: cannot tell the SSH port: firewall left off (no lockout)" >&2; exit 1; }
  for p in $ports; do ufw allow "$p/tcp" >/dev/null; done
  for r in 80/tcp 443/tcp 443/udp; do ufw allow "$r" >/dev/null; done
  ufw default deny incoming >/dev/null
  ufw status | grep -q '^Status: active' || ufw --force enable >/dev/null
  ufw reload >/dev/null
  /usr/local/sbin/orgfold-docker-public-guard --prepare
  # Docker's apt repository (https://docs.docker.com/engine/install/), never the convenience script.
  if ! docker compose version >/dev/null 2>&1; then
    say "installing Docker Engine and the Compose plugin"
    apt-get update -qq
    apt-get install -yqq ca-certificates curl gnupg >/dev/null
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /tmp/docker.asc
    # Docker's release key, fingerprint from https://docs.docker.com/engine/install/
    gpg --show-keys --with-colons /tmp/docker.asc | grep -q '^fpr:*9DC858229FC7DD38854AE2D88D81803C0EBFCD88:' ||
      { echo "bootstrap: Docker's apt key has an unexpected fingerprint: not trusted" >&2; exit 1; }
    install -m 0644 /tmp/docker.asc /etc/apt/keyrings/docker.asc && rm -f /tmp/docker.asc
    printf 'Types: deb\nURIs: https://download.docker.com/linux/%s\nSuites: %s\nComponents: stable\nSigned-By: /etc/apt/keyrings/docker.asc\n' \
      "$ID" "${UBUNTU_CODENAME:-$VERSION_CODENAME}" >/etc/apt/sources.list.d/docker.sources
    apt-get update -qq
    apt-get install -yqq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
  else
    say "Docker: $(docker --version)"
  fi
  command -v curl >/dev/null || apt-get install -yqq curl >/dev/null
  systemctl start docker
  i=0
  until docker info >/dev/null 2>&1; do
    i=$((i + 1)); [ "$i" -lt 30 ] || { echo "bootstrap: Docker does not start" >&2; exit 1; }; sleep 1
  done
  /usr/local/sbin/orgfold-docker-public-guard
  guard_pending=no
  systemctl enable docker >/dev/null

  id "$DEPLOY_USER" >/dev/null 2>&1 || { useradd -m -s /bin/bash "$DEPLOY_USER"; say "created user $DEPLOY_USER"; }
  usermod -aG docker "$DEPLOY_USER"
  home=$(getent passwd "$DEPLOY_USER" | cut -d: -f6)
  install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$home/.ssh"
  keys="$home/.ssh/authorized_keys"
  touch "$keys"
  # The keys the admin logs in with (root, or the sudo user) also open the deploy user.
  admin_home=$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)
  [ -f "$admin_home/.ssh/authorized_keys" ] || { echo "bootstrap: $admin_home/.ssh/authorized_keys missing" >&2; exit 1; }
  while IFS= read -r k; do
    [ -z "$k" ] || grep -qxF "$k" "$keys" || printf '%s\n' "$k" >>"$keys"
  done <"$admin_home/.ssh/authorized_keys"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$keys" && chmod 600 "$keys"
  # A hardened sshd may let in only listed users: the key alone would then fail with a bare
  # "Permission denied". Say what to change instead (the run is safe to repeat).
  allowed=$(sshd -T 2>/dev/null | awk '$1 == "allowusers" { print $2 }' | tr '\n' ' ')
  if [ -n "$allowed" ] && ! printf '%s\n' $allowed | grep -qx "$DEPLOY_USER"; then
    echo "bootstrap: sshd AllowUsers ($allowed) leaves out $DEPLOY_USER: add it to that line in /etc/ssh/sshd_config(.d), reload ssh, run again" >&2
    exit 1
  fi
  install -d -m 755 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$DEPLOY_PATH"

  /usr/local/sbin/orgfold-docker-public-guard
  say "firewall: $(ufw status | grep -c ALLOW) allow rules, everything else incoming denied"
fi

if [ "$STEP" = harden ]; then
  # sshd uses the FIRST value it reads, and Include sshd_config.d/*.conf sits at the top of
  # sshd_config. cloud-init writes 50-cloud-init.conf (often PasswordAuthentication yes), so our
  # drop-in must sort before it. Root keeps key-only login (prohibit-password, not no): each run
  # of `pnpm run infra` re-runs this bootstrap as the admin, and the deploy user has no sudo.
  f=/etc/ssh/sshd_config.d/01-infra.conf
  want='PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password'
  if [ "$(cat "$f" 2>/dev/null)" != "$want" ]; then
    mkdir -p /etc/ssh/sshd_config.d
    printf '%s\n' "$want" >"$f"
    sshd -t
    if [ -d /run/systemd/system ]; then
      systemctl reload ssh 2>/dev/null || systemctl reload sshd
    else
      kill -HUP "$(cat /run/sshd.pid 2>/dev/null || pgrep -o -x sshd)"
    fi
  fi
  sshd -T 2>/dev/null | grep -qx 'passwordauthentication no' || {
    echo "bootstrap: password login is still on: an earlier line in /etc/ssh/sshd_config overrides $f" >&2
    exit 1
  }
  sshd -T 2>/dev/null | grep -Eqx 'permitrootlogin (prohibit-password|without-password)' || {
    echo "bootstrap: root password login is still on: an earlier line overrides $f" >&2
    exit 1
  }
  say "ssh: password login off (root: keys only)"
fi

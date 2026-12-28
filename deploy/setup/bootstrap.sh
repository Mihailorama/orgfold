# Server bootstrap for `pnpm run infra` (scripts/infra.mjs, docs/setup.md). Runs as root on the
# server through `ssh <admin>@<host> sh -s` (or `sudo -n sh -s`); infra.mjs prepends
# DEPLOY_USER, DEPLOY_PATH, CLIENT_SSH_PORT (the port this client reached), KEEP_PORTS and STEP.
# Debian or Ubuntu. Every step checks before it acts, so a re-run continues where it stopped.
#   STEP=base     Docker Engine + Compose from Docker's apt repository, the deploy user (docker
#                 group, the admin's authorized keys), DEPLOY_PATH, firewall
#   STEP=harden   password login off (sshd drop-in), run only after a key login as the deploy
#                 user worked
#   STEP=ports    print the SSH ports the firewall keeps open (tests: SSHD_DUMP, SOCKET_LISTEN)
#   STEP=firewall check SS_LISTEN and DOCKER_PS fixtures and print the exact ufw allow list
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

# ORGFOLD-132: inspect published host ports too. Docker can forward them without a socket in ss.
firewall_ports() {
  ports=$(ssh_ports)
  [ -n "$ports" ] || { echo "bootstrap: cannot tell the SSH port: firewall left off (no lockout)" >&2; return 1; }
  web='80/tcp 443/tcp 443/udp'
  printf '%s\n--docker--\n%s\n' "$SS_LISTEN" "$DOCKER_PS" |
    KEEP_PORTS="${KEEP_PORTS:-}" awk -v ssh="$ports" -v web="$web" -v path="$DEPLOY_PATH" '
      BEGIN {
        n = split(web, a, " ")
        for (i=1; i<=n; i++) defaults[a[i]] = 1
        n = split(ssh, a, " ")
        for (i=1; i<=n; i++) host[a[i] "/tcp"] = 1
        n = split(ENVIRON["KEEP_PORTS"], a, / /)
        for (i=1; i<=n; i++) {
          if (a[i] !~ /^[1-9][0-9]*\/(tcp|udp)$/ || a[i]+0 > 65535) {
            print "Invalid KEEP_PORTS. Use ports from 1 to 65535 with /tcp or /udp."
            exit 1
          }
          approved[a[i]] = 1
        }
      }
      function check(addr, proto, docker,    port, rule) {
        port = addr
        sub(/^.*:/, "", port)
        rule = port "/" proto
        if (!docker) print "  listener " rule " (" addr ")"
        # DHCP clients, loopback and link-local sockets need no public allow rule.
        if (!docker && (rule == "68/udp" || rule == "546/udp")) return 0
        sub(/%[^]:]+/, "", addr)
        if (addr ~ /^(127\.|169\.254\.|\[::1\]:)/) return 0
        if (tolower(addr) ~ /^\[?fe[89ab][0-9a-f]:/) return 0
        if (rule in defaults || (!docker && rule in host)) return 0
        seen[rule] = 1
        if (!(rule in approved)) missing[rule] = 1
        return 1
      }
      /^--docker--$/ { containers = 1; next }
      !NF { next }
      !containers { check($5, $1, 0); next }
      {
        split($0, c, "|")
        print "  container " c[1] " " c[2]
        n = split(c[2], mappings, ", ")
        extra = 0
        for (i=1; i<=n; i++) {
          if (split(mappings[i], m, "->") != 2) continue
          sub(/^.*\//, "", m[2])
          extra += check(m[1], m[2], 1)
        }
        if (c[3] != path && !extra) {
          print "  Move or stop " c[1] " before setup. It has no extra published port to approve."
          blocked = 1
        }
      }
      END {
        for (rule in approved) if (!(rule in seen)) {
          print "  No extra listener or publication for " rule
          blocked = 1
        }
        for (rule in missing) {
          print "  Needs approval: " rule
          blocked = 1
        }
        if (blocked) exit 1
      }
    ' >&2 || {
      echo 'Firewall unchanged. Use a dedicated server or approve the listed public ports only.' >&2
      echo 'Set server.keepPorts in the answers file or rerun with e.g. KEEP_PORTS="51820/udp 8443/tcp".' >&2
      return 1
    }
  rules=
  for p in $ports; do rules="$rules$p/tcp "; done
  rules="$rules$web${KEEP_PORTS:+ $KEEP_PORTS}"
}
if [ "$STEP" = firewall ]; then firewall_ports; echo "$rules"; exit 0; fi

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
    active|reloading) guard_was_running=yes ;;
    inactive|failed) ;;
    *) echo "Docker is changing state; wait for it to settle and run setup again" >&2; exit 1 ;;
  esac
  if ! command -v ss >/dev/null; then
    apt-get update -qq
    apt-get install -yqq iproute2 >/dev/null
  fi
  SS_LISTEN=$(ss -H -lntu) || { echo "Cannot inspect TCP/UDP listeners. Firewall unchanged." >&2; exit 1; }
  DOCKER_PS=
  if [ "$guard_was_running" = yes ]; then
    DOCKER_PS=$(
      unset DOCKER_CONTEXT DOCKER_HOST DOCKER_API_VERSION DOCKER_TLS_VERIFY DOCKER_CERT_PATH
      docker --host unix:///var/run/docker.sock ps --format '{{.Names}}|{{.Ports}}|{{.Label "com.docker.compose.project.working_dir"}}'
    ) || { echo "Cannot list running containers. Firewall unchanged." >&2; exit 1; }
  fi
  firewall_ports
  if [ "$guard_was_running" = yes ]; then
    # Read-only preflight: do not leave incompatible hooks on a running installation.
    printf '%s' "$DOCKER_PUBLIC_GUARD" | sh -s -- --check-backend
  fi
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
  # Carry the validated exceptions through Docker restarts and reboots.
  printf '#!/bin/sh\nKEEP_PORTS="%s"\n%s' "${KEEP_PORTS:-}" "$DOCKER_PUBLIC_GUARD" >"$guard_script"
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
  for r in $rules; do ufw allow "$r" >/dev/null; done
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

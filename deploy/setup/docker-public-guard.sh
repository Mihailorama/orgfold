#!/bin/sh
# ORGFOLD-163: ufw does not see Docker DNAT. Match the published port, not the container port.
set -eu
export LC_ALL=C
case ${1:-} in ''|--prepare|--check-backend) ;; *) echo 'Usage: orgfold-docker-public-guard [--prepare|--check-backend]' >&2; exit 1 ;; esac
if [ "${1:-}" != --prepare ]; then
  if ! backend=$(
    unset DOCKER_CONTEXT DOCKER_HOST DOCKER_API_VERSION DOCKER_TLS_VERIFY DOCKER_CERT_PATH
    docker --host unix:///var/run/docker.sock info --format '{{.FirewallBackend.Driver}}'
  ); then echo 'Cannot verify the local Docker backend; Docker Engine/CLI 28+ is required' >&2; exit 1; fi
  [ "$backend" = iptables ] || { echo 'Docker Engine 28+ with the iptables firewall backend is required' >&2; exit 1; }
fi
[ "${1:-}" != --check-backend ] || exit 0
ufw status | grep -q '^Status: active' || { echo 'Host ufw must be active before Docker startup' >&2; exit 1; }
routes4=$(ip -o -4 route show default)
routes6=$(ip -o -6 route show default)
interfaces=$(printf '%s\n' "$routes4" "$routes6" | awk '{for (i=1;i<NF;i++) if ($i=="dev") print $(i+1)}' | sort -u)
[ -n "$interfaces" ] || { echo "Cannot detect the public network interface" >&2; exit 1; }
if [ "${1:-}" != --prepare ] && ! iptables -w 10 -S DOCKER-USER >/dev/null 2>&1; then
  echo "Docker's iptables DOCKER-USER chain is missing. This setup requires the iptables firewall backend." >&2
  exit 1
fi
for table in iptables ip6tables; do
  # Docker may not create its IPv6 chain until an IPv6 network exists.
  "$table" -w 10 -S DOCKER-USER >/dev/null 2>&1 || "$table" -w 10 -N DOCKER-USER
  "$table" -w 10 -C FORWARD -j DOCKER-USER 2>/dev/null || "$table" -w 10 -I FORWARD 1 -j DOCKER-USER
  "$table" -w 10 -S ORGFOLD-PUBLIC >/dev/null 2>&1 || "$table" -w 10 -N ORGFOLD-PUBLIC
  for interface in $interfaces; do
    for port in 80 443; do
      "$table" -w 10 -C ORGFOLD-PUBLIC -i "$interface" -p tcp -m conntrack --ctstate NEW --ctorigdstport "$port" -j RETURN 2>/dev/null ||
        "$table" -w 10 -I ORGFOLD-PUBLIC 1 -i "$interface" -p tcp -m conntrack --ctstate NEW --ctorigdstport "$port" -j RETURN
    done
    "$table" -w 10 -C ORGFOLD-PUBLIC -i "$interface" -p udp -m conntrack --ctstate NEW --ctorigdstport 443 -j RETURN 2>/dev/null ||
      "$table" -w 10 -I ORGFOLD-PUBLIC 1 -i "$interface" -p udp -m conntrack --ctstate NEW --ctorigdstport 443 -j RETURN
    "$table" -w 10 -C ORGFOLD-PUBLIC -i "$interface" -m conntrack --ctstate NEW -j DROP 2>/dev/null ||
      "$table" -w 10 -A ORGFOLD-PUBLIC -i "$interface" -m conntrack --ctstate NEW -j DROP
  done
  # A pre-existing RETURN must not bypass the guard. Do not flush Docker's chains.
  first=$("$table" -w 10 -S DOCKER-USER | sed -n '2p')
  if [ "$first" != '-A DOCKER-USER -j ORGFOLD-PUBLIC' ]; then
    while "$table" -w 10 -C DOCKER-USER -j ORGFOLD-PUBLIC 2>/dev/null; do
      "$table" -w 10 -D DOCKER-USER -j ORGFOLD-PUBLIC
    done
    "$table" -w 10 -I DOCKER-USER 1 -j ORGFOLD-PUBLIC
  fi
done

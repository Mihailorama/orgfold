# The "fresh VPS" of the infra e2e (deploy/setup/e2e.sh): Ubuntu with sshd, root login with a
# password, and cloud-init's sshd drop-in that turns password login on, as many cloud images ship.
# No Docker: the bootstrap installs it. Runs privileged with its own dockerd (Docker-in-Docker, the
# Kamal integration-test pattern). Test only, never a real server.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server systemd systemd-sysv qemu-guest-agent \
  && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd /root/.ssh /etc/docker && chmod 700 /root/.ssh \
  && echo 'root:local-dev-root-password' | chpasswd \
  && printf 'PasswordAuthentication yes\nPermitRootLogin yes\n' >/etc/ssh/sshd_config.d/50-cloud-init.conf \
  && printf '{ "insecure-registries": ["10.54.54.10:5000"], "ipv6": true, "fixed-cidr-v6": "fd54:54:1::/64", "features": { "containerd-snapshotter": false }, "storage-driver": "vfs" }\n' >/etc/docker/daemon.json \
  && systemctl enable ssh.service
# Real PID 1 lets the test exercise the guard after Docker restarts and a fresh server boot.
# VFS avoids nested overlay whiteout restrictions in the disposable Docker-in-Docker fixture.
ENV container=docker
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]

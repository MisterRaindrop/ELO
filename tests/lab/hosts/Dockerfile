# Disposable SSH hosts for the lab. One target per kind of Linux that ELO has to work on.
FROM ubuntu:24.04 AS ubuntu
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      python3 openssh-server tmux git procps ca-certificates \
    && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* && mkdir -p /run/sshd \
    && useradd -m -s /bin/bash dev && passwd -d dev

# The oldest glibc the Node daemon supports (2.28).
FROM almalinux:8 AS alma
RUN dnf install -y -q --setopt=fastestmirror=1 --setopt=retries=20 --setopt=install_weak_deps=0 \
      openssh-server openssh-clients tmux procps-ng tar gzip util-linux && dnf clean all \
    && rm -f /etc/ssh/ssh_host_* /run/nologin && useradd -m -s /bin/bash dev && usermod -p '*' dev

# No glibc: only the static Rust daemon can run here.
FROM alpine:3.22 AS alpine
RUN apk add --no-cache openssh-server bash tmux git procps-ng util-linux-misc tar \
    && adduser -D -s /bin/bash dev && passwd -u dev

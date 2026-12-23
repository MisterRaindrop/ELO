# Toolchain for the remote daemon's Linux build (scripts/remote-daemon/build-remote-daemon.mjs).
# AlmaLinux 8 has glibc 2.28, the floor of the official Node 24 Linux builds the daemon runs on, so
# a pty.node compiled here loads wherever that Node does. The base is pinned per architecture by
# manifest digest; BASE is passed by the build script.
#
# Node 24's headers need C++20, beyond the system gcc 8, so the build uses gcc-toolset-14 as Orca
# does: it links the newer parts of libstdc++ statically, and pty.node needs only the system
# libstdc++ of RHEL 8 (GLIBCXX_3.4.25).
ARG BASE=almalinux:8
FROM ${BASE}
RUN dnf install -y --setopt=install_weak_deps=False gcc-toolset-14-gcc-c++ make python3.11 tar gzip binutils \
 && dnf clean all
ENV PATH=/opt/rh/gcc-toolset-14/root/usr/bin:$PATH

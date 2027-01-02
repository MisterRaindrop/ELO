#!/bin/bash
# Makes the virtual Mac that the lab clones: macOS installed, its own user logged in to the desktop,
# nothing of this Mac mounted. Downloads about 19 GB the first time.
set -euo pipefail
name=${ELO_LAB_MAC_IMAGE:-elo-lab-mac}
cd "$(dirname "$0")"

# About one start in five crashes inside Lima 2.1.1 (see lab.ts), so try a few times.
start() {
  limactl start --tty=false --timeout 20m "$@" && return
  for _ in 1 2 3 4; do limactl start --tty=false --timeout 20m "$name" && return; done
  return 1
}

if limactl list -q | grep -qx "$name"; then start "$name"; else start --name="$name" mac.yaml; fi

limactl shell --workdir / "$name" /bin/bash -s <<'GUEST'
set -euo pipefail
# Lima gave this user a random password and left it in the guest.
root() { sudo -S -p "" "$@" < ~/password; }
# Without a logged-in desktop no app can open a window. macOS reads the password for the automatic
# login from a file XORed with a fixed key, padded to a multiple of 12 bytes.
perl -e 'open F, "<", "$ENV{HOME}/password"; $p = <F>; chomp $p; $p .= "\0"; $p .= "\0" while length($p) % 12;
  @k = (0x7D, 0x89, 0x52, 0x23, 0xD2, 0xBC, 0xDD, 0xEA, 0xA3, 0xB9, 0x1F);
  print map { chr(ord(substr($p, $_, 1)) ^ $k[$_ % 11]) } 0 .. length($p) - 1' > ~/kcpassword
root install -m 600 -o root -g wheel ~/kcpassword /etc/kcpassword
rm ~/kcpassword
root defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser "$(whoami)"
root pmset -a sleep 0 displaysleep 0 disksleep 0
defaults -currentHost write com.apple.screensaver idleTime -int 0
GUEST

limactl stop "$name"
echo "Ready: $name"

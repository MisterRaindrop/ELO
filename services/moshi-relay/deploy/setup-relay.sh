#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

usage() {
  cat <<'HELP'
Run from an interactive terminal with Docker Compose and curl installed.

  setup-relay.sh --mode self-signed [--public-ip 203.0.113.8] [--name engineering]
  setup-relay.sh --mode behind-proxy --url https://relay.example.com \
      --trusted-proxy-cidr 172.18.0.1/32 [--name engineering]

The default mode is self-signed. Pass --public-ip or --trusted-proxy-cidr
multiple times for additional addresses. The first IP is used for pairing.
Re-run with the same options to restart. Existing state is never initialized.
Restore missing TLS files from backup. Only if the original certificate is
lost, set MOSHI_RELAY_REGENERATE_TLS=1 and re-pin all clients after setup.
HELP
}

die() { printf 'setup-relay: %s\n' "$*" >&2; exit 1; }

here=$(cd "$(dirname "$0")" && pwd -P)
config="$here/../moshi-relay.yaml"
volume=moshi-relay-state
state=/var/lib/moshi-relay
container_config=/etc/moshi-relay/moshi-relay.yaml
compose() { docker compose -f "$here/docker-compose.yml" "$@"; }
mode=self-signed
name=engineering
url=
ips=()
proxies=()
while (( $# )); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --mode) mode=${2:?missing mode} ;;
    --name) name=${2:?missing name} ;;
    --public-ip) ips+=("${2:?missing IP}") ;;
    --trusted-proxy-cidr) proxies+=("${2:?missing CIDR}") ;;
    --url) url=${2:?missing URL} ;;
    *) usage >&2; die "unknown option $1" ;;
  esac
  shift 2
done

command -v docker >/dev/null || die "install Docker first"
command -v curl >/dev/null || die "install curl first"
docker compose version >/dev/null || die "Docker Compose is required"
docker info >/dev/null || die "Docker daemon unavailable"
volumes=$(docker volume ls --format '{{.Name}}') || die "cannot list Docker volumes"
existing=false
if [[ -e "$config" || -L "$config" ]] || grep -Fxq "$volume" <<<"$volumes"; then
  [[ -s "$config" && -f "$config" && ! -L "$config" ]] || die "existing state without a regular config, restore moshi-relay.yaml"
  docker volume inspect "$volume" >/dev/null || die "existing config without state, restore $volume"
  grep -Fxq "  mode: $mode" "$config" || die "mode differs from existing config, check $config"
  existing=true
elif [[ ! -t 0 || ! -t 1 ]]; then
  die "first setup requires an interactive terminal for the one-time pairing URI"
fi

curl_args=(--noproxy '*' -fs --max-time 2)
case "$mode" in
  self-signed)
    [[ -z "$url" && ${#proxies[@]} == 0 ]] || die "use --public-ip with self-signed mode"
    export RELAY_PUBLISH=8443:8443
    health=https://127.0.0.1:8443/healthz
    # Only the credential-free local probe uses an unverified certificate.
    curl_args+=(--insecure)
    if ! $existing; then
      if (( ! ${#ips[@]} )); then
        detected=$(hostname -I 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i ~ /^[0-9.]+$/ && $i !~ /^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/) {print $i;exit}}' || true)
        [[ -n "$detected" ]] || die "no public IPv4 detected, specify --public-ip"
        ips+=("$detected")
      fi
      for ip in "${ips[@]}"; do
        [[ $ip =~ ^[a-fA-F0-9:.]+$ ]] || die "invalid IP"
      done
      address=${ips[0]}
      [[ $address != *:* ]] || address="[$address]"
      url="https://$address:8443"
    fi
    ;;
  behind-proxy)
    (( ! ${#ips[@]} )) || die "do not supply --public-ip behind a proxy"
    export RELAY_PUBLISH=127.0.0.1:8443:8443
    health=http://127.0.0.1:8443/healthz
    if ! $existing; then
      url=${url%/}
      [[ $url =~ ^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$ ]] || die "supply --url https://relay.example.com"
      (( ${#proxies[@]} )) || die "supply the proxy peer's --trusted-proxy-cidr"
      for cidr in "${proxies[@]}"; do
        [[ $cidr =~ ^[a-fA-F0-9:.]+/[0-9]+$ && $cidr != */0 ]] || die "invalid or unrestricted proxy CIDR"
      done
    fi
    ;;
  *) die "mode must be self-signed or behind-proxy" ;;
esac

write_config() {
  printf 'listen_addr: "0.0.0.0:8443"\ntls:\n  mode: %s\n  min_version: "1.3"\n' "$mode"
  if [[ $mode == self-signed ]]; then
    printf '  cert_dir: %s/tls\n  public_ips:\n' "$state"
    printf '    - "%s"\n' "${ips[@]}"
  else
    printf '  allow_plaintext_non_loopback: true\ntrusted_proxy_cidrs:\n'
    printf '  - "%s"\n' "${proxies[@]}"
  fi
  printf 'servers: []\nuplink:\n  enabled: true\n  sqlite_path: %s/relay.db\n  instance_meta_path: %s/instance.meta\n' "$state" "$state"
}

compose build relay
new_pin=
if $existing; then
  new_pin=$(compose run --rm --no-deps -T --entrypoint /bin/sh relay -ec '
    cd /var/lib/moshi-relay
    for file in relay.db instance.meta; do
      test -f "$file" && test -s "$file" && test ! -L "$file" || {
        echo "database or marker missing or inaccessible, restore the original volume" >&2
        exit 1
      }
    done
    if test "$1" = self-signed; then
      for file in tls/relay-cert.pem tls/relay-key.pem tls/.current/relay-cert.pem tls/.current/relay-key.pem; do
        if ! test -f "$file" || ! test -s "$file"; then
          if test "$2" != 1; then
            echo "missing $file: restore the original TLS directory or set MOSHI_RELAY_REGENERATE_TLS=1 and re-pin all clients" >&2
            exit 1
          fi
          exec /usr/local/bin/moshi-relay regen-cert --config "$3"
        fi
      done
    fi
  ' setup "$mode" "${MOSHI_RELAY_REGENERATE_TLS:-0}" "$container_config") || die "existing relay state check failed"
else
  # Claim the host config without clobbering a concurrent setup. Any failure
  # after this point requires inspection. Never silently start a second Space.
  (set -C; write_config >"$config") || die "could not create $config exclusively"
  chmod 0644 "$config" # No credentials. The non-root container needs read access.
  docker volume create "$volume" >/dev/null
  init=$(compose run --rm --no-deps -T --entrypoint /bin/sh relay -ec '
    cd /var/lib/moshi-relay
    entries=$(ls -A)
    test -z "$entries" && test -w . || { echo "state not empty or not writable" >&2; exit 1; }
    exec /usr/local/bin/moshi-relay init-space --config "$1" --name "$2"
  ' setup "$container_config" "$name") || die "init-space failed, inspect the config and volume before retrying"
  space=$(sed -n 's/.*"space_id":"\([0-9a-f]*\)".*/\1/p' <<<"$init")
  key=$(sed -n 's/.*"space_key":"\([0-9a-f]*\)".*/\1/p' <<<"$init")
  unset init
  [[ $space =~ ^[0-9a-f]{32}$ && $key =~ ^[0-9a-f]{64}$ ]] || die "invalid init-space response"
fi

if [[ -n "$new_pin" ]]; then
  [[ $new_pin =~ ^[0-9a-f]{64}$ ]] || die "invalid regenerated certificate fingerprint"
  printf 'TLS certificate replaced. Re-pin all clients to %s\n' "$new_pin" >&2
  compose up -d --force-recreate relay
else
  compose up -d relay
fi
ready=false
for ((i=0; i<30; i++)); do
  if probe=$(curl "${curl_args[@]}" "$health") &&
     [[ $probe == *'"ok":true'* && $probe == *'"uplink_v":2'* && $probe == *'"artifacts_v1"'* &&
        $probe == *'"by_token_v1"'* && $probe == *'"reattest_v1"'* ]]; then
    ready=true
    break
  fi
  sleep 1
done
$ready || die "relay unhealthy, check compose logs and restore state if needed"
if $existing; then
  printf 'Existing relay healthy. No new pairing key issued.\n'
  exit 0
fi
marker=$(compose exec -T relay cat "$state/instance.meta")
[[ $marker == "$space" ]] || die "unexpected running instance"
pin=
if [[ $mode == self-signed ]]; then
  fingerprint=$(compose exec -T relay cat "$state/tls/fingerprint.txt")
  [[ $fingerprint =~ ^[0-9a-f]{64}$ ]] || die "invalid certificate fingerprint"
  pin="&fp=$fingerprint"
fi
# Allowed URL characters other than unreserved ASCII are limited above.
encoded=${url//:/%3A}
encoded=${encoded//\//%2F}
encoded=${encoded//\[/%5B}
encoded=${encoded//\]/%5D}
read -r -p "Relay ready. Press Enter to display the private pairing URI once. " _
printf 'elo-uplink://v1?url=%s&space=%s&key=%s%s\n' "$encoded" "$space" "$key" "$pin"
unset key

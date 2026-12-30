# Self-host the ELO mobile and remote host relay

The Go relay connects the ELO desktop app and iPhone companion over WebSockets when both devices can reach the relay. Use the relay URL with TLS 1.3 and pin its self-signed certificate by SHA-256 fingerprint. The iPhone and Mac establish a separate end-to-end encrypted Noise NK session, so the relay forwards encrypted application traffic. The relay can see connection metadata, such as IP addresses and traffic timing.

## Quick start for remote hosts with Docker Compose

Run one of these commands from this directory in a private terminal on the relay host. You need Bash, Docker with Compose, and curl. The script builds the existing [Dockerfile](Dockerfile) and runs the relay as its unprivileged user.

```sh
# Self-signed TLS on TCP 8443. Use the address your clients can reach.
./deploy/setup-relay.sh --mode self-signed --public-ip 203.0.113.8 --name engineering

# Or terminate TLS at a reverse proxy running on the Docker host.
./deploy/setup-relay.sh --mode behind-proxy --url https://relay.example.com \
  --trusted-proxy-cidr 172.18.0.1/32 --name engineering
```

* In self-signed mode, allow inbound TCP 8443. Omit `--public-ip` to try local IPv4 detection on Linux. Specify the public address explicitly behind NAT. Repeat the flag for additional certificate IPs. The first address goes into the pairing URI.
* In proxy mode the host publishes only `127.0.0.1:8443`. Forward HTTP and WebSocket traffic there. Replace the example CIDR with the actual proxy peer **as seen by the container** (often the Docker bridge gateway). Overwrite incoming `X-Forwarded-For`, forward `Authorization`, allow 32 MiB PUTs and allow at least 120 seconds for downloads. Keep the container network private. The local probe does not check your proxy's public TLS or routing.

First setup creates `moshi-relay.yaml` and the external Docker volume `moshi-relay-state`. It runs `init-space` only on verified empty storage, starts [Compose](deploy/docker-compose.yml), and waits for the capabilities needed for host setup. Press Enter to display the `elo-uplink://v1?url=…&space=…&key=…` URI once. Self-signed deployments include `&fp=…` from the persisted leaf certificate fingerprint. Import the URI on the desktop and store it privately. The embedded Space key stays valid until rotated.

Re-run the same command to rebuild and restart without changing the config or reissuing credentials. If the config, volume, database or marker is missing from an existing deployment, setup stops. Inspect the state and restore a matching backup. If initialization succeeded but you lost the URI, recover access by rotating the Space key after the relay is healthy.

```sh
docker compose -f deploy/docker-compose.yml logs relay
docker compose -f deploy/docker-compose.yml exec -T relay moshi-relay space rotate-key \
  --config /etc/moshi-relay/moshi-relay.yaml --grace 0s
```

The generated configuration enables uplink with `servers: []`. To add mobile connections, follow the server registration steps below and preserve the generated `uplink` and TLS settings.

## Prepare the manual configuration

1. Copy [`deploy/moshi-relay.example.yaml`](deploy/moshi-relay.example.yaml) to `moshi-relay.yaml`. Replace the example address in `tls.public_ips` with the relay IP address that clients will use. Keep `tls.mode: self-signed`, `tls.min_version: "1.3"`, and a persistent, writable `tls.cert_dir`. Allow inbound TCP on the configured port, 8443 in the example.
2. On the Mac, open **Settings → Phone → Self-hosted relay** and select **Copy Server ID**. Generate a unique secret for that Mac and calculate its hash. The second command hashes the secret as entered in ELO, with no trailing newline.

   ```sh
   relay_secret="$(openssl rand -hex 32)"
   printf '%s' "$relay_secret" | openssl dgst -sha256 -r
   ```

3. Replace `servers: []` with an entry for the Mac. Use its Server ID and the 64 lowercase hexadecimal digits printed by OpenSSL. Keep the original secret in a password manager for the Mac. Only the hash goes into the relay configuration. Repeat with a separate secret for each additional Mac.

   ```yaml
   servers:
     - server_id: "REPLACE_WITH_MAC_SERVER_ID"
       server_secret_hash: "sha256:REPLACE_WITH_64_LOWERCASE_HEX_DIGITS"
   ```

## Run manually with Docker

From this directory, with your edited `moshi-relay.yaml` in place, build and start the image. The named volume preserves the self-signed key and certificate across container replacements.

```sh
docker build -t moshi-relay:local .
docker volume create moshi-relay-state
docker run -d --name moshi-relay --restart unless-stopped \
  -p 8443:8443 \
  --mount type=volume,source=moshi-relay-state,target=/var/lib/moshi-relay \
  --mount "type=bind,source=$PWD/moshi-relay.yaml,target=/etc/moshi-relay/moshi-relay.yaml,readonly" \
  moshi-relay:local
docker logs moshi-relay
```

Keep the config readable by the image's unprivileged `relay` user. For CI or production builds, pin both base images by SHA-256 digest in the [Dockerfile](Dockerfile).

## Run with systemd

With Go 1.26 or later, build the executable on the Linux relay host from this directory. Install your edited config and the [provided unit](deploy/moshi-relay.service). The unit runs as a dynamic user and makes `/var/lib/moshi-relay` writable for certificate state.

```sh
CGO_ENABLED=0 go build -trimpath -o /tmp/moshi-relay .
sudo install -m 0755 /tmp/moshi-relay /usr/local/bin/moshi-relay
sudo install -d -m 0755 /etc/moshi-relay
sudo install -m 0644 moshi-relay.yaml /etc/moshi-relay/moshi-relay.yaml
sudo install -m 0644 deploy/moshi-relay.service /etc/systemd/system/moshi-relay.service
sudo systemctl daemon-reload
sudo systemctl enable --now moshi-relay
sudo journalctl -u moshi-relay -b
```

Use `sudo systemctl reload moshi-relay` after changing the authorized servers. Restart the service for listener or TLS configuration changes. Check the journal to confirm the configuration was accepted.

## Configure the Mac and pair an iPhone

1. Retrieve the 64-digit value logged as `relay TLS fingerprint:` from the relay host over a trusted channel. It identifies the relay certificate and is separate from the Mac identity used for Noise pairing.
2. In **Settings → Phone → Self-hosted relay**, enter `wss://RELAY_IP:8443/ws`, the relay TLS fingerprint, the Mac's Server ID, and its original unhashed Server Secret. You can fill the same four fields by pasting a `moshi-relay://` link into **Quick import link** on the Mac. Percent-encode each query value. The link contains the raw secret, so keep it private.

   ```text
   moshi-relay://?url=wss%3A%2F%2F192.0.2.1%3A8443%2Fws&fp=TLS_SHA256_HEX&id=MAC_SERVER_ID&secret=RAW_SERVER_SECRET
   ```

3. Select **Test connection** and then **Save & enable relay**. Choose **Pair an iPhone…** to generate a one-time QR code. Scan it in the iPhone client within 10 minutes. Create a new QR code when moving a phone from Tailscale direct to relay mode.

Preserve the certificate state directory so existing pins keep working. If the relay certificate is replaced, verify the new fingerprint on the relay host, update the Mac settings, and generate a fresh pairing QR code for each phone.

## Optional TURN credentials

Enable `turn` in the [example YAML](deploy/moshi-relay.example.yaml) only on a relay with registered Macs. Configure coturn with `use-auth-secret`, the same realm and a separate random `static-auth-secret` generated with `openssl rand -hex 32`. Give the relay read-only access to the literal secret via either a protected one-line file or a named environment variable. Keep this key on the VPS. Forward the endpoints below over HTTPS without logging headers or bodies.

The Mac uses `Authorization: Bearer <serverSecret>` on both requests.

* `POST /v1/turn/credentials` accepts JSON such as `{"serverId":"macA","sessionId":"sessionA","deviceAlias":"phoneA"}`. Generate a fresh random session ID per video session. Use an opaque, stable iPhone alias, never a hostname or device ID. Omitting the alias shares one phone quota across that Mac's phones. Identifiers use 1–128 ASCII letters, digits, underscores or hyphens.
* The response contains `mac` and `iphone` ICE server objects, each with `urls`, `username` and `credential`, plus a shared `realm`, `ttlSec` and `expiresAt` (Unix seconds). Send only the iPhone object and expiry over encrypted signaling to the selected iPhone. Repeat the same POST before expiry to renew. Another session or alias receives 409. Issuance attempts including renewals and conflicts count toward the per-server minute limit (429).
* `DELETE /v1/turn/sessions/sessionA?serverId=macA` releases the matching slot (204, idempotent), even if issuance is rate limited.

Run one issuer per server ID. Leases and rate windows are in memory and survive SIGHUP for retained server IDs. SIGHUP validates and swaps TURN settings and file contents together. A failed reload keeps the previous configuration. Restart to change environment values. Coordinate key rotation with coturn. A release or expiry frees the issuer slot only. Existing coturn allocations can continue refreshing. For emergency revocation terminate the allocations on coturn and rotate the secret. Enforce actual bandwidth limits separately on the host.

## Optional v2 remote host relay

The same process can serve v1 mobile connections and the [RFC 0001](../../docs/rfcs/0001-remote-host-relay.md) host relay. Leaving `uplink` disabled keeps the static `servers` configuration, v1 connection limits and `/ws?v=1` behavior. No database or v2 routes are opened in that mode.

### First boot

Uncomment the `uplink` example in [the YAML file](deploy/moshi-relay.example.yaml). Choose absolute paths in a private, persistent directory writable by the relay account. Run administrative commands as that account with the same configuration and working directory as the service. Keep the certificate directory separate from the database. In Docker, mount the same state volume and read-only configuration when running the CLI.

```sh
CGO_ENABLED=0 go build -trimpath .
config=/etc/moshi-relay/moshi-relay.yaml
./moshi-relay init-space --config "$config" --name engineering
./moshi-relay --config "$config"
```

`init-space` prints JSON containing `space_id` and a one-time `space_key`. Save the key in a password manager. Only its SHA-256 digest is stored. Run **one active relay per Space**. The relay holds an exclusive lock on `instance.meta` while serving v2. The CLI can still perform online maintenance.

For direct connections use the TLS setup above. For a TLS-terminating reverse proxy, use `tls.mode: behind-proxy`, a loopback listener, and a nonempty `trusted_proxy_cidrs` containing only your proxies. Have the proxy set the real client address in `X-Forwarded-For`, forward WebSocket upgrade and authorization headers and allow idle times longer than the 35-second heartbeat deadline. Avoid logging credentials or registration bodies. A trusted proxy consumes global TCP capacity and bypasses the per-IP TCP cap. SIGHUP reloads proxy trust for new sockets and HTTP requests, along with v1 credentials. Listener, TLS, memory and uplink settings require restart.

### Protocol

Send JSON for registration and use `Authorization: Bearer <credential>` for authenticated calls. Noise public keys are 32-byte X25519 keys in base64. Owner public keys use Ed25519. Registration times are Unix milliseconds. Roster and pairing timestamps use RFC 3339. The relay rejects browser Origin headers. The host maintains its own authorized client keys and terminates the encrypted Noise IK session. Each dial has a separate pair of binary WebSockets.

| HTTP request | Credential and behavior |
| --- | --- |
| `GET /healthz` | Public probe. A healthy v2 relay without APNs credentials returns `{"ok":true,"uplink_v":2,"apns_configured":false,"capabilities":["artifacts_v1","by_token_v1","reattest_v1","roster_v1","oob_pair_v1","push_v1"]}`. |
| `POST /api/v2/clients/enroll` | Space key. Send `noise_pub_key` and optional `name`. Save the returned `client_id`, `client_token` and `space_id`. |
| `POST /api/v2/join-tokens` | Client token. Returns a single-use `join_token` with a ten-minute lifetime. |
| `HEAD` or `PUT /api/v2/artifacts/{sha256}` | Client token. Check for a binary or upload its raw bytes. A SHA-256 mismatch returns 400. Files over 32 MiB return 413. |
| `GET /dl/{sha256}` | Public binary download. The digest must be exactly 64 lowercase hex digits. Verify it locally against the trusted desktop manifest before extraction. |
| `POST /api/v2/hosts/register` | Send `join_token`, `noise_pub_key`, `secret_hash`, optional `space_id`, `name` and `meta`. Generate the host secret locally. Upload only its lowercase hex SHA-256 digest. Identical retries before expiry return the original `host_id`. A fresh token can re-attest the same active identity. A credential mismatch returns 409. |
| `GET /api/v2/hosts/by-token/{token_hash}` | Client token. Use the lowercase SHA-256 of the join token string. Only its issuer can retrieve the bound host with current presence and matching metadata. A miss, a superseded attestation or another issuer's ticket returns 200 with `{"found":false}`. |
| `GET /api/v2/hosts`, `GET /api/v2/clients` | Client token. Returns the host roster or client records without secrets. |
| `DELETE /api/v2/hosts/{hostId}`, `DELETE /api/v2/clients/{clientId}` | Client token. Revocation disconnects the identity and all its pending and active pairs. Also remove a lost client's authorization on each host. |

The registration body limit is 12 KiB. Phase 1 requests can omit `meta`. For [zero-touch setup](../../docs/rfcs/0002-uplink-zero-touch-up.md), send a JSON object of at most 4096 bytes with `ssh_user`, `ssh_loopback_port` (1–65535), `ssh_host_keys`, `auto_ssh_key_applied`, `attest_token_hash`, `attest_mac`, `arch`, `hostname` and `capabilities`. The relay checks that the token hash matches the presented ticket. The desktop verifies the HMAC before accepting SSH host keys. Keep the attestation secret off the relay. Fresh attestations advance the stored revision once. Retries leave it unchanged. The normal roster and event snapshots omit this metadata.

The cache defaults to `artifacts/` beside the SQLite database. Set `uplink.artifacts_dir` to a dedicated writable directory to override it. The relay verifies uploads before atomic publication and keeps at most 8 files totaling 128 MiB. HEAD and GET refresh the modification time used for eviction. Public downloads have an independent per-IP counter using `limits.ip_rate_limit_per_min`, 8 concurrent slots and a 120-second write deadline. Only upload redistributable artifacts. Backups omit the cache.

The first authenticated host control connection activates a staged host. Expiry prevents registration. Background cleanup removes expired tickets except the latest consumed attestation for each live host, so a disconnected issuer can still discover it. Cleanup also removes hosts still staged after the configured TTL. Both push channels use Ping every 15 seconds and a 35-second Pong deadline.

| WebSocket request | Credential and messages |
| --- | --- |
| `/ws/v2/host/control?hostId=…&bootInstanceId=…` | Host secret. Generate a random boot ID once per host process. Receive `hello_ack` with `controlGen` followed by `dial_request` messages carrying `connectionId`, `controlGen`, and `clientId`. |
| `/ws/v2/client/events` | Client token. Replace local state with the initial `hosts_snapshot` containing `hosts` and `snapshotSeq`. Apply `host_online`, `host_offline`, `host_revoked`, and `host_conflict` in sequence. Reconnect for a fresh snapshot after any gap. |
| `/ws/v2/dial?hostId=…&timeoutSec=15` | Client token. The upgraded socket waits up to 15 seconds for a claim. A shorter positive timeout is allowed. |
| `/ws/v2/accept?hostId=…&controlGen=…&connectionId=…` | Host secret. Only the current generation can claim the request, once. The relay forwards opaque messages in both directions. |

Overlapping boot IDs or rapid alternating takeovers mark a host `identity_conflict` and block dials. Reset and re-register the cloned machine, then resolve the original binding before resuming. The relay cannot identify a never-concurrent clone from shared keys alone.

### Self-hosted APNs wake notifications

For [RFC 0003 §3.5](../../docs/rfcs/0003-ios-direct-uplink.md), set the top-level `apns` section in [the example configuration](deploy/moshi-relay.example.yaml). Mount your PKCS#8 P-256 `.p8` key read-only, separately from the TLS directory. Restart the relay after changing the key or settings. YAML takes precedence over `MOSHI_APNS_KEY_PATH`, `MOSHI_APNS_KEY_ID`, `MOSHI_APNS_TEAM_ID` and `MOSHI_APNS_TOPICS` (comma or whitespace separated). For testing, `MOSHI_APNS_ENDPOINT` overrides both Apple endpoints unless explicitly set in YAML. Use only trusted HTTPS endpoints that support HTTP/2.

* A client registers with `PUT /api/v2/clients/self/push-token` using its client token. Send `device_token` (64–256 lowercase hex characters), `topic` (app bundle ID) and `environment` (`production` or `sandbox`). Set `apns.topics` to restrict accepted bundle IDs. A new registration replaces the old one. `DELETE` on the same path removes it, as does client revocation.
* An active host sends `POST /api/v2/hosts/push-wake` with its own unique host secret and a body such as `{"event":"approval_needed"}`. Other allowed events are `agent_completed` and `agent_error`. Omit `target_client_ids` to reach all registered clients in the Space, or supply a list of client IDs. An empty list selects nobody. Both request bodies are limited to 4 KiB. Each host can send six requests immediately and regains one every five seconds.
* Apple receives a fixed alert and the Space ID, host ID and event category. The relay rejects extra fields. The response counts attempts, APNs acceptances and invalid registrations pruned. If credentials are missing or unusable at startup, `apns_configured` is false, registrations still work and wake requests report zero attempts and deliveries.

### Space ownership and device pairing

| HTTP request | Credential and behavior |
| --- | --- |
| `POST /api/v2/space/owner-anchor` | Client token. Anchor `owner_pub` at `root_epoch` 1. Only the same client, key and epoch can repeat the request. |
| `GET /api/v2/space/owner` | Client token or host secret. Returns the anchor status and current roster version. |
| `POST /api/v2/space/recover-owner` | Replacement client token. Sign a fresh nonce, Space ID, epoch and replacement identity with the owner key. The relay retains the last 1,024 accepted nonce hashes across restarts. A handoff invalidates outstanding pairing tickets from the previous owner. |
| `PUT /api/v2/space/roster` | Current owner's client token. Submit a signed v1 roster up to 256 KiB. Start at version 1, then advance by one. On HTTP 409, fetch the latest roster before retrying. |
| `GET /api/v2/space/roster` | Client token or host secret. Returns `{"found":false}` until publication, then the complete `signed_roster`, including extension fields. |
| `POST /api/v2/client-enroll-tokens` | Current owner's client token. Request a single-use ticket for `macos` or `ios`. The default and maximum lifetime is 600 seconds. |
| `POST /api/v2/clients/enroll-with-token` | Enrollment ticket. Send the Space ID, device type and name, Noise public key, optional SSH key and `proof_mac`. Save the returned client ID and independent client token. Check the owner key and epoch against the pairing link. |
| `GET /api/v2/pairing/{token_hash}` | Issuer's client token. Use the SHA-256 hex digest of the enrollment ticket. Other clients and pending tickets receive `{"found":false}`. |

Use the [canonical encodings](../../src/shared/uplink/roster.ts) for signatures and proofs. Both devices use an empty `clientId` in the pairing MAC because the relay assigns the ID during enrollment. Keep the pairing secret on the devices. The issuer must verify the MAC before granting access in a new roster.

After each commit, host control and client event sockets receive `roster_updated` with `version` and `root_epoch`. Fetch and verify the signed roster after a notification or reconnect. These messages leave the host presence sequence unchanged.

### Capacity and restart

Omit explicit TCP limits to get 2048 global and 256 per IP with uplink enabled. Keep enough capacity for both ends of every active **and pending** pair. Admission reserves one eighth of global capacity each for v1, controls and event connections, capped for controls and events at their respective roster limits. Direct data sockets also leave one quarter of the per-IP ceiling free. Set the OS file descriptor limit above the global cap with room for SQLite and other open files. Large NAT groups may need a higher per-IP ceiling.

Failed authentication is limited by real IP. Authenticated reconnects and dials have separate per-identity and Space-wide limits. Both endpoints count toward their respective pair limits. V1 control reads have a separate reserve of one 65,535-byte message per connected control socket, bounded by the global TCP limit. V2 leaves one eighth of the global data buffer budget for v1, reduced as needed to fit one full pair. A pair shares one byte budget across directions. Queue slots use `max(64, floor(per_pair_queued_bytes / 4096) + 1)`. V2 data waits for queue credit and leaves the final slot for a half-close barrier. Each retained chunk is charged at allocated capacity until delivery or disposal. Write and budget waits default to 20 seconds. Encrypted Fin messages pass through unchanged. A transport close starts a five-second window for the final writes in both directions.

On SIGTERM, new dials receive 503 and `Retry-After`. Active tunnels have up to `drain_timeout_sec` to finish. Set the service manager's stop timeout above that interval. On 429 or transient 503, honor `Retry-After` and add full jitter in `[0, min(30s, 500ms × 2^attempt)]`. Stop reconnecting on 401, 403, revocation or an identity conflict.

### Key rotation and incident response

```sh
./moshi-relay space rotate-key --config "$config" --grace 24h
./moshi-relay space emergency-lockdown --config "$config" --since 2026-01-01T00:00:00Z
```

Normal rotation prints a fresh Space key and retains only the immediately previous key for the requested grace period. Use lockdown during a suspected compromise. It ends grace, pauses enrollment, clears unused join and device enrollment tokens and prints an audit list of clients and hosts registered since the RFC3339 timestamp. Omitting `--since` lists all records. Review and revoke affected identities before rotating again. The first rotation after lockdown resumes enrollment with **no grace for the compromised key**.

### Backup and recovery

New Spaces start at schema version 4. Only the live relay holding the exclusive `instance.meta` lock upgrades a version 1, 2 or 3 database. It first saves a consistent `0600` snapshot as `<sqlite_path>.v<N>.bak`, where `N` is the original version, then applies all pending changes in one transaction. Leave enough free disk space for the snapshot. The CLI, including `backup`, never runs a migration. Unknown versions and migration failures disable v2 while v1 mobile stays available. For rollback stop the relay, preserve the current files, and restore the snapshot into clean storage with its original marker and TLS state before starting the old binary. Account for later writes and revocations.

```sh
./moshi-relay backup --config "$config" --out "/var/backups/moshi-relay/$(date -u +%Y%m%dT%H%M%SZ)"
```

Use a new or empty directory outside the TLS directory. The command runs `VACUUM INTO`, checks the snapshot, and saves `relay.db`, `instance.meta`, `moshi-relay.yaml` and the `tls/` tree if present. Keep successful backups encrypted off-host. Schedule at least hourly for a one-hour recovery point target. Never copy the live SQLite file in WAL mode.

1. Stop the old instance. Restore into a clean state directory with no stale WAL or SHM files. Map the snapshot and marker to the configured paths. Preserve TLS symlinks, private key permissions, certificate fingerprint and public address.
2. Start with external traffic blocked. The relay checks SQLite integrity, foreign keys, schema version and Space ID. Check `GET /healthz` for 200. An unavailable or mismatched store returns 503 with `relay_storage_unavailable` on v2 and health routes. Keep existing bindings intact. The v1 route stays independent.
3. Compare clients and hosts with records of changes since the backup. Replay missing revocations with the DELETE endpoints and repeat any necessary key rotation or lockdown before opening traffic.
4. If no usable backup exists, explicitly provision a fresh state directory and re-enroll clients and hosts. Normal startup never creates a Space.

Run `CGO_ENABLED=0 go build -trimpath .` for the standalone executable. Run `go test -race -v ./...` on a host that permits loopback TCP for the v1 integration tests. The v2 tests use local socket pairs for HTTP upgrades, TLS and simulated same-NAT connections.

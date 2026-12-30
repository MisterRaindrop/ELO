//! RFC 0002 §3.4. Only the token digest is checkpointed. The ticket and
//! attestation secret never become service configuration or command arguments.
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use elo_relay_transport::{ik, valid_identifier};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    env, fs, io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::time::timeout;

use crate::{
    Result, UpArgs,
    relay::{self, Relay, Stop},
    roster::Anchor,
    service::{RemoteServiceManager, query},
    store::{
        HostConfig, Store, atomic, encode, json_file, lock_file, private_dir, random_id, remove,
    },
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ticket {
    v: u8,
    space_id: String,
    relay_url: String,
    join_token: String,
    #[serde(deserialize_with = "attest_secret")]
    attest_secret: [u8; 32],
    initial_client_pub: String,
    initial_ssh_pub: Option<String>,
    owner_pub: Option<String>,
    root_epoch: Option<u64>,
    fingerprint: Option<String>,
    auto_ssh_key: bool,
}

fn attest_secret<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<[u8; 32], D::Error> {
    URL_SAFE_NO_PAD
        .decode(String::deserialize(d)?)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| serde::de::Error::custom("invalid attest_secret"))
}

impl Ticket {
    pub fn parse(raw: &[u8]) -> Result<Self> {
        let raw = raw.trim_ascii();
        let decoded;
        let bytes = if raw.starts_with(b"{") {
            raw
        } else {
            decoded = URL_SAFE_NO_PAD
                .decode(raw)
                .map_err(|_| "expected JSON or base64url up_ticket")?;
            &decoded
        };
        // A serde type error can echo the offending value (possibly a secret).
        let mut ticket: Self = serde_json::from_slice(bytes).map_err(|_| "invalid up_ticket")?;
        let digest = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
        if ticket.v != 1
            || !valid_identifier(&ticket.space_id)
            || !digest(&ticket.join_token)
            || ticket.fingerprint.as_deref().is_some_and(|fp| !digest(fp))
            || ticket.initial_client_pub.len() != 44
            || STANDARD
                .decode(&ticket.initial_client_pub)
                .map_or(true, |bytes| bytes.len() != 32)
        {
            return Err("invalid v1 up_ticket fields".into());
        }
        Anchor::from_parts(
            &ticket.space_id,
            ticket.owner_pub.as_deref(),
            ticket.root_epoch,
        )?;
        let url = relay::endpoint(&ticket.relay_url)?;
        ticket.relay_url = url.as_str().trim_end_matches('/').to_owned();
        if let Some(key) = ticket.ssh_key() {
            normalize_key(key)?;
        }
        Ok(ticket)
    }

    fn ssh_key(&self) -> Option<&str> {
        self.initial_ssh_pub
            .as_deref()
            .filter(|s| self.auto_ssh_key && !s.is_empty())
    }

    fn token_hash(&self) -> String {
        hex::encode(Sha256::digest(self.join_token.as_bytes()))
    }

    fn mac(&self, public: &str, ssh: &Ssh) -> String {
        let mut input = b"elo-uplink-attest/v1\0".to_vec();
        fn lp(input: &mut Vec<u8>, s: &str) {
            input.extend_from_slice(&(s.len() as u32).to_be_bytes());
            input.extend_from_slice(s.as_bytes());
        }
        for s in [
            &self.space_id,
            &self.token_hash(),
            public,
            &self.initial_client_pub,
            self.initial_ssh_pub.as_deref().unwrap_or_default(),
            &ssh.user,
        ] {
            lp(&mut input, s);
        }
        input.extend_from_slice(&ssh.port.to_be_bytes());
        input.extend_from_slice(&(ssh.keys.len() as u32).to_be_bytes());
        for key in &ssh.keys {
            lp(&mut input, key);
        }
        hmac_sha256(&self.attest_secret, &input)
    }

    fn registration(
        &self,
        public: &str,
        secret: &str,
        ssh: &Ssh,
        apply_key: bool,
        core_enabled: bool,
    ) -> Result<Value> {
        // Discovery only. The signed grant and Noise target control access.
        let capabilities = if core_enabled {
            vec!["ssh", "core"]
        } else {
            vec!["ssh"]
        };
        let meta = json!({
            "ssh_user":ssh.user, "ssh_loopback_port":ssh.port, "ssh_host_keys":ssh.keys,
            "auto_ssh_key_applied":apply_key,
            "attest_token_hash":self.token_hash(), "attest_mac":self.mac(public, ssh),
            "arch":env::consts::ARCH, "hostname":ssh.hostname, "capabilities":capabilities,
        });
        if serde_json::to_vec(&meta)?.len() > 4096 {
            return Err("registration metadata exceeds 4 KiB".into());
        }
        Ok(json!({
            "space_id":self.space_id, "join_token":self.join_token,
            "noise_pub_key":public, "secret_hash":hex::encode(Sha256::digest(secret.as_bytes())),
            "meta":meta,
        }))
    }
}

// RFC 2104, specialized to the ticket's fixed 32-byte key (SHA-256 block = 64).
fn hmac_sha256(key: &[u8; 32], bytes: &[u8]) -> String {
    let pad = |byte| {
        let mut block = [byte; 64];
        for (slot, k) in block.iter_mut().zip(key) {
            *slot ^= k;
        }
        Sha256::new().chain_update(block)
    };
    let inner = pad(0x36).chain_update(bytes).finalize();
    hex::encode(pad(0x5c).chain_update(inner).finalize())
}

fn port(
    override_port: Option<u16>,
    connection: Option<&str>,
    sshd: impl FnOnce() -> Option<String>,
) -> u16 {
    fn number(s: &str) -> Option<u16> {
        s.parse().ok().filter(|p| *p != 0)
    }
    override_port
        .or_else(|| number(connection?.split_ascii_whitespace().nth(3)?))
        .or_else(|| {
            sshd()?.lines().find_map(|line| {
                let mut words = line.split_ascii_whitespace();
                if words.next()?.eq_ignore_ascii_case("port") {
                    number(words.next()?)
                } else {
                    None
                }
            })
        })
        .unwrap_or(22)
}

struct Ssh {
    user: String,
    port: u16,
    hostname: String,
    keys: BTreeSet<String>,
}

impl Ssh {
    fn probe(user: &str, ssh_port: Option<u16>, dir: &Path) -> Result<Self> {
        let port = port(ssh_port, env::var("SSH_CONNECTION").ok().as_deref(), || {
            query("sshd", &["-T"]).or_else(|| query("/usr/sbin/sshd", &["-T"]))
        });
        let mut keys = BTreeSet::new();
        for kind in ["ed25519", "ecdsa", "rsa"] {
            let path = dir.join(format!("ssh_host_{kind}_key.pub"));
            if let Ok(text) = fs::read_to_string(path)
                && let Ok(key) = normalize_key(text.trim_end())
            {
                keys.insert(key);
            }
        }
        if keys.is_empty() {
            return Err(
                "no readable SSH host public keys, check /etc/ssh/ssh_host_*_key.pub".into(),
            );
        }
        let hostname = query("hostname", &[])
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "localhost".into());
        Ok(Self {
            user: user.to_owned(),
            port,
            hostname,
            keys,
        })
    }
}

// Parse SSH wire strings as well as the outer type. Options, extra records,
// mismatched types and arbitrary base64 must never become authorized keys.
fn valid_blob(kind: &str, mut blob: &[u8]) -> Option<()> {
    fn field<'a>(input: &mut &'a [u8]) -> Option<&'a [u8]> {
        let (size, rest) = input.split_at_checked(4)?;
        let (value, tail) =
            rest.split_at_checked(u32::from_be_bytes(size.try_into().ok()?) as usize)?;
        *input = tail;
        Some(value)
    }
    if field(&mut blob)? != kind.as_bytes() {
        return None;
    }
    let valid = match kind {
        "ssh-ed25519" => field(&mut blob)?.len() == 32,
        "ssh-rsa" => {
            let e = field(&mut blob)?;
            let n = field(&mut blob)?;
            !e.is_empty() && e.len() <= 8 && e[0] < 128 && n.len() >= 128 && n[0] < 128
        }
        "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" => {
            let curve = field(&mut blob)?;
            let point = field(&mut blob)?;
            let len = match curve {
                b"nistp256" => 65,
                b"nistp384" => 97,
                b"nistp521" => 133,
                _ => return None,
            };
            kind.ends_with(std::str::from_utf8(curve).ok()?) && point.len() == len && point[0] == 4
        }
        _ => false,
    };
    (valid && blob.is_empty()).then_some(())
}

pub(crate) fn normalize_key(line: &str) -> Result<String> {
    const INVALID: &str = "invalid single-line SSH public key";
    if line.chars().any(|c| c.is_control() && c != '\t') {
        return Err(INVALID.into());
    }
    let mut fields = line.split_ascii_whitespace();
    let kind = fields.next().ok_or(INVALID)?;
    let data = fields.next().ok_or(INVALID)?;
    let blob = STANDARD.decode(data).map_err(|_| INVALID)?;
    valid_blob(kind, &blob).ok_or(INVALID)?;
    Ok(format!("{kind} {data}"))
}

fn managed(line: &[u8], prefix: &str) -> bool {
    let Ok(text) = std::str::from_utf8(line) else {
        return false;
    };
    let mut words = text.split_ascii_whitespace();
    let marker = match words.next() {
        Some("#") => words.next(),
        Some(
            "ssh-ed25519"
            | "ssh-rsa"
            | "ecdsa-sha2-nistp256"
            | "ecdsa-sha2-nistp384"
            | "ecdsa-sha2-nistp521",
        ) => {
            words.next();
            match words.next() {
                Some("#") => words.next(),
                word => word,
            }
        }
        _ => None,
    };
    words.next().is_none()
        && marker
            .and_then(|s| s.strip_prefix(prefix))
            .is_some_and(|fp| fp.len() == 12 && fp.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn open_keys(home: &Path, wait: bool) -> Result<(fs::File, PathBuf, Vec<u8>)> {
    let dir = home.join(".ssh");
    private_dir(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    let guard = lock_file(&dir.join(".elo-uplink-ak.lock"))?;
    if wait {
        guard.lock()?;
    } else {
        // The running service must still process revocations under contention.
        guard.try_lock()?;
    }
    guard.set_permissions(fs::Permissions::from_mode(0o600))?;
    let path = dir.join("authorized_keys");
    let old = match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => fs::read(&path)?,
        Ok(_) => return Err("authorized_keys must be a regular file".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.into()),
    };
    Ok((guard, path, old))
}

// Preserve arbitrary bytes, line endings and options on every unrelated entry.
// An incomplete block is ambiguous. Never truncate the rest of the user's file.
fn rewrite_keys(home: &Path, space: &str, replacement: Option<&str>, wait: bool) -> Result<usize> {
    if !valid_identifier(space) {
        return Err("invalid authorized_keys space".into());
    }
    if replacement.is_none() && !home.join(".ssh/authorized_keys").try_exists()? {
        return Ok(0);
    }
    let (_guard, path, old) = open_keys(home, wait)?;
    let prefix = format!("elo-uplink:{space}:");
    let begin = format!("# BEGIN elo-uplink-roster:{space}");
    let end = format!("# END elo-uplink-roster:{space}");
    let mut inside = false;
    let mut next = Vec::new();
    let mut removed = 0;
    for line in old.split_inclusive(|b| *b == b'\n') {
        let text = line.trim_ascii();
        if text == begin.as_bytes() && !inside {
            inside = true;
        } else if text == end.as_bytes() && inside {
            inside = false;
        } else if text == end.as_bytes()
            || (inside && text.starts_with(b"# BEGIN elo-uplink-roster:"))
        {
            return Err("malformed elo-uplink-roster block".into());
        } else if inside {
            removed += usize::from(!text.is_empty() && !text.starts_with(b"#"));
        } else if managed(line, &prefix) {
            removed += 1;
        } else {
            next.extend_from_slice(line);
        }
    }
    if inside {
        return Err("unterminated elo-uplink-roster block".into());
    }
    if let Some(entry) = replacement {
        if !next.is_empty() && !next.ends_with(b"\n") {
            next.push(b'\n');
        }
        next.extend_from_slice(entry.as_bytes());
    }
    if next != old {
        atomic(&path, &next)?;
    } else if replacement.is_some() {
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(removed)
}

fn authorized_keys(home: &Path, space: &str, add: Option<(&str, &str)>) -> Result<usize> {
    let entry = if let Some((key, client)) = add {
        let key = normalize_key(key)?;
        let fp = hex::encode(Sha256::digest(STANDARD.decode(client)?));
        Some(format!("{key} elo-uplink:{space}:{}\n", &fp[..12]))
    } else {
        None
    };
    rewrite_keys(home, space, entry.as_deref(), true)
}

pub(crate) fn clear_roster_keys(home: &Path, space: &str) -> Result<()> {
    rewrite_keys(home, space, None, false)?;
    Ok(())
}

pub(crate) fn roster_keys(home: &Path, space: &str, keys: &BTreeSet<String>) -> Result<()> {
    let mut block = format!("# BEGIN elo-uplink-roster:{space}\n");
    for key in keys {
        block.push_str(key);
        block.push('\n');
    }
    block.push_str(&format!("# END elo-uplink-roster:{space}\n"));
    rewrite_keys(home, space, Some(&block), false)?;
    Ok(())
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Stage {
    Prepared,
    Registered,
    Started,
}

#[derive(Serialize, Deserialize)]
struct Transaction {
    tx_id: String,
    space_id: String,
    relay_url: String,
    token_hash: String,
    stage: Stage,
    started_at: u64,
}

impl Transaction {
    fn new(ticket: &Ticket) -> Self {
        Self {
            tx_id: random_id(),
            space_id: ticket.space_id.clone(),
            relay_url: ticket.relay_url.clone(),
            token_hash: ticket.token_hash(),
            stage: Stage::Prepared,
            started_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
        }
    }

    fn save(&self, store: &Store) -> Result<()> {
        atomic(&store.path("up_tx.json"), &serde_json::to_vec(self)?)
    }
}

// A 401 can also mean an expired ticket. Keep the installed credentials until
// the replacement has been accepted. Persist the candidate across a lost HTTP
// response so a consumed ticket can be retried with the exact same key pair.
#[derive(Serialize, Deserialize)]
struct Replacement {
    space_id: String,
    relay_url: String,
    previous: String,
    private: ik::Key,
    secret: String,
}

impl Replacement {
    fn prepare(store: &Store, ticket: &Ticket, previous: &str) -> Result<Self> {
        let path = store.path("up_replacement.json");
        if path.try_exists()? {
            let candidate: Self = json_file(&path)?;
            if candidate.space_id == ticket.space_id
                && candidate.relay_url == ticket.relay_url
                && (candidate.previous == previous || previous.is_empty())
            {
                return Ok(candidate);
            }
        }
        let candidate = Self {
            space_id: ticket.space_id.clone(),
            relay_url: ticket.relay_url.clone(),
            previous: previous.to_owned(),
            private: ik::generate_keypair()?.0,
            secret: URL_SAFE_NO_PAD.encode(rand::random::<ik::Key>()),
        };
        atomic(&path, &serde_json::to_vec(&candidate)?)?;
        Ok(candidate)
    }
}

fn rejected(err: &crate::Error) -> bool {
    // Phase 1 Relay::register returns a boxed display error for non-2xx HTTP.
    // Only its exact registration errors qualify, never a proxy/TLS failure.
    let message = err.to_string();
    [hyper::StatusCode::UNAUTHORIZED, hyper::StatusCode::CONFLICT]
        .iter()
        .any(|code| message == format!("registration failed: HTTP {code}"))
}

fn previous_revoked(store: &Store, host_id: &str) -> bool {
    if host_id.is_empty() {
        return false;
    }
    json_file::<Value>(&store.path("status.json")).is_ok_and(|status| {
        status["host_id"] == host_id
            && (status["state"] == Stop::Revoked.to_string()
                || status["state"] == Stop::Conflict.to_string())
    })
}

impl UpArgs {
    fn prepare_core(&self, store: &Store, cfg: &mut HostConfig) -> Result<()> {
        // A plain restart or re-attestation keeps the local opt-in and override.
        if self.with_core {
            cfg.core_enabled = true;
            if let Some(path) = &self.core_uds {
                cfg.core_uds_path = Some(absolute_socket(path)?);
            }
        }
        if cfg.core_enabled {
            cfg.core_socket(store)?;
        }
        Ok(())
    }

    fn configure_core(&self, store: &Store, cfg: &mut HostConfig) -> Result<()> {
        // The service may have neither the installer's cwd nor XDG_RUNTIME_DIR.
        if self.with_core && self.core_uds.is_none() && cfg.core_uds_path.is_none() {
            cfg.core_uds_path = Some(absolute_socket(&cfg.core_socket(store)?)?);
        }
        self.prepare_core(store, cfg)
    }
}

fn absolute_socket(path: &Path) -> Result<String> {
    std::path::absolute(path)?
        .into_os_string()
        .into_string()
        .map_err(|_| "core UDS path must be UTF-8".into())
}

impl Ticket {
    async fn register(
        &self,
        store: &Store,
        manager: &RemoteServiceManager,
        probe: impl FnOnce() -> Result<Ssh>,
        ca: Option<PathBuf>,
        options: &UpArgs,
        connect: impl FnOnce(&HostConfig) -> Result<Relay>,
    ) -> Result<HostConfig> {
        let mut tx = Transaction::new(self);
        let config = store.path("config.json");
        let existing = {
            let _lock = store.lock().await?;
            config.try_exists()?.then(|| store.config()).transpose()?
        };
        let switching = existing
            .as_ref()
            .is_some_and(|cfg| cfg.space_id != self.space_id || cfg.relay_url != self.relay_url);
        if switching && !options.force_reset {
            return Err("already initialized for another Space or relay, use up --stdin --force-reset to replace it".into());
        }
        let ssh = probe()?;
        let mut cfg = existing
            .clone()
            .filter(|_| !switching)
            .unwrap_or_else(|| HostConfig {
                space_id: self.space_id.clone(),
                relay_url: self.relay_url.clone(),
                host_id: String::new(),
                ssh_loopback_port: ssh.port,
                core_enabled: false,
                core_uds_path: None,
                ca_cert_path: None,
                fingerprint: None,
                proxy: Default::default(),
                up_client: None,
                owner_pub: None,
                root_epoch: None,
            });
        // Validate the requested target before consuming the ticket.
        options.prepare_core(store, &mut cfg)?;
        if let Some(anchor) =
            Anchor::from_parts(&self.space_id, self.owner_pub.as_deref(), self.root_epoch)?
        {
            if cfg.anchor()?.is_some_and(|old| old != anchor) {
                return Err(
                    "ticket conflicts with pinned owner, use anchor-owner to change it".into(),
                );
            }
            cfg.owner_pub = Some(anchor.owner_pub);
            cfg.root_epoch = Some(anchor.root_epoch);
        }
        // A re-attestation with a legacy ticket must never bypass the roster.
        let managed = cfg.anchor()?.is_some();
        let initial_key = self.ssh_key().filter(|_| !managed);
        cfg.ssh_loopback_port = ssh.port;
        cfg.fingerprint = self.fingerprint.clone().or(cfg.fingerprint);
        cfg.ca_cert_path = ca.or(cfg.ca_cert_path);
        let relay = connect(&cfg)?;
        let lock = store.lock().await?;
        if existing.is_none() {
            // Do not attach orphaned grants or credentials from an interrupted
            // reset to a new Space. A staged replacement is kept separately.
            store.clear_identity()?;
            atomic(&config, &serde_json::to_vec(&cfg)?)?;
        }
        let previous = existing.as_ref().map_or("", |c| c.host_id.as_str());
        let mut replace = switching
            || previous_revoked(store, previous)
            || (previous.is_empty() && store.path("up_replacement.json").try_exists()?);
        if !replace && previous.is_empty() {
            store.ensure_credentials()?;
        }
        tx.save(store)?;
        drop(lock);

        if initial_key.is_some() {
            // Check the target before consuming the ticket, then release the
            // SSH lock. Commit reads it again so concurrent edits are retained.
            drop(open_keys(&manager.home, true)?);
        }
        let replacement = loop {
            let (candidate, body) = {
                let _lock = store.lock().await?;
                let candidate = replace
                    .then(|| Replacement::prepare(store, self, previous))
                    .transpose()?;
                let (private, secret) = match &candidate {
                    Some(c) => (c.private, c.secret.clone()),
                    None => (store.identity()?, store.secret()?),
                };
                let public = encode(&ik::public_key(&private));
                (
                    candidate,
                    self.registration(
                        &public,
                        &secret,
                        &ssh,
                        initial_key.is_some(),
                        cfg.core_enabled,
                    )?,
                )
            };
            match timeout(relay::DIAL, relay.register(body)).await? {
                Ok(id) => {
                    if !replace && !previous.is_empty() && id != previous {
                        return Err("relay changed host_id during re-attestation".into());
                    }
                    cfg.host_id = id;
                    break candidate;
                }
                Err(e) if !replace && !previous.is_empty() && rejected(&e) => replace = true,
                Err(e) => return Err(e),
            }
        };

        // Never grant SSH access on a rejected or expired join token.
        if replacement.is_some() {
            manager.stop_for_down().await?;
            if let Some(old) = &existing
                && (old.space_id != self.space_id || initial_key.is_none())
            {
                authorized_keys(&manager.home, &old.space_id, None)?;
            }
        }
        if let Some(key) = initial_key {
            authorized_keys(
                &manager.home,
                &self.space_id,
                Some((key, &self.initial_client_pub)),
            )?;
        }
        let _lock = store.lock().await?;
        if let Some(candidate) = replacement {
            if switching {
                store.clear_identity()?;
            } else {
                // Rotating host credentials must not reset the roster version.
                store.clear_credentials()?;
            }
            cfg.up_client = None;
            atomic(
                &store.path("identity.key"),
                encode(&candidate.private).as_bytes(),
            )?;
            atomic(&store.path("host_secret"), candidate.secret.as_bytes())?;
        }
        if !managed {
            store.refresh_client(&mut cfg, &self.initial_client_pub)?;
        }
        atomic(&config, &serde_json::to_vec(&cfg)?)?;
        store.notify();
        tx.stage = Stage::Registered;
        tx.save(store)?;
        remove(&store.path("up_replacement.json"))?;
        Ok(cfg)
    }
}

pub async fn run(
    store: Store,
    ticket: Option<Ticket>,
    options: UpArgs,
    ca: Option<PathBuf>,
) -> Result<Value> {
    let _up = store.up_lock().await?;
    let manager = RemoteServiceManager::new(store.clone())?;
    let ca = ca.map(std::path::absolute).transpose()?;
    let cfg = if let Some(ticket) = ticket {
        let probe = || Ssh::probe(&manager.user, options.ssh_port, Path::new("/etc/ssh"));
        let mut cfg = ticket
            .register(&store, &manager, probe, ca, &options, HostConfig::relay)
            .await?;
        if options.with_core && cfg.core_uds_path.is_none() {
            let _lock = store.lock().await?;
            options.configure_core(&store, &mut cfg)?;
            atomic(&store.path("config.json"), &serde_json::to_vec(&cfg)?)?;
        }
        cfg
    } else {
        let _lock = store.lock().await?;
        let path = store.path("config.json");
        let need_ticket = "host not initialized, run up --stdin with a fresh ticket";
        if !path.try_exists()? {
            return Err(need_ticket.into());
        }
        let mut cfg = store.config()?;
        if cfg.host_id.is_empty() {
            return Err(need_ticket.into());
        }
        store.identity()?;
        store.secret()?;
        options.configure_core(&store, &mut cfg)?;
        if options.ssh_port.is_some() || ca.is_some() || options.with_core {
            cfg.ssh_loopback_port = options.ssh_port.unwrap_or(cfg.ssh_loopback_port);
            cfg.ca_cert_path = ca.or(cfg.ca_cert_path);
            atomic(&path, &serde_json::to_vec(&cfg)?)?;
        }
        cfg
    };

    let mut report = manager.start_for_up().await?;
    let _lock = store.lock().await?;
    if let Ok(mut tx) = json_file::<Transaction>(&store.path("up_tx.json"))
        && tx.stage == Stage::Registered
        && tx.space_id == cfg.space_id
        && tx.relay_url == cfg.relay_url
    {
        tx.stage = Stage::Started;
        tx.save(&store)?;
    }
    report["host_id"] = json!(cfg.host_id);
    report["space_id"] = json!(cfg.space_id);
    report["host_pub"] = json!(encode(&ik::public_key(&store.identity()?)));
    report["ssh_loopback_port"] = json!(cfg.ssh_loopback_port);
    Ok(report)
}

pub async fn down(store: Store, remove_keys: bool) -> Result<Value> {
    let _up = store.up_lock().await?;
    let manager = RemoteServiceManager::new(store.clone())?;
    manager.stop_for_down().await?;
    let removed = if remove_keys && store.path("config.json").try_exists()? {
        let space = {
            let _lock = store.lock().await?;
            store.config()?.space_id
        };
        authorized_keys(&manager.home, &space, None)?
    } else {
        0
    };
    Ok(json!({"processState":"stopped","removedSshKeys":removed}))
}

#[cfg(test)]
#[path = "../tests/up/unit.rs"]
mod tests;

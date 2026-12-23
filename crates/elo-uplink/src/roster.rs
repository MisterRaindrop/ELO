//! RFC 0002 §4. Only a locally pinned owner can replace the host's grants.
//! The relay supplies signed bytes and invalidation hints, never the trust root.
use base64::{Engine, engine::general_purpose::STANDARD};
use elo_relay_transport::valid_identifier;
use ring::signature;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
};
use tokio::sync::watch;

use crate::{
    Result,
    store::{HostConfig, Store, atomic, json_file, remove},
    up,
};

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct Anchor {
    space_id: String,
    pub owner_pub: String,
    pub root_epoch: u64,
}

impl Anchor {
    pub fn from_parts(
        space: &str,
        owner: Option<&str>,
        epoch: Option<u64>,
    ) -> Result<Option<Self>> {
        let (owner_pub, root_epoch) = match (owner, epoch) {
            (None, None) => return Ok(None),
            (Some(key), Some(epoch)) => (key.to_owned(), epoch),
            _ => return Err("owner_pub and root_epoch must be supplied together".into()),
        };
        let anchor = Self {
            space_id: space.to_owned(),
            owner_pub,
            root_epoch,
        };
        anchor.key()?;
        Ok(Some(anchor))
    }

    fn key(&self) -> Result<[u8; 32]> {
        if !valid_identifier(&self.space_id) || self.root_epoch == 0 {
            return Err("invalid space_id or root_epoch".into());
        }
        STANDARD
            .decode(&self.owner_pub)
            .ok()
            .and_then(|k| k.try_into().ok())
            .ok_or_else(|| {
                "owner_pub must be a standard base64 Ed25519 public key (32 bytes)".into()
            })
    }

    pub async fn install(&self, store: &Store, force: bool) -> Result<Value> {
        // Serialize with init/up, including their unlocked registration requests.
        let _up = store.up_lock().await?;
        let _lock = store.lock().await?;
        let cfg = store.config()?;
        self.key()?;
        if self.space_id != cfg.space_id {
            return Err("anchor space_id does not match the host".into());
        }
        let old = cfg.anchor()?;
        if old.as_ref() != Some(self) {
            if let Some(old) = old {
                if !force && (old.owner_pub != self.owner_pub || self.root_epoch < old.root_epoch) {
                    return Err("owner change or root_epoch downgrade requires --force".into());
                }
                // A previous root's SSH grants must not survive an offline rotation.
                up::clear_roster_keys(store.home()?, &cfg.space_id)?;
            }
            // Preserve configuration extensions written by newer installers.
            let path = store.path("config.json");
            let mut doc: Value = json_file(&path)?;
            doc["owner_pub"] = json!(self.owner_pub);
            doc["root_epoch"] = json!(self.root_epoch);
            atomic(&path, &serde_json::to_vec(&doc)?)?;
            store.notify();
            remove(&store.path("roster.json"))?;
        }
        Ok(
            json!({"ok":true, "space_id":self.space_id, "owner_pub":self.owner_pub, "root_epoch":self.root_epoch}),
        )
    }

    fn cached(&self, store: &Store) -> Result<Option<Roster>> {
        let path = store.path("roster.json");
        if !path.try_exists()? {
            return Ok(None);
        }
        let signed: SignedRoster = json_file(&path)?;
        Ok(Some(signed.verify(self)?))
    }

    // inspect must be read-only and must never report superseded legacy grants.
    pub fn summary(&self, store: &Store, host: &str) -> Result<(u64, usize)> {
        let Some(roster) = self.cached(store)? else {
            return Ok((0, 0));
        };
        let version = roster.version;
        let (clients, _) = roster.grants(host)?;
        let count = clients
            .values()
            .filter(|grants| {
                grants
                    .values()
                    .any(|a| a.allows(host, "ssh") || a.allows(host, "core"))
            })
            .count();
        Ok((version, count))
    }
}

// Unknown fields at every level are deliberately outside the v1 signing input.
#[derive(Deserialize)]
struct SignedRoster {
    roster: Roster,
    owner_pub: String,
    signature: String,
}

#[derive(Deserialize)]
struct Roster {
    v: u32,
    space_id: String,
    root_epoch: u64,
    version: u64,
    issued_at: String,
    devices: Vec<Device>,
    hosts: Vec<RosterHost>,
}

#[derive(Deserialize)]
struct Device {
    client_id: String,
    grant_id: String,
    name: String,
    device_type: String,
    client_pub: String,
    ssh_pub: Option<String>,
    #[serde(flatten)]
    access: Access,
}

#[derive(Deserialize, PartialEq, Eq)]
struct Access {
    allowed_targets: Vec<String>,
    mobile_scope: String,
    host_scope: Option<Vec<String>>,
}

impl Access {
    fn allows(&self, host: &str, target: &str) -> bool {
        self.allowed_targets.iter().any(|t| t == target)
            && self
                .host_scope
                .as_ref()
                .is_none_or(|scope| scope.is_empty() || scope.iter().any(|h| h == host))
    }
}

#[derive(Deserialize)]
struct RosterHost {
    host_id: String,
    noise_pub_key: String,
    ssh_user: String,
    ssh_loopback_port: u16,
    ssh_host_keys: Vec<String>,
    host_key_revision: u64,
    always_on: Option<bool>,
    hostname: Option<String>,
}

// Match JavaScript string comparison (UTF-16 code units) and String.trim().
// The length prefixes, in contrast, count UTF-8 bytes.
fn compare(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn lp(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_be_bytes());
    out.extend_from_slice(s.as_bytes());
}

fn strings<'a>(out: &mut Vec<u8>, values: impl Iterator<Item = &'a str>) {
    let mut values: Vec<_> = values.collect();
    values.sort_unstable_by(|a, b| compare(a, b));
    values.dedup();
    out.extend_from_slice(&(values.len() as u32).to_be_bytes());
    for value in values {
        lp(out, value);
    }
}

impl Roster {
    // The HTTP body limit bounds every string and collection well below u32::MAX.
    fn signing_input(&self) -> Result<Vec<u8>> {
        fn number(out: &mut Vec<u8>, n: u64) -> Result<()> {
            if n > (1 << 53) - 1 {
                return Err("roster integer exceeds Number.MAX_SAFE_INTEGER".into());
            }
            out.extend_from_slice(&n.to_be_bytes());
            Ok(())
        }
        let mut out = b"elo-uplink-roster/v1\0".to_vec();
        out.extend_from_slice(&self.v.to_be_bytes());
        lp(&mut out, &self.space_id);
        number(&mut out, self.root_epoch)?;
        number(&mut out, self.version)?;
        lp(&mut out, &self.issued_at);
        let mut devices: Vec<_> = self.devices.iter().collect();
        devices.sort_by(|a, b| {
            compare(&a.client_id, &b.client_id).then_with(|| compare(&a.grant_id, &b.grant_id))
        });
        out.extend_from_slice(&(devices.len() as u32).to_be_bytes());
        for d in devices {
            for field in [
                &d.client_id,
                &d.grant_id,
                &d.name,
                &d.device_type,
                &d.client_pub,
            ] {
                lp(&mut out, field);
            }
            lp(&mut out, trim(d.ssh_pub.as_deref().unwrap_or_default()));
            strings(
                &mut out,
                d.access.allowed_targets.iter().map(String::as_str),
            );
            lp(&mut out, &d.access.mobile_scope);
            strings(
                &mut out,
                d.access.host_scope.iter().flatten().map(String::as_str),
            );
        }
        let mut hosts: Vec<_> = self.hosts.iter().collect();
        hosts.sort_by(|a, b| compare(&a.host_id, &b.host_id));
        out.extend_from_slice(&(hosts.len() as u32).to_be_bytes());
        for h in hosts {
            lp(&mut out, &h.host_id);
            lp(&mut out, &h.noise_pub_key);
            lp(&mut out, &h.ssh_user);
            out.extend_from_slice(&h.ssh_loopback_port.to_be_bytes());
            strings(
                &mut out,
                h.ssh_host_keys
                    .iter()
                    .map(|s| trim(s))
                    .filter(|s| !s.is_empty()),
            );
            number(&mut out, h.host_key_revision)?;
            out.push(u8::from(h.always_on.unwrap_or(true)));
            lp(&mut out, trim(h.hostname.as_deref().unwrap_or_default()));
        }
        Ok(out)
    }
}

impl SignedRoster {
    fn verify(self, anchor: &Anchor) -> Result<Roster> {
        let roster = self.roster;
        if self.owner_pub != anchor.owner_pub
            || roster.v != 1
            || roster.version == 0
            || roster.space_id != anchor.space_id
            || roster.root_epoch != anchor.root_epoch
        {
            return Err("invalid roster owner, schema, version, space or root epoch".into());
        }
        let key = anchor.key()?;
        signature::UnparsedPublicKey::new(&signature::ED25519, &key)
            .verify(&roster.signing_input()?, &STANDARD.decode(self.signature)?)
            .map_err(|_| "invalid owner signature on device roster")?;
        Ok(roster)
    }
}

// Full Noise public key -> immutable grant id -> signed permissions. Multiple
// grants for the same key remain independent, never a union of their scopes.
type Clients = BTreeMap<String, BTreeMap<String, Access>>;

impl Roster {
    fn grants(self, host: &str) -> Result<(Clients, BTreeSet<String>)> {
        let mut clients = Clients::new();
        let mut keys = BTreeSet::new();
        for device in self.devices {
            if device.grant_id.is_empty() {
                return Err("empty grant_id".into());
            }
            if device.device_type == "macos"
                && device.access.allows(host, "ssh")
                && let Some(key) = device
                    .ssh_pub
                    .as_deref()
                    .map(trim)
                    .filter(|k| !k.is_empty())
            {
                // Only emit a validated key type and blob. Never copy options,
                // comments or line breaks from the signed string.
                match up::normalize_key(key) {
                    Ok(key) => {
                        keys.insert(key);
                    }
                    Err(e) => eprintln!("roster: skipped invalid SSH key: {e}"),
                }
            }
            if clients
                .entry(device.client_pub)
                .or_default()
                .insert(device.grant_id, device.access)
                .is_some()
            {
                return Err("duplicate client_pub and grant_id".into());
            }
        }
        Ok((clients, keys))
    }
}

pub struct CoreGrant {
    pub grant_id: String,
    pub mobile_scope: String,
}

#[derive(Default)]
pub struct Policy {
    anchor: Option<Anchor>,
    version: Option<u64>,
    clients: Clients,
    // Dropping a sender cancels every handshake and tunnel for this
    // (client public key, grant id, target), including parallel Core pairs.
    active: BTreeMap<(String, String, &'static str), watch::Sender<()>>,
    pending_keys: Option<BTreeSet<String>>,
}

impl Policy {
    pub fn anchored(&self) -> bool {
        self.anchor.is_some()
    }

    pub fn knows_client(&self, client: &str) -> bool {
        self.clients.contains_key(client)
    }

    fn subscribe(
        &mut self,
        client: &str,
        host: &str,
        target: &'static str,
    ) -> Option<(&str, &Access, watch::Receiver<()>)> {
        let (id, access) = self
            .clients
            .get(client)?
            .iter()
            .find(|(_, a)| a.allows(host, target))?;
        let revoked = self
            .active
            .entry((client.to_owned(), id.clone(), target))
            .or_insert_with(|| watch::channel(()).0)
            .subscribe();
        Some((id, access, revoked))
    }

    pub fn subscribe_ssh(&mut self, client: &str, host: &str) -> Option<watch::Receiver<()>> {
        self.subscribe(client, host, "ssh")
            .map(|(_, _, revoked)| revoked)
    }

    pub fn subscribe_core(
        &mut self,
        client: &str,
        host: &str,
    ) -> Option<(CoreGrant, watch::Receiver<()>)> {
        if !self.anchored() {
            return None;
        }
        let (id, access, revoked) = self.subscribe(client, host, "core")?;
        let grant = CoreGrant {
            grant_id: id.to_owned(),
            mobile_scope: access.mobile_scope.clone(),
        };
        Some((grant, revoked))
    }

    fn publish(&mut self, clients: Clients, host: &str) {
        self.active.retain(|(key, id, target), _| {
            let Some(access) = clients.get(key).and_then(|grants| grants.get(id)) else {
                return false;
            };
            // Core consumes the scope once in its preamble. A changed
            // scope requires a new connection even if the id survives.
            access.allows(host, target)
                && (*target != "core"
                    || self
                        .clients
                        .get(key)
                        .and_then(|grants| grants.get(id))
                        .is_some_and(|old| old.mobile_scope == access.mobile_scope))
        });
        self.clients = clients;
    }

    // Caller holds .lock and the service lifetime lock. Reverify the cache
    // before using its permissions or version, including after a restart.
    pub fn reload(&mut self, store: &Store, cfg: &HostConfig) -> Result<bool> {
        let anchor = cfg.anchor()?;
        let changed = self.anchor != anchor;
        if changed {
            if !self.anchored() {
                // anchor-owner can be running over an existing SSH tunnel.
                // Deny new legacy handshakes immediately, then retire existing
                // sessions at the first signed publication. A root rotation
                // instead invalidates all previous grants immediately.
                self.clients.clear();
                self.anchor = anchor;
            } else {
                *self = Self {
                    anchor,
                    ..Self::default()
                };
            }
            if let Some(anchor) = &self.anchor
                && let Some(roster) = anchor.cached(store)?
            {
                self.apply(store, cfg, roster, None)?;
            }
        }
        if !self.anchored() {
            let clients = store
                .grants()?
                .into_iter()
                .map(|(key, id)| {
                    let access = Access {
                        allowed_targets: vec!["ssh".to_owned()],
                        mobile_scope: String::new(),
                        host_scope: None,
                    };
                    (key, BTreeMap::from([(id, access)]))
                })
                .collect();
            self.publish(clients, &cfg.host_id);
        }
        Ok(changed)
    }

    pub fn update(&mut self, store: &Store, cfg: &HostConfig, bytes: &[u8]) -> Result<()> {
        let anchor = self.anchor.as_ref().ok_or("host has no owner anchor")?;
        let signed: SignedRoster = serde_json::from_slice(bytes)?;
        self.apply(store, cfg, signed.verify(anchor)?, Some(bytes))
    }

    fn apply(
        &mut self,
        store: &Store,
        cfg: &HostConfig,
        roster: Roster,
        persist: Option<&[u8]>,
    ) -> Result<()> {
        let version = roster.version;
        if let Some(previous) = self.version {
            match version.cmp(&previous) {
                Ordering::Less => return Err("roster version downgrade".into()),
                Ordering::Equal => return Ok(()),
                Ordering::Greater => {}
            }
        }
        let (clients, keys) = roster.grants(&cfg.host_id)?;
        if let Some(bytes) = persist {
            // Keep the original signed envelope, including optional future fields.
            atomic(&store.path("roster.json"), bytes)?;
        }
        if self.version.is_none() {
            self.active.clear();
        }
        self.version = Some(version);
        self.publish(clients, &cfg.host_id);
        self.pending_keys = Some(keys);
        self.flush_keys(store);
        Ok(())
    }

    // Revocation must not wait on ~/.ssh. Retry a busy lock or failed rename
    // locally, even if the relay never sends another event. Startup also repairs
    // a crash between committing roster.json and replacing authorized_keys.
    pub fn flush_keys(&mut self, store: &Store) {
        if let (Some(keys), Some(anchor)) = (&self.pending_keys, &self.anchor) {
            match store
                .home()
                .and_then(|home| up::roster_keys(home, &anchor.space_id, keys))
            {
                Ok(()) => self.pending_keys = None,
                Err(e) => eprintln!("roster: retrying authorized_keys update: {e}"),
            }
        }
    }
}

#[cfg(test)]
#[path = "../tests/roster/unit.rs"]
mod tests;

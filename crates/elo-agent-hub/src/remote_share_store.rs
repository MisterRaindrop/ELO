//! Persistent grants keyed by both the saved host ID and its SSH identity.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
};

use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    snapshot::{HostKind, HostRecord},
};
use serde::{Deserialize, Serialize};

use crate::files::{self, TEXT_LIMIT};

const MAX_EPOCH: u64 = (1 << 53) - 1;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharePolicy {
    pub allow_write: bool,
    pub allow_cross_host_raw: bool,
}

#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharePolicyPatch {
    pub allow_write: Option<bool>,
    pub allow_cross_host_raw: Option<bool>,
}

impl SharePolicy {
    fn apply(self, patch: SharePolicyPatch) -> Self {
        Self {
            allow_write: patch.allow_write.unwrap_or(self.allow_write),
            allow_cross_host_raw: patch
                .allow_cross_host_raw
                .unwrap_or(self.allow_cross_host_raw),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteShareRecord {
    pub host_id: String,
    pub target_key: String,
    pub enabled: bool,
    pub grant_epoch: u64,
    pub policy: SharePolicy,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_raw_at: Option<u64>,
    pub updated_at: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    grant_epoch: u64,
    records: Vec<RemoteShareRecord>,
}

impl Ledger {
    fn get(&self, host: &str) -> Option<&RemoteShareRecord> {
        self.records.iter().find(|record| record.host_id == host)
    }

    fn issue(&mut self, mut record: RemoteShareRecord) -> CoreResult<RemoteShareRecord> {
        if self.grant_epoch >= MAX_EPOCH {
            return Err(CoreError::internal("Remote share grant epoch exhausted"));
        }
        self.grant_epoch += 1;
        record.grant_epoch = self.grant_epoch;
        record.updated_at = files::timestamp();
        self.records.retain(|old| old.host_id != record.host_id);
        self.records.push(record.clone());
        Ok(record)
    }
}

pub fn host_target_key(host: &HostRecord) -> CoreResult<String> {
    if host.kind != HostKind::Ssh {
        return Err(CoreError::invalid_argument(
            "Agent Hub remote actions require an SSH host",
        ));
    }
    let hostname = host
        .hostname
        .as_deref()
        .or(host.ssh_config_alias.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
        .ok_or_else(|| files::malformed("SSH host address"))?;
    let username = host.username.as_deref().unwrap_or_default().trim();
    if username.contains(':') || username.chars().any(char::is_control) {
        return Err(files::malformed("SSH username"));
    }
    let port = host.port.unwrap_or(22);
    if port == 0 {
        return Err(files::malformed("SSH port"));
    }
    Ok(format!(
        "{}:{port}:{username}",
        hostname.to_ascii_lowercase()
    ))
}

fn now_ms() -> u64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000).max(0) as u64
}

#[derive(Clone)]
pub struct RemoteShareStore {
    data: PathBuf,
    #[cfg(test)]
    pub(crate) reads: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

/// Scoped to one UI projection. Authorization always re-reads the live ledger.
#[derive(Default)]
pub(crate) struct ShareSnapshot(HashMap<String, RemoteShareRecord>);

impl ShareSnapshot {
    pub(crate) fn get(&self, host_id: &str) -> Option<&RemoteShareRecord> {
        self.0.get(host_id)
    }
}

impl RemoteShareStore {
    pub fn new(data_directory: impl Into<PathBuf>) -> Self {
        Self {
            data: data_directory.into(),
            #[cfg(test)]
            reads: Default::default(),
        }
    }

    fn path(&self) -> CoreResult<PathBuf> {
        Ok(files::physical_path(&self.data)?.join("agent-hub-remote-shares.json"))
    }

    pub(crate) fn snapshot(&self) -> CoreResult<ShareSnapshot> {
        Ok(ShareSnapshot(
            self.read()?
                .records
                .into_iter()
                .map(|record| (record.host_id.clone(), record))
                .collect(),
        ))
    }

    fn read(&self) -> CoreResult<Ledger> {
        #[cfg(test)]
        self.reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let file = files::snapshot(&self.path()?, TEXT_LIMIT)?;
        Self::parse(file.as_ref())
    }

    fn parse(file: Option<&files::Snapshot>) -> CoreResult<Ledger> {
        let Some(file) = file else {
            return Ok(Ledger::default());
        };
        let ledger: Ledger = serde_json::from_slice(&file.bytes)
            .map_err(|_| files::malformed("remote share ledger"))?;
        let mut ids = HashSet::new();
        let mut targets = HashSet::new();
        if ledger.grant_epoch > MAX_EPOCH
            || ledger.records.iter().any(|record| {
                record.grant_epoch == 0
                    || record.grant_epoch > ledger.grant_epoch
                    || record.host_id.is_empty()
                    || record.target_key.is_empty()
                    || record.min_raw_at.is_some_and(|at| at > MAX_EPOCH)
                    || !ids.insert(&record.host_id)
                    || (record.enabled && !targets.insert(&record.target_key))
            })
        {
            return Err(files::malformed("remote share grant records"));
        }
        Ok(ledger)
    }

    fn mutate<T>(&self, edit: impl FnOnce(&mut Ledger) -> CoreResult<T>) -> CoreResult<T> {
        let path = self.path()?;
        files::sync_lock(&path, || {
            let before = files::snapshot(&path, TEXT_LIMIT)?;
            let mut ledger = Self::parse(before.as_ref())?;
            let result = edit(&mut ledger)?;
            if before.is_none() && ledger.grant_epoch == 0 && ledger.records.is_empty() {
                return Ok(result);
            }
            let mut contents =
                serde_json::to_vec(&ledger).map_err(|_| files::malformed("remote share ledger"))?;
            contents.push(b'\n');
            if contents.len() > TEXT_LIMIT {
                return Err(files::malformed("remote share ledger size"));
            }
            fs::create_dir_all(&self.data).map_err(files::io_error)?;
            if before.as_ref().is_none_or(|file| file.bytes != contents) {
                files::replace(
                    &path,
                    before.as_ref(),
                    &contents,
                    0o600,
                    false,
                    false,
                    TEXT_LIMIT,
                )?;
            }
            Ok(result)
        })
    }

    pub fn for_host(&self, host: &HostRecord) -> CoreResult<Option<RemoteShareRecord>> {
        let key = host_target_key(host)?;
        Ok(self.read()?.get(&host.id).cloned().map(|mut record| {
            if record.target_key != key {
                record.enabled = false;
                record.policy = SharePolicy::default();
            }
            record
        }))
    }

    pub fn active_grant(&self, host: &HostRecord) -> CoreResult<Option<RemoteShareRecord>> {
        Ok(self.for_host(host)?.filter(|grant| grant.enabled))
    }

    pub fn valid(&self, grant: &RemoteShareRecord) -> CoreResult<bool> {
        Ok(self.read()?.get(&grant.host_id).is_some_and(|stored| {
            stored.enabled
                && stored.target_key == grant.target_key
                && stored.grant_epoch == grant.grant_epoch
        }))
    }

    pub fn enable(
        &self,
        host: &HostRecord,
        patch: SharePolicyPatch,
    ) -> CoreResult<RemoteShareRecord> {
        let target_key = host_target_key(host)?;
        if host.id.is_empty() {
            return Err(files::malformed("SSH host id"));
        }
        self.mutate(|ledger| {
            if let Some(other) = ledger.records.iter().find(|record| {
                record.enabled && record.host_id != host.id && record.target_key == target_key
            }) {
                return Err(CoreError::new(
                    ErrorCode::Conflict,
                    format!("Sharing is already enabled for host {}", other.host_id),
                ));
            }
            let previous = ledger.get(&host.id);
            let same_target = previous.filter(|record| record.target_key == target_key);
            let policy = same_target
                .map_or_else(SharePolicy::default, |record| record.policy)
                .apply(patch);
            let min_raw_at =
                same_target.map_or_else(|| previous.map(|_| now_ms()), |record| record.min_raw_at);
            ledger.issue(RemoteShareRecord {
                host_id: host.id.clone(),
                target_key,
                enabled: true,
                grant_epoch: 0,
                policy,
                min_raw_at,
                updated_at: String::new(),
            })
        })
    }

    pub fn disable(&self, id: &str) -> CoreResult<Option<RemoteShareRecord>> {
        self.mutate(|ledger| {
            ledger
                .get(id)
                .cloned()
                .map(|mut record| {
                    record.enabled = false;
                    ledger.issue(record)
                })
                .transpose()
        })
    }

    pub fn update_policy(
        &self,
        host: &HostRecord,
        patch: SharePolicyPatch,
    ) -> CoreResult<RemoteShareRecord> {
        let target_key = host_target_key(host)?;
        self.mutate(|ledger| {
            let mut record = ledger
                .get(&host.id)
                .filter(|record| record.enabled && record.target_key == target_key)
                .cloned()
                .ok_or_else(|| {
                    CoreError::forbidden("Enable sharing for this SSH identity first")
                })?;
            record.policy = record.policy.apply(patch);
            ledger.issue(record)
        })
    }

    pub fn revoke_if_target_changed(
        &self,
        host: &HostRecord,
    ) -> CoreResult<Option<RemoteShareRecord>> {
        let target_key = host_target_key(host)?;
        self.mutate(|ledger| {
            ledger
                .get(&host.id)
                .filter(|record| record.target_key != target_key)
                .cloned()
                .map(|mut record| {
                    record.target_key = target_key;
                    record.enabled = false;
                    record.policy = SharePolicy::default();
                    record.min_raw_at = Some(now_ms());
                    ledger.issue(record)
                })
                .transpose()
        })
    }

    pub fn remove(&self, host: &str) -> CoreResult<()> {
        self.mutate(|ledger| {
            ledger.records.retain(|record| record.host_id != host);
            Ok(())
        })
    }
}

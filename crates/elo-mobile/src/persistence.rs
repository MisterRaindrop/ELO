use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rusqlite::{Connection, params};
use serde::Deserialize;

use crate::auth::{Device, PermissionScope};

pub struct DeviceStore {
    connection: Mutex<Connection>,
    active: Mutex<Option<ActiveDevices>>,
}

struct ActiveDevices {
    version: (u64, i64),
    loaded: Instant,
    since_ms: i64,
    until_ms: i64,
    devices: Arc<[Device]>,
}

impl DeviceStore {
    pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Self> {
        Self::initialize(Connection::open(path)?)
    }

    pub fn in_memory() -> rusqlite::Result<Self> {
        Self::initialize(Connection::open_in_memory()?)
    }

    fn initialize(connection: Connection) -> rusqlite::Result<Self> {
        connection.busy_timeout(std::time::Duration::from_secs(3))?;
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS mobile_devices (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                digest BLOB NOT NULL UNIQUE CHECK(length(digest) = 32),
                expires_at INTEGER NOT NULL,
                scope TEXT NOT NULL,
                relay_digest BLOB CHECK(relay_digest IS NULL OR length(relay_digest) = 32),
                identity_scope TEXT,
                revoked INTEGER NOT NULL DEFAULT 0,
                CHECK ((relay_digest IS NULL) = (identity_scope IS NULL))
            );
            CREATE INDEX IF NOT EXISTS mobile_active_devices
                ON mobile_devices(revoked, expires_at);",
        )?;
        Ok(Self {
            connection: Mutex::new(connection),
            active: Mutex::default(),
        })
    }

    fn connection(&self) -> rusqlite::Result<MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| rusqlite::Error::InvalidQuery)
    }

    pub(crate) fn insert(&self, device: &Device) -> rusqlite::Result<()> {
        let connection = self.connection()?;
        insert(&connection, device, false).map(|_| ())
    }

    pub(crate) fn active(&self, now_ms: i64) -> rusqlite::Result<Arc<[Device]>> {
        // Keep checking for revocation on every use. The counter pair covers
        // both this connection and external commits, even inside the TTL.
        let connection = self.connection()?;
        let version = (
            connection.total_changes(),
            connection.query_row("PRAGMA data_version", [], |row| row.get(0))?,
        );
        let mut cache = self
            .active
            .lock()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        if let Some(current) = cache.as_ref()
            && current.version == version
            && (current.since_ms..current.until_ms).contains(&now_ms)
            && current.loaded.elapsed() < Duration::from_secs(1)
        {
            return Ok(current.devices.clone());
        }
        let mut statement = connection.prepare_cached(
            "SELECT id,name,digest,expires_at,scope,relay_digest,identity_scope
             FROM mobile_devices WHERE revoked=0 AND expires_at>?1",
        )?;
        let devices: Arc<[Device]> = statement
            .query_map([now_ms], |row| {
                let serialized: String = row.get(4)?;
                let scope = serde_json::from_str(&serialized).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        4,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?;
                Ok(Device {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    digest: row.get(2)?,
                    expires_at_ms: row.get(3)?,
                    scope,
                    relay_digest: row.get(5)?,
                    identity_scope: row.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into();
        *cache = Some(ActiveDevices {
            version,
            since_ms: now_ms,
            until_ms: devices
                .iter()
                .map(|device| device.expires_at_ms)
                .min()
                .unwrap_or(i64::MAX),
            loaded: Instant::now(),
            devices: devices.clone(),
        });
        Ok(devices)
    }

    pub(crate) fn revoke(&self, all: bool, ids: &BTreeSet<String>) -> rusqlite::Result<usize> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let count = if all {
            transaction.execute("UPDATE mobile_devices SET revoked=1 WHERE revoked=0", [])?
        } else {
            let mut statement = transaction
                .prepare("UPDATE mobile_devices SET revoked=1 WHERE revoked=0 AND id=?1")?;
            let mut changed = 0;
            for id in ids {
                changed += statement.execute([id])?;
            }
            changed
        };
        transaction.commit()?;
        Ok(count)
    }

    /// Imports existing desktop device records without rotating their bearer
    /// tokens. The primary key and revocation tombstones make reimport idempotent.
    pub fn import_legacy(&self, directory: &Path) -> Result<usize, ImportError> {
        let read = |path: PathBuf| -> Result<Vec<LegacyDevice>, ImportError> {
            match std::fs::read(path) {
                Ok(data) => Ok(serde_json::from_slice(&data)?),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
                Err(error) => Err(error.into()),
            }
        };
        let direct = read(directory.join("devices.json"))?;
        let relay = read(directory.join("relay-devices.json"))?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let mut count = 0;
        for (records, is_relay) in [(direct, false), (relay, true)] {
            for record in records {
                let device = record.into_device(is_relay)?;
                count += insert(&transaction, &device, true)?;
            }
        }
        transaction.commit()?;
        Ok(count)
    }
}

fn insert(connection: &Connection, device: &Device, import: bool) -> rusqlite::Result<usize> {
    let scope = serde_json::to_string(&device.scope)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let statement = if import {
        "INSERT INTO mobile_devices (id,name,digest,expires_at,scope,relay_digest,identity_scope)
         VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(id) DO NOTHING"
    } else {
        "INSERT INTO mobile_devices (id,name,digest,expires_at,scope,relay_digest,identity_scope)
         VALUES (?1,?2,?3,?4,?5,?6,?7)"
    };
    connection.execute(
        statement,
        params![
            device.id,
            device.name,
            device.digest,
            device.expires_at_ms,
            scope,
            device.relay_digest,
            device.identity_scope
        ],
    )
}

#[derive(Debug, thiserror::Error)]
pub enum ImportError {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error("invalid legacy mobile device")]
    InvalidRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyDevice {
    id: String,
    name: String,
    hash: String,
    expires_at: i64,
    access_mode: Option<String>,
    restrict_projects: Option<bool>,
    allowed_project_ids: Option<Vec<String>>,
    relay_access_hash: Option<String>,
    identity_scope: Option<String>,
}

impl LegacyDevice {
    fn into_device(self, relay: bool) -> Result<Device, ImportError> {
        let access = match self.access_mode.as_deref() {
            None | Some("full") => false,
            Some("read-only") => true,
            _ => return Err(ImportError::InvalidRecord),
        };
        let projects = self.allowed_project_ids.unwrap_or_default();
        let scope = match (access, self.restrict_projects.unwrap_or(false)) {
            (false, false) => PermissionScope::FullControl,
            (true, false) => PermissionScope::ReadOnly,
            (false, true) => PermissionScope::ProjectScoped(projects),
            (true, true) => PermissionScope::ProjectReadOnly(projects),
        };
        let decode = |digest: &str| -> Result<[u8; 32], ImportError> {
            let mut result = [0; 32];
            hex::decode_to_slice(digest, &mut result).map_err(|_| ImportError::InvalidRecord)?;
            Ok(result)
        };
        if !scope.valid() || self.id.is_empty() {
            return Err(ImportError::InvalidRecord);
        }
        let (relay_digest, identity_scope) = if relay {
            let identity = self.identity_scope.ok_or(ImportError::InvalidRecord)?;
            decode(&identity)?;
            if self.id == "pairing" || !crate::relay::valid_identifier(&self.id) {
                return Err(ImportError::InvalidRecord);
            }
            (
                Some(decode(
                    self.relay_access_hash
                        .as_deref()
                        .ok_or(ImportError::InvalidRecord)?,
                )?),
                Some(identity),
            )
        } else {
            (None, None)
        };
        Ok(Device {
            id: self.id,
            name: self.name,
            digest: decode(&self.hash)?,
            expires_at_ms: self.expires_at,
            scope,
            relay_digest,
            identity_scope,
        })
    }
}

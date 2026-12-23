use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::snapshot::{HostKind, HostRecord};
use elo_protocol::traits::HostStoreApi;
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::io_error;

pub const LOCAL_HOST_ID: &str = "local";

pub fn local_host() -> HostRecord {
    HostRecord {
        id: LOCAL_HOST_ID.into(),
        name: "Local".into(),
        kind: HostKind::Local,
        hostname: None,
        port: None,
        username: None,
        identity_file: None,
        ssh_config_alias: None,
    }
}

/// A version 1 ELO host store. The local sentinel is always available without a file.
/// A sidecar lock serializes Rust writers, including separate instances of this store.
#[derive(Debug, Clone)]
pub struct HostStore {
    path: PathBuf,
}

impl HostStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// Retrieve the host and its non-secret credential reference from the same disk snapshot.
    pub(crate) async fn connection(
        &self,
        id: &str,
    ) -> CoreResult<Option<(HostRecord, Option<String>)>> {
        if id == LOCAL_HOST_ID {
            return Ok(Some((local_host(), None)));
        }
        let id = id.to_owned();
        self.blocking(move |path| {
            Ok(read_hosts(path)?
                .into_iter()
                .find(|entry| entry.host.id == id)
                .map(|entry| {
                    let reference = match entry.metadata.auth_kind {
                        AuthKind::Password | AuthKind::PrivateKey => entry.metadata.auth_ref,
                        AuthKind::SshAgent => None,
                    };
                    (entry.host, reference)
                }))
        })
        .await
    }

    async fn blocking<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Path) -> CoreResult<T> + Send + 'static,
    ) -> CoreResult<T> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || operation(&path))
            .await
            .map_err(|error| CoreError::internal(format!("Host store worker failed: {error}")))?
    }
}

#[async_trait]
impl HostStoreApi for HostStore {
    async fn list_hosts(&self) -> CoreResult<Vec<HostRecord>> {
        self.blocking(|path| {
            Ok(std::iter::once(local_host())
                .chain(
                    read_hosts(path)?
                        .into_iter()
                        .map(|entry| entry.host)
                        .filter(|host| host.id != LOCAL_HOST_ID),
                )
                .collect())
        })
        .await
    }

    async fn get_host(&self, host_id: &str) -> CoreResult<Option<HostRecord>> {
        Ok(self.connection(host_id).await?.map(|(host, _)| host))
    }

    async fn save_host(&self, mut host: HostRecord) -> CoreResult<HostRecord> {
        validate_host(&host)?;
        if host.id == LOCAL_HOST_ID {
            return Ok(local_host());
        }
        self.blocking(move |path| {
            let _lock = lock_store(path)?;
            let mut hosts = read_hosts(path)?;
            let id = hosts.iter().position(|entry| entry.host.id == host.id);
            let target = hosts
                .iter()
                .position(|entry| same_target(&entry.host, &host));
            if let (Some(id), Some(target)) = (id, target) {
                if id != target {
                    return Err(CoreError::new(
                        ErrorCode::Conflict,
                        "Another host already uses this SSH target",
                    ));
                }
            }
            let now = OffsetDateTime::now_utc()
                .format(&Rfc3339)
                .map_err(|error| {
                    CoreError::internal(format!("Unable to format host timestamp: {error}"))
                })?;
            let index = id.or(target).unwrap_or(hosts.len());
            let mut metadata = Metadata::new(now.clone());
            if let Some(existing) = hosts.get(index) {
                host.id.clone_from(&existing.host.id);
                metadata = existing.metadata.clone();
                metadata.updated_at = now;
                if !same_target(&existing.host, &host)
                    || existing.host.identity_file != host.identity_file
                {
                    metadata.auth_ref = None;
                    metadata.auth_kind = AuthKind::SshAgent;
                }
            }
            let entry = StoredHost {
                host: host.clone(),
                metadata,
            };
            if index == hosts.len() {
                hosts.push(entry);
            } else {
                hosts[index] = entry;
            }
            write_hosts(path, hosts)?;
            Ok(host)
        })
        .await
    }

    async fn remove_host(&self, host_id: &str) -> CoreResult<bool> {
        validate_text(host_id, "id")?;
        if host_id == LOCAL_HOST_ID {
            return Ok(false);
        }
        let id = host_id.to_owned();
        self.blocking(move |path| {
            let _lock = lock_store(path)?;
            let mut hosts = read_hosts(path)?;
            let Some(index) = hosts.iter().position(|entry| entry.host.id == id) else {
                return Ok(false);
            };
            hosts.remove(index);
            write_hosts(path, hosts)?;
            Ok(true)
        })
        .await
    }
}

fn validate_text(value: &str, field: &str) -> CoreResult<()> {
    if value.trim().is_empty() || value.contains('\0') {
        return Err(CoreError::invalid_argument(format!(
            "Host {field} must be a non-empty string without NUL"
        )));
    }
    Ok(())
}

pub(crate) fn validate_host(host: &HostRecord) -> CoreResult<()> {
    validate_text(&host.id, "id")?;
    validate_text(&host.name, "name")?;
    if host.kind == HostKind::Local {
        if host.id == LOCAL_HOST_ID
            && host.hostname.is_none()
            && host.port.is_none()
            && host.username.is_none()
            && host.identity_file.is_none()
            && host.ssh_config_alias.is_none()
        {
            return Ok(());
        }
        return Err(CoreError::invalid_argument("Invalid local host sentinel"));
    }
    if host.id == LOCAL_HOST_ID {
        return Err(CoreError::invalid_argument("The local host ID is reserved"));
    }
    if host.hostname.is_none() && host.ssh_config_alias.is_none() {
        return Err(CoreError::invalid_argument(
            "SSH host requires a hostname or config alias",
        ));
    }

    for (value, field, extra) in [
        (host.hostname.as_deref(), "hostname", b"._:%[]-".as_slice()),
        (
            host.ssh_config_alias.as_deref(),
            "SSH config alias",
            b"._-".as_slice(),
        ),
        (host.username.as_deref(), "username", b"._-".as_slice()),
    ] {
        if let Some(value) = value {
            if value.is_empty()
                || value.starts_with('-')
                || !value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || extra.contains(&byte))
            {
                return Err(CoreError::invalid_argument(format!("Invalid host {field}")));
            }
        }
    }
    if host.port == Some(0) {
        return Err(CoreError::invalid_argument(
            "SSH port must be between 1 and 65535",
        ));
    }
    if let Some(path) = &host.identity_file {
        validate_text(path, "identity file")?;
    }
    Ok(())
}

fn same_target(left: &HostRecord, right: &HostRecord) -> bool {
    if left.id == LOCAL_HOST_ID
        || right.id == LOCAL_HOST_ID
        || left.kind != HostKind::Ssh
        || right.kind != HostKind::Ssh
    {
        return false;
    }
    fn same_name(left: &Option<String>, right: &Option<String>) -> bool {
        match (left, right) {
            (Some(left), Some(right)) => left.eq_ignore_ascii_case(right),
            (None, None) => true,
            _ => false,
        }
    }
    let ports_match = if left.ssh_config_alias.is_none() && right.ssh_config_alias.is_none() {
        left.port.unwrap_or(22) == right.port.unwrap_or(22)
    } else {
        left.port == right.port
    };
    same_name(&left.hostname, &right.hostname)
        && same_name(&left.ssh_config_alias, &right.ssh_config_alias)
        && left.username == right.username
        && ports_match
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum AuthKind {
    SshAgent,
    PrivateKey,
    Password,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Transport {
    Ssh,
    Mosh,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum SessionKeeper {
    Tmux,
    Daemon,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    auth_kind: AuthKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    auth_ref: Option<String>,
    preferred_transport: Transport,
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_connect: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_keeper: Option<SessionKeeper>,
    created_at: String,
    updated_at: String,
}

impl Metadata {
    fn new(now: String) -> Self {
        Self {
            auth_kind: AuthKind::SshAgent,
            auth_ref: None,
            preferred_transport: Transport::Ssh,
            auto_connect: None,
            session_keeper: None,
            created_at: now.clone(),
            updated_at: now,
        }
    }
}

struct StoredHost {
    host: HostRecord,
    metadata: Metadata,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyHost {
    id: String,
    display_name: String,
    address: String,
    ssh_port: u16,
    username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    private_key_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ssh_config_alias: Option<String>,
    #[serde(flatten)]
    metadata: Metadata,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum DiskHost {
    Legacy(LegacyHost),
    Protocol {
        #[serde(flatten)]
        host: HostRecord,
        #[serde(flatten, default)]
        metadata: Option<Metadata>,
    },
}

#[derive(Deserialize, Serialize)]
struct HostFile {
    version: u32,
    hosts: Vec<DiskHost>,
}

impl From<DiskHost> for StoredHost {
    fn from(entry: DiskHost) -> Self {
        match entry {
            DiskHost::Legacy(legacy) => Self {
                host: HostRecord {
                    id: legacy.id,
                    name: legacy.display_name,
                    kind: HostKind::Ssh,
                    hostname: Some(legacy.address),
                    port: Some(legacy.ssh_port),
                    username: Some(legacy.username),
                    identity_file: legacy.private_key_path,
                    ssh_config_alias: legacy.ssh_config_alias,
                },
                metadata: legacy.metadata,
            },
            DiskHost::Protocol { host, metadata } => Self {
                host,
                metadata: metadata.unwrap_or_else(|| Metadata::new("1970-01-01T00:00:00Z".into())),
            },
        }
    }
}

impl From<StoredHost> for DiskHost {
    fn from(StoredHost { host, metadata }: StoredHost) -> Self {
        if let (Some(address), Some(ssh_port), Some(username)) =
            (&host.hostname, host.port, &host.username)
        {
            Self::Legacy(LegacyHost {
                id: host.id,
                display_name: host.name,
                address: address.clone(),
                ssh_port,
                username: username.clone(),
                private_key_path: host.identity_file,
                ssh_config_alias: host.ssh_config_alias,
                metadata,
            })
        } else {
            Self::Protocol {
                host,
                metadata: Some(metadata),
            }
        }
    }
}

fn read_hosts(path: &Path) -> CoreResult<Vec<StoredHost>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(io_error("Unable to read the host configuration", error)),
    };
    let malformed = || {
        CoreError::new(
            ErrorCode::ProtocolError,
            "The host configuration is invalid or corrupted",
        )
    };
    let file: HostFile = serde_json::from_slice(&bytes).map_err(|_| malformed())?;
    if file.version != 1 {
        return Err(malformed());
    }
    let mut hosts: Vec<StoredHost> = Vec::new();
    for entry in file.hosts.into_iter().map(StoredHost::from) {
        // A legacy configured loopback host can already use the reserved ID. Keep it on disk
        // for Electron, but expose only the local sentinel in Rust.
        if entry.host.id != LOCAL_HOST_ID || entry.host.kind == HostKind::Local {
            validate_host(&entry.host).map_err(|_| malformed())?;
        } else {
            let mut legacy = entry.host.clone();
            legacy.id = "legacy-local".into();
            validate_host(&legacy).map_err(|_| malformed())?;
        }
        for (value, field) in [
            (Some(entry.metadata.created_at.as_str()), "createdAt"),
            (Some(entry.metadata.updated_at.as_str()), "updatedAt"),
            (entry.metadata.auth_ref.as_deref(), "authRef"),
        ] {
            if let Some(value) = value {
                validate_text(value, field).map_err(|_| malformed())?;
            }
        }
        if !hosts.iter().any(|existing| {
            existing.host.id == entry.host.id || same_target(&existing.host, &entry.host)
        }) {
            hosts.push(entry);
        }
    }
    Ok(hosts)
}

fn parent_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn lock_store(path: &Path) -> CoreResult<File> {
    let mut directories = fs::DirBuilder::new();
    directories.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directories.mode(0o700);
    }
    directories
        .create(parent_dir(path))
        .map_err(|error| io_error("Unable to create host store directory", error))?;
    let mut lock_path = path.as_os_str().to_os_string();
    lock_path.push(".lock");
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let lock = options
        .open(lock_path)
        .map_err(|error| io_error("Unable to open host store lock", error))?;
    lock.lock()
        .map_err(|error| io_error("Unable to lock the host configuration", error))?;
    Ok(lock)
}

fn write_hosts(path: &Path, hosts: Vec<StoredHost>) -> CoreResult<()> {
    let parent = parent_dir(path);
    let mut temp = NamedTempFile::new_in(parent)
        .map_err(|error| io_error("Unable to create temporary host configuration", error))?;
    let file = HostFile {
        version: 1,
        hosts: hosts.into_iter().map(DiskHost::from).collect(),
    };
    serde_json::to_writer_pretty(&mut temp, &file).map_err(|error| {
        CoreError::new(
            ErrorCode::IoError,
            format!("Unable to write host configuration: {error}"),
        )
    })?;
    temp.write_all(b"\n")
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|error| io_error("Unable to sync host configuration", error))?;
    temp.persist(path)
        .map_err(|error| io_error("Unable to replace host configuration", error.error))?;
    #[cfg(unix)]
    File::open(parent)
        .and_then(|file| file.sync_all())
        .map_err(|error| io_error("Unable to sync host store directory", error))?;
    Ok(())
}

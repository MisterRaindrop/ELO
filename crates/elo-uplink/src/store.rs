//! One remote instance per UNIX account. Take .up.lock for lifecycle operations,
//! then .lock for identity/config/grants, then .service.lock for service changes.
//! .serve.lock independently guards the lifetime of the running host.
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use elo_relay_transport::{
    ik::{self, Key},
    valid_identifier,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time::{sleep, timeout};

use crate::{
    Result,
    outbound::ProxyConfig,
    relay::{self, Relay},
};

pub fn encode(key: &Key) -> String {
    STANDARD.encode(key)
}

pub fn decode(raw: &str) -> Result<Key> {
    if raw.len() == 64 {
        return Ok(hex::decode(raw)?
            .try_into()
            .map_err(|_| "invalid X25519 key")?);
    }
    STANDARD
        .decode(raw)
        .or_else(|_| STANDARD_NO_PAD.decode(raw))
        .or_else(|_| URL_SAFE_NO_PAD.decode(raw))?
        .try_into()
        .map_err(|_| "invalid X25519 key".into())
}

pub fn random_id() -> String {
    hex::encode(rand::random::<[u8; 16]>())
}

pub fn private_dir(path: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(path)?;
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() {
        return Err("configuration path must be a directory".into());
    }
    if meta.permissions().mode() & 0o077 != 0 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    atomic_mode(path, data, 0o600)
}

pub fn atomic_mode(path: &Path, data: &[u8], mode: u32) -> Result<()> {
    let parent = path.parent().ok_or("invalid file path")?;
    let tmp = parent.join(format!(".tmp-{}", random_id()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = (|| {
        file.write_all(data)?;
        file.set_permissions(fs::Permissions::from_mode(mode))?;
        file.sync_all()?;
        fs::rename(&tmp, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub fn json_file<T: DeserializeOwned>(path: &Path) -> Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

pub fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        r => Ok(r?),
    }
}

pub fn lock_file(path: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?)
}

pub fn exclusive(path: &Path) -> Result<File> {
    let file = lock_file(path)?;
    file.try_lock()?;
    Ok(file)
}

#[derive(Clone)]
pub struct Store(pub PathBuf);

#[derive(Clone, Serialize, Deserialize)]
pub struct HostConfig {
    pub relay_url: String,
    pub space_id: String,
    pub ssh_loopback_port: u16,
    #[serde(default)]
    pub core_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core_uds_path: Option<String>,
    pub fingerprint: Option<String>,
    pub ca_cert_path: Option<PathBuf>,
    #[serde(flatten)]
    pub proxy: ProxyConfig,
    #[serde(default)]
    pub host_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_pub: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_epoch: Option<u64>,
    // Only replace a grant we created. A manual revoke + authorize changes its id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub up_client: Option<(String, String)>,
}

impl HostConfig {
    pub fn core_socket(&self, store: &Store) -> Result<PathBuf> {
        let runtime = env::var_os("XDG_RUNTIME_DIR");
        self.resolve_core_socket(store.home()?, runtime.as_deref().map(Path::new))
    }

    fn resolve_core_socket(&self, home: &Path, runtime: Option<&Path>) -> Result<PathBuf> {
        let path = match &self.core_uds_path {
            Some(path) => PathBuf::from(path),
            None => match runtime.filter(|dir| !dir.as_os_str().is_empty()) {
                Some(dir) => dir.join("elo-core/mobile.sock"),
                None => home.join(".moshi/run/mobile.sock"),
            },
        };
        let bytes = path.as_os_str().as_encoded_bytes();
        if bytes.is_empty() || bytes.contains(&0) {
            return Err("core UDS path must be non-empty and contain no NUL bytes".into());
        }
        std::os::unix::net::SocketAddr::from_pathname(&path)
            .map_err(|err| format!("invalid core UDS path: {err}"))?;
        Ok(path)
    }

    pub fn anchor(&self) -> Result<Option<crate::roster::Anchor>> {
        crate::roster::Anchor::from_parts(
            &self.space_id,
            self.owner_pub.as_deref(),
            self.root_epoch,
        )
    }

    pub fn relay(&self) -> Result<Relay> {
        Relay::new(
            &self.relay_url,
            &self.proxy,
            self.ca_cert_path.as_deref(),
            self.fingerprint.as_deref(),
        )
    }
}

#[derive(Deserialize)]
pub struct Init {
    #[serde(flatten)]
    pub config: HostConfig,
    #[serde(default)]
    pub join_token: String,
    pub initial_client_pub: String,
}

// An immutable grant id makes revoke + immediate reauthorize invalidate old
// sessions even when both file changes coalesce into one notification.
pub type Grants = BTreeMap<String, String>;

impl Store {
    pub fn remote() -> Result<Self> {
        let home = std::path::absolute(env::var_os("HOME").ok_or("missing HOME")?)?;
        Ok(Self(home.join(".config/elo-uplink")))
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    pub fn home(&self) -> Result<&Path> {
        self.0
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| "missing home".into())
    }

    async fn acquire(&self, name: &str) -> Result<File> {
        private_dir(&self.0)?;
        let file = lock_file(&self.path(name))?;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(fs::TryLockError::WouldBlock) => sleep(Duration::from_millis(10)).await,
                Err(e) => return Err(e.into()),
            }
        }
    }

    pub async fn up_lock(&self) -> Result<File> {
        self.acquire(".up.lock").await
    }

    pub async fn lock(&self) -> Result<File> {
        self.acquire(".lock").await
    }

    pub fn config(&self) -> Result<HostConfig> {
        json_file(&self.path("config.json"))
    }

    pub fn identity(&self) -> Result<Key> {
        decode(fs::read_to_string(self.path("identity.key"))?.trim())
    }

    pub fn secret(&self) -> Result<String> {
        let raw = fs::read_to_string(self.path("host_secret"))?;
        if raw.is_empty() {
            return Err("empty host_secret".into());
        }
        Ok(raw)
    }

    pub fn ensure_credentials(&self) -> Result<()> {
        if !self.path("identity.key").try_exists()? {
            atomic(
                &self.path("identity.key"),
                encode(&ik::generate_keypair()?.0).as_bytes(),
            )?;
        }
        if !self.path("host_secret").try_exists()? {
            atomic(
                &self.path("host_secret"),
                URL_SAFE_NO_PAD.encode(rand::random::<Key>()).as_bytes(),
            )?;
        }
        Ok(())
    }

    pub fn grants(&self) -> Result<Grants> {
        let path = self.path("authorized_clients.json");
        if !path.try_exists()? {
            return Ok(Grants::new());
        }
        json_file(&path)
    }

    fn update(&self, public: &str, grant: bool) -> Result<()> {
        let mut clients = self.grants()?;
        let key = encode(&decode(public)?);
        if grant {
            clients.entry(key).or_insert_with(random_id);
        } else {
            clients.remove(&key);
        }
        self.write_grants(&clients)
    }

    pub fn refresh_client(&self, cfg: &mut HostConfig, public: &str) -> Result<()> {
        let mut clients = self.grants()?;
        if let Some((key, id)) = &cfg.up_client
            && key != public
        {
            if clients.get(key) == Some(id) {
                clients.remove(key);
            }
            cfg.up_client = None;
        }
        if !clients.contains_key(public) {
            let id = random_id();
            clients.insert(public.to_owned(), id.clone());
            cfg.up_client = Some((public.to_owned(), id));
        }
        self.write_grants(&clients)
    }

    fn write_grants(&self, clients: &Grants) -> Result<()> {
        atomic(
            &self.path("authorized_clients.json"),
            &serde_json::to_vec(clients)?,
        )?;
        self.notify();
        Ok(())
    }

    pub fn notify(&self) {
        // If the service is stopped or the path is too long, the next
        // startup / file watcher still observes the committed change.
        if let Ok(socket) = std::os::unix::net::UnixDatagram::unbound() {
            let _ = socket.set_nonblocking(true);
            let _ = socket.send_to(b"reload", self.path("reload.sock"));
        }
    }

    pub async fn authorize(&self, key: &str, grant: bool) -> Result<()> {
        let _lock = self.lock().await?;
        let cfg = self.config()?;
        if cfg.host_id.is_empty() {
            return Err("host not registered".into());
        }
        if cfg.owner_pub.is_some() {
            return Err("owner-managed host: update the signed device roster".into());
        }
        self.update(key, grant)
    }

    pub async fn reset(&self) -> Result<()> {
        let _up = self.up_lock().await?;
        let _lock = self.lock().await?;
        remove(&self.path("up_tx.json"))?;
        remove(&self.path("up_replacement.json"))?;
        self.clear_identity()
    }

    pub fn clear_identity(&self) -> Result<()> {
        self.clear_credentials()?;
        remove(&self.path("roster.json"))
    }

    pub fn clear_credentials(&self) -> Result<()> {
        // Clear grants first, so an interrupted reset cannot attach them
        // to a future identity. Never delete another machine's relay record.
        for name in [
            "authorized_clients.json",
            "config.json",
            "identity.key",
            "host_secret",
            "service.env",
        ] {
            remove(&self.path(name))?;
        }
        self.notify();
        Ok(())
    }

    pub async fn init(&self, input: Init, ca: Option<PathBuf>) -> Result<Value> {
        self.init_with(input, ca, HostConfig::relay).await
    }

    pub(crate) async fn init_with(
        &self,
        input: Init,
        ca: Option<PathBuf>,
        connect: impl FnOnce(&HostConfig) -> Result<Relay>,
    ) -> Result<Value> {
        let mut cfg = input.config;
        cfg.anchor()?;
        if !valid_identifier(&cfg.space_id) || cfg.ssh_loopback_port == 0 {
            return Err("invalid space or SSH port".into());
        }
        decode(&input.initial_client_pub)?;
        let origin = relay::endpoint(&cfg.relay_url)?;
        cfg.relay_url = origin.as_str().trim_end_matches('/').to_owned();
        cfg.host_id.clear();
        cfg.up_client = None;
        cfg.ca_cert_path = ca
            .or(cfg.ca_cert_path)
            .map(|p| std::path::absolute(&p))
            .transpose()?;
        let _up = self.up_lock().await?;
        let lock = self.lock().await?;
        let config_path = self.path("config.json");
        if config_path.try_exists()? {
            let existing = self.config()?;
            if existing.space_id != cfg.space_id || relay::endpoint(&existing.relay_url)? != origin
            {
                return Err("host already belongs to a different relay or Space".into());
            }
            if existing.owner_pub.is_some() {
                return Err("owner-managed host: use up to re-register".into());
            }
            if !existing.host_id.is_empty() {
                cfg = existing;
            }
        }
        if cfg.host_id.is_empty() {
            if input.join_token.is_empty() {
                return Err("join_token required for registration".into());
            }
            self.ensure_credentials()?;
            atomic(&config_path, &serde_json::to_vec(&cfg)?)?;
        }
        let public = encode(&ik::public_key(&self.identity()?));
        let hash = hex::encode(Sha256::digest(self.secret()?.as_bytes()));
        drop(lock);
        if cfg.host_id.is_empty() {
            let relay = connect(&cfg)?;
            let body = json!({"space_id":cfg.space_id,"join_token":input.join_token,
                              "noise_pub_key":public,"secret_hash":hash});
            cfg.host_id = timeout(relay::DIAL, relay.register(body)).await??;
            let _lock = self.lock().await?;
            atomic(&config_path, &serde_json::to_vec(&cfg)?)?;
        }
        if cfg.owner_pub.is_none() {
            self.authorize(&input.initial_client_pub, true).await?;
        }
        Ok(
            json!({"host_id":cfg.host_id,"host_pub":public,"ssh_loopback_port":cfg.ssh_loopback_port}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_config_and_core_socket_defaults_and_byte_limit() {
        let mut cfg: HostConfig = serde_json::from_value(json!({
            "space_id":"space", "relay_url":"https://relay.test", "ssh_loopback_port":22
        }))
        .unwrap();
        assert!(!cfg.core_enabled);
        assert!(cfg.core_uds_path.is_none());
        let home = Path::new("/home/test");
        let runtime = Some(Path::new("/run/user/501"));
        for unset in [None, Some(Path::new(""))] {
            assert_eq!(
                cfg.resolve_core_socket(home, unset).unwrap(),
                home.join(".moshi/run/mobile.sock")
            );
        }
        assert_eq!(
            cfg.resolve_core_socket(home, runtime).unwrap(),
            Path::new("/run/user/501/elo-core/mobile.sock")
        );
        assert!(
            cfg.resolve_core_socket(home, Some(Path::new(&"x".repeat(100))))
                .is_err()
        );
        for invalid in ["", "/tmp/sock\0et"] {
            cfg.core_uds_path = Some(invalid.into());
            assert!(cfg.resolve_core_socket(home, runtime).is_err());
        }
        let max = if cfg!(target_vendor = "apple") {
            103
        } else {
            107
        };
        cfg.core_uds_path = Some(format!("/{}", "é".repeat(max / 2)));
        assert_eq!(
            cfg.resolve_core_socket(home, runtime)
                .unwrap()
                .as_os_str()
                .len(),
            max
        );
        cfg.core_uds_path.as_mut().unwrap().push('x');
        assert!(cfg.resolve_core_socket(home, runtime).is_err());
    }
}

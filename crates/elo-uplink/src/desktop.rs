//! Main is the only writer of host-uplinks.json. Host keys come exclusively
//! from local bindings, never from an events snapshot.
use crate::{
    Result,
    relay::endpoint,
    store::{decode, random_id},
};
use elo_relay_transport::{ik::Key, valid_identifier};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

#[derive(Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Space {
    pub relay_url: String,
    pub space_id: String,
    pub client_id: String,
    #[serde(default)]
    pub fingerprint: Option<String>,
    pub custom_ca_cert_path: Option<PathBuf>,
    #[serde(default)]
    pub bypass_system_proxy: bool,
    pub enabled: bool,
}

#[derive(Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    address: String,
    username: String,
    ssh_port: u16,
}

#[derive(Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub binding_id: String,
    pub binding_revision: u64,
    pub local_host_id: String,
    pub uplink_host_id: String,
    pub noise_pub_key: String,
    pub space_id: String,
    pub relay_url: String,
    pub fingerprint: Option<String>,
    pub route_policy: String,
    pub bound_target: Target,
}

#[derive(Deserialize)]
pub struct Config {
    pub space: Space,
    pub bindings: Vec<Binding>,
}

fn checked_file(path: &Path) -> Result<Config> {
    let raw = fs::read_to_string(path)?;
    let doc: Value = serde_json::from_str(&raw)?;
    if doc["schemaVersion"] != 1 {
        return Err("unsupported host-uplinks schema".into());
    }
    let checksum = doc["checksum"].as_str().ok_or("missing checksum")?;
    // Main writes {...payload,checksum} with JSON.stringify(...,null,2)
    // and hashes JSON.stringify(payload). Preserve JS property order without
    // changing serde_json's feature set for the other workspace members.
    let mut compact = String::new();
    let (mut quoted, mut escaped) = (false, false);
    for c in raw.chars() {
        if !quoted && c.is_ascii_whitespace() {
            continue;
        }
        compact.push(c);
        if escaped {
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if c == '"' {
            quoted = !quoted;
        }
    }
    let payload = compact
        .strip_suffix(&format!(",\"checksum\":\"{checksum}\"}}"))
        .ok_or("invalid checksum field")?;
    let computed = hex::encode(Sha256::digest(format!("{payload}}}").as_bytes()));
    if computed != checksum {
        return Err("host-uplinks checksum mismatch".into());
    }
    Ok(serde_json::from_value(doc)?)
}

impl Config {
    pub fn load(dir: &Path) -> Result<Self> {
        let config = checked_file(&dir.join("host-uplinks.json"))?;
        if !config.space.enabled
            || !valid_identifier(&config.space.space_id)
            || !valid_identifier(&config.space.client_id)
        {
            return Err("uplink space disabled or invalid".into());
        }
        endpoint(&config.space.relay_url)?;
        Ok(config)
    }

    pub fn binding(&self, id: &str, local: bool) -> Result<&Binding> {
        let mut matches = self.bindings.iter().filter(|b| {
            if local {
                b.local_host_id == id
            } else {
                b.uplink_host_id == id
            }
        });
        let b = matches.next().ok_or("host is not bound")?;
        if matches.next().is_some()
            || !valid_identifier(&b.uplink_host_id)
            || b.space_id != self.space.space_id
            || endpoint(&b.relay_url)? != endpoint(&self.space.relay_url)?
            || b.fingerprint
                .as_ref()
                .is_some_and(|pin| Some(pin) != self.space.fingerprint.as_ref())
            || !matches!(b.route_policy.as_str(), "auto" | "uplink-only")
        {
            return Err("invalid, ambiguous or disabled uplink binding".into());
        }
        decode(&b.noise_pub_key)?;
        Ok(b)
    }
}

pub struct Credential {
    pub private: Key,
    pub token: String,
}

#[cfg(target_os = "macos")]
#[derive(Debug, thiserror::Error)]
pub enum CredentialError {
    #[error("CredentialLocked")]
    Locked,
    #[error("CredentialMissing")]
    Missing,
    #[error("InteractionRequired")]
    Interaction,
}

pub trait LocalCredentialStore: Send + Sync {
    fn read(&self, profile: &str, space: &Space) -> Result<Credential>;
}

pub struct ProfileKeychain;

#[cfg(target_os = "macos")]
fn default_keychain_unlocked() -> std::result::Result<bool, CredentialError> {
    const K_SEC_UNLOCK_STATE_STATUS: u32 = 1;
    unsafe extern "C" {
        fn SecKeychainGetStatus(keychain: *mut std::ffi::c_void, status: *mut u32) -> i32;
    }
    let mut status = 0u32;
    let rc = unsafe { SecKeychainGetStatus(std::ptr::null_mut(), &mut status) };
    if rc != 0 {
        return Err(CredentialError::Locked);
    }
    Ok((status & K_SEC_UNLOCK_STATE_STATUS) != 0)
}

#[cfg(target_os = "macos")]
fn read_via_security_cli(account: &str) -> std::result::Result<Vec<u8>, CredentialError> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    if !default_keychain_unlocked()? {
        return Err(CredentialError::Locked);
    }
    let mut child = Command::new("/usr/bin/security")
        .args([
            "find-generic-password",
            "-s",
            "elo-uplink",
            "-a",
            account,
            "-w",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| CredentialError::Interaction)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(if default_keychain_unlocked().unwrap_or(false) {
                    CredentialError::Interaction
                } else {
                    CredentialError::Locked
                });
            }
            Err(_) => return Err(CredentialError::Interaction),
        }
    };
    if !status.success() {
        return Err(match status.code() {
            Some(44) => CredentialError::Missing,
            Some(36) if !default_keychain_unlocked().unwrap_or(false) => CredentialError::Locked,
            _ => CredentialError::Interaction,
        });
    }
    let mut bytes = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        stdout
            .read_to_end(&mut bytes)
            .map_err(|_| CredentialError::Interaction)?;
    }
    while matches!(bytes.last(), Some(b'\n' | b'\r')) {
        bytes.pop();
    }
    Ok(bytes)
}

impl LocalCredentialStore for ProfileKeychain {
    #[cfg(target_os = "macos")]
    fn read(&self, profile: &str, space: &Space) -> Result<Credential> {
        use security_framework::{
            os::macos::keychain::SecKeychain, passwords::get_generic_password,
        };
        // This helper does not own enrollment. Never prompt or write a fresh
        // identity when the Keychain is locked, inaccessible or missing.
        // SecKeychainSetUserInteractionAllowed is process-wide.
        static ACCESS: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _access = ACCESS.lock().map_err(|_| CredentialError::Interaction)?;
        let _guard =
            SecKeychain::disable_user_interaction().map_err(|_| CredentialError::Interaction)?;
        if !default_keychain_unlocked()? {
            return Err(CredentialError::Locked.into());
        }
        let account = format!("{profile}:{}:{}", space.space_id, space.client_id);
        let bytes = match get_generic_password("elo-uplink", &account) {
            Ok(bytes) => bytes,
            // Items written by Electron's KeychainService via `/usr/bin/security -i`
            // belong to the `apple-tool:` partition, so direct `SecItemCopyMatching`
            // from a non-Apple helper receives `errSecAuthFailed` (-25293) even when
            // the login keychain is unlocked. Fall back to `/usr/bin/security` only
            // after confirming the default keychain is unlocked so we never prompt.
            Err(e) if e.code() == -25293 => read_via_security_cli(&account)?,
            Err(e) => {
                return Err(match e.code() {
                    -25300 => CredentialError::Missing,
                    -25308 | -25291 => CredentialError::Locked,
                    _ => CredentialError::Interaction,
                }
                .into());
            }
        };
        #[derive(Deserialize)]
        struct Item {
            client_private: String,
            client_token: String,
            relay_url: String,
        }
        let item: Item = serde_json::from_slice(&bytes)?;
        if endpoint(&item.relay_url)? != endpoint(&space.relay_url)? || item.client_token.is_empty()
        {
            return Err("credential origin mismatch or empty token".into());
        }
        Ok(Credential {
            private: decode(&item.client_private)?,
            token: item.client_token,
        })
    }

    #[cfg(not(target_os = "macos"))]
    fn read(&self, _: &str, _: &Space) -> Result<Credential> {
        Err("desktop Keychain requires macOS".into())
    }
}

pub struct SshInvocationBuilder<'a> {
    pub socket: &'a Path,
    pub profile: &'a str,
    pub epoch: u64,
    pub control_dir: &'a Path,
}

fn quote(raw: &str) -> Result<String> {
    // OpenSSH expands percent tokens even inside shell quotes.
    if raw.contains(['\r', '\n']) {
        return Err("invalid ProxyCommand path".into());
    }
    Ok(format!(
        "'{}'",
        raw.replace('%', "%%").replace('\'', "'\"'\"'")
    ))
}

impl SshInvocationBuilder<'_> {
    pub fn lease(&self, b: &Binding, ms: u64) -> Result<Value> {
        let exe = env::current_exe()?;
        let proxy = format!(
            "ProxyCommand={} proxy --socket {} --host {} --deadline-ms {ms}",
            quote(exe.to_str().ok_or("invalid helper path")?)?,
            quote(self.socket.to_str().ok_or("invalid socket path")?)?,
            quote(&b.uplink_host_id)?
        );
        let t = &b.bound_target;
        let input = json!([
            self.profile,
            t.username,
            t.address,
            t.ssh_port,
            b.uplink_host_id,
            b.binding_revision,
            self.epoch
        ]);
        let hash = hex::encode(Sha256::digest(serde_json::to_vec(&input)?));
        let path = self.control_dir.join(&hash[..12]);
        let path = path
            .to_str()
            .filter(|s| {
                s.len() <= 85
                    && !s.contains(char::is_whitespace)
                    && !s.contains(['%', '\n', '\r', '"', '\\'])
            })
            .unwrap_or("none");
        let args = json!([
            "-o",
            proxy,
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            format!("ControlPath={path}"),
            "-o",
            format!("ConnectTimeout={}", ms.div_ceil(1000))
        ]);
        Ok(
            json!({"profile":self.profile,"leaseId":random_id(),"localHostId":b.local_host_id,
            "bindingId":b.binding_id,"bindingRevision":b.binding_revision,"route":"uplink",
            "generation":self.epoch,"helperEpoch":self.epoch,"sshPrefixArgs":args,"controlPath":path,
            "disableMosh":true,"sshEnvOverrides":{"SHELL":"/bin/sh"},"connectDeadlineMs":ms}),
        )
    }
}

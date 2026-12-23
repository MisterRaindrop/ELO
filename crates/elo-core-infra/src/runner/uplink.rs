//! One immutable lease per SSH invocation. The daemon, not the runner, owns
//! route selection and the short, generation-specific ControlPath.
use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock, Mutex, Weak};

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::snapshot::HostRecord;
use regex::Regex;
use serde::Deserialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

#[cfg(unix)]
mod client;
#[cfg(unix)]
pub use client::UplinkRouteClient;
#[cfg(all(test, unix))]
mod tests;

#[async_trait]
pub trait UplinkRouteResolver: Send + Sync {
    /// None retains the original direct SSH invocation.
    async fn resolve_uplink_lease(&self, host: &HostRecord) -> CoreResult<Option<UplinkLease>>;
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UplinkLease {
    pub profile: String,
    pub local_host_id: String,
    pub binding_id: String,
    pub binding_revision: u64,
    pub lease_id: String,
    pub generation: u64,
    pub uplink_host_id: Option<String>,
    pub ssh_prefix_args: Vec<String>,
    pub ssh_env_overrides: BTreeMap<String, String>,
    pub control_path: String,
    pub connect_deadline_ms: u64,
}

fn invalid_lease() -> CoreError {
    CoreError::new(ErrorCode::ProtocolError, "Invalid Uplink SSH lease")
}

impl UplinkLease {
    // desktop.rs embeds the host ID in ProxyCommand, without a separate
    // uplinkHostId field. Match the helper's POSIX quoting (including escaped
    // apostrophes and doubled OpenSSH percent tokens) and the entire command.
    fn proxy_target(&self) -> CoreResult<(&str, &str)> {
        static PROXY: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r#"\AProxyCommand='(?:[^'\r\n\x00%]|'"'"'|%%)+' proxy --socket "#,
                r#"('(?:[^'\r\n\x00%]|'"'"'|%%)+') --host '(host_[A-Za-z0-9]{16,48})' "#,
                r#"--deadline-ms ([0-9]+)\z"#,
            ))
            .expect("constant Uplink ProxyCommand pattern")
        });
        let proxy = self.ssh_prefix_args.get(1).ok_or_else(invalid_lease)?;
        let fields = PROXY.captures(proxy).ok_or_else(invalid_lease)?;
        let id = fields.get(2).unwrap().as_str();
        if self
            .uplink_host_id
            .as_deref()
            .is_some_and(|expected| expected != id)
            || fields[3].parse::<u64>().ok() != Some(self.connect_deadline_ms)
        {
            return Err(invalid_lease());
        }
        Ok((fields.get(1).unwrap().as_str(), id))
    }

    pub(super) fn validate(&self, host: &HostRecord) -> CoreResult<()> {
        self.proxy_target()?;
        let path = self.control_path.as_str();
        let args = &self.ssh_prefix_args;
        if self.local_host_id != host.id
            || self.profile.is_empty()
            || self.binding_id.is_empty()
            || self.lease_id.is_empty()
            || !(1..=45_000).contains(&self.connect_deadline_ms)
            || (path != "none"
                && (!path.starts_with('/')
                    || path.len() > 85
                    || path.contains(char::is_whitespace)
                    || path.contains(['%', '\0', '"', '\\'])))
            || args.len() != 8
            || args.iter().step_by(2).any(|arg| arg != "-o")
            || args[3] != "StrictHostKeyChecking=yes"
            || args[5] != format!("ControlPath={path}")
            || args[7] != format!("ConnectTimeout={}", self.connect_deadline_ms.div_ceil(1000))
            || self.ssh_env_overrides.get("SHELL").map(String::as_str) != Some("/bin/sh")
            || self.ssh_env_overrides.iter().any(|(name, value)| {
                name.is_empty()
                    || name.contains(['\0', '='])
                    || value.contains('\0')
                    || [
                        super::ASKPASS_SECRET_ENV,
                        super::ASKPASS_ENDPOINT_ENV,
                        "SSH_ASKPASS",
                        "SSH_ASKPASS_REQUIRE",
                    ]
                    .iter()
                    .any(|key| name.eq_ignore_ascii_case(key))
            })
        {
            return Err(invalid_lease());
        }
        Ok(())
    }

    pub(super) fn master_exists(&self) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileTypeExt;
            std::fs::symlink_metadata(&self.control_path)
                .is_ok_and(|meta| meta.file_type().is_socket())
        }
        #[cfg(not(unix))]
        false
    }
}

#[derive(Default)]
pub(super) struct DialLimiter(Mutex<BTreeMap<String, Weak<Semaphore>>>);

impl DialLimiter {
    pub(super) async fn acquire(
        &self,
        host: &str,
        master: bool,
        deadline: Instant,
    ) -> CoreResult<OwnedSemaphorePermit> {
        const LIMIT: u32 = 4;
        let gate = {
            let mut gates = self
                .0
                .lock()
                .map_err(|_| CoreError::internal("SSH dial lock poisoned"))?;
            gates.retain(|_, gate| gate.strong_count() != 0);
            let slot = gates.entry(host.to_owned()).or_default();
            slot.upgrade().unwrap_or_else(|| {
                let gate = Arc::new(Semaphore::new(LIMIT as usize));
                *slot = Arc::downgrade(&gate);
                gate
            })
        };
        // Serialize cold master creation. Independent connections need one slot.
        tokio::time::timeout_at(
            deadline,
            gate.acquire_many_owned(if master { LIMIT } else { 1 }),
        )
        .await
        .map_err(|_| CoreError::new(ErrorCode::Timeout, "Uplink dial queue timed out"))?
        .map_err(|_| CoreError::internal("SSH dial gate closed"))
    }
}

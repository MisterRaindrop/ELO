use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

use super::{
    CoreError, CoreResult, ErrorCode, HostRecord, UplinkLease, UplinkRouteResolver, invalid_lease,
};
use crate::io_error;

const MAX_LINE: usize = 64 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(2);

pub struct UplinkRouteClient {
    socket: PathBuf,
    bindings: PathBuf,
    epoch: AtomicU64,
}

// Only use Main's snapshot to pin the requested revision and target. The
// helper verifies the checksum and decides which route may be used.
#[derive(Deserialize)]
struct Snapshot {
    bindings: Vec<Binding>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    local_host_id: String,
    binding_id: String,
    binding_revision: u64,
    uplink_host_id: String,
    bound_target: Target,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    username: String,
    address: String,
    ssh_port: u16,
}

fn ipc_error(err: io::Error) -> CoreError {
    io_error("Uplink daemon RPC failed", err)
}

impl UplinkRouteClient {
    pub fn new(socket: impl Into<PathBuf>, profile_dir: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
            bindings: profile_dir.into().join("host-uplinks.json"),
            epoch: AtomicU64::new(0),
        }
    }

    async fn binding(&self, host: &HostRecord) -> CoreResult<Option<Binding>> {
        let bytes = match tokio::fs::read(&self.bindings).await {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(io_error("Unable to read Uplink bindings", err)),
        };
        let snapshot: Snapshot = serde_json::from_slice(&bytes).map_err(|_| invalid_lease())?;
        let mut matches = snapshot
            .bindings
            .into_iter()
            .filter(|b| b.local_host_id == host.id);
        let Some(binding) = matches.next() else {
            return Ok(None);
        };
        let target = &binding.bound_target;
        let address = host
            .hostname
            .as_deref()
            .or(host.ssh_config_alias.as_deref())
            .unwrap_or_default();
        if matches.next().is_some()
            || !target.address.eq_ignore_ascii_case(address)
            || target.username != host.username.as_deref().unwrap_or_default()
            || target.ssh_port != host.port.unwrap_or(22)
        {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Stale or ambiguous Uplink binding",
            ));
        }
        Ok(Some(binding))
    }

    async fn resolve(&self, host: &HostRecord) -> CoreResult<Option<UplinkLease>> {
        // Avoid even a connect attempt for profiles without the helper, including
        // profile paths longer than sockaddr_un can represent.
        if !tokio::fs::try_exists(&self.socket)
            .await
            .map_err(ipc_error)?
        {
            return Ok(None);
        }
        let stream = match UnixStream::connect(&self.socket).await {
            Ok(stream) => stream,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) =>
            {
                return Ok(None);
            }
            Err(err) => return Err(ipc_error(err)),
        };
        self.resolve_stream(stream, host).await
    }

    pub(super) async fn resolve_stream(
        &self,
        stream: UnixStream,
        host: &HostRecord,
    ) -> CoreResult<Option<UplinkLease>> {
        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        // SAFETY: geteuid takes no arguments and has no preconditions.
        if stream.peer_cred().map_err(ipc_error)?.uid() != unsafe { geteuid() } {
            return Err(CoreError::new(
                ErrorCode::Forbidden,
                "Unexpected Uplink daemon owner",
            ));
        }
        let binding = self.binding(host).await?;
        self.exchange(stream, host, binding.as_ref()).await
    }

    async fn exchange(
        &self,
        mut stream: UnixStream,
        host: &HostRecord,
        binding: Option<&Binding>,
    ) -> CoreResult<Option<UplinkLease>> {
        let mut request = json!({
            "id": 1, "method": "resolve_uplink_lease",
            "params": {"localHostId":host.id, "deadlineMs":30_000}
        });
        if let Some(binding) = binding {
            request["params"]["bindingRevision"] = json!(binding.binding_revision);
        }
        let epoch = self.epoch.load(Ordering::Acquire);
        if epoch != 0 {
            request["helperEpoch"] = json!(epoch);
        }
        let mut line = serde_json::to_vec(&request).map_err(|_| invalid_lease())?;
        line.push(b'\n');
        if line.len() > MAX_LINE {
            return Err(invalid_lease());
        }
        stream.write_all(&line).await.map_err(ipc_error)?;
        line.clear();
        BufReader::new(stream)
            .take(MAX_LINE as u64)
            .read_until(b'\n', &mut line)
            .await
            .map_err(ipc_error)?;
        if line.last() != Some(&b'\n') {
            return Err(invalid_lease());
        }
        let mut reply: Value = serde_json::from_slice(&line).map_err(|_| invalid_lease())?;
        if reply["id"] != 1 {
            return Err(invalid_lease());
        }
        let current = reply["helperEpoch"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(invalid_lease)?;
        let previous = self.epoch.fetch_max(current, Ordering::AcqRel);
        if current < previous || (epoch != 0 && current != epoch) {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Uplink helper restarted",
            ));
        }
        if reply["ok"] != true {
            if binding.is_none() && reply["ok"] == false && reply["error"] == "host is not bound" {
                return Ok(None);
            }
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                reply["error"].as_str().unwrap_or("Uplink lease rejected"),
            ));
        }
        let result = reply["result"].take();
        let lease: UplinkLease = match result["route"].as_str() {
            Some("direct") => return Ok(None),
            Some("uplink") => serde_json::from_value(result).map_err(|_| invalid_lease())?,
            _ => return Err(invalid_lease()),
        };
        let (socket, id) = lease.proxy_target()?;
        let expected_socket = self
            .socket
            .to_str()
            .ok_or_else(invalid_lease)?
            .replace('%', "%%");
        if socket != super::super::quote_posix(&expected_socket)
            || lease.generation != current
            || lease.local_host_id != host.id
            || binding.is_some_and(|b| {
                b.binding_id != lease.binding_id
                    || b.binding_revision != lease.binding_revision
                    || b.uplink_host_id != id
            })
        {
            return Err(invalid_lease());
        }
        Ok(Some(lease))
    }
}

#[async_trait::async_trait]
impl UplinkRouteResolver for UplinkRouteClient {
    async fn resolve_uplink_lease(&self, host: &HostRecord) -> CoreResult<Option<UplinkLease>> {
        tokio::time::timeout(RPC_TIMEOUT, self.resolve(host))
            .await
            .map_err(|_| CoreError::new(ErrorCode::Timeout, "Uplink daemon RPC timed out"))?
    }
}

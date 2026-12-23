//! Local device control via Android Debug Bridge and Apple CoreSimulator.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::CommandOutput;
use serde::{Deserialize, Serialize};
use tokio::process::Command;

pub mod android;
pub mod ios_sim;
pub mod tools;

pub use tools::DeviceToolRegistry;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DevicePlatform {
    IosSimulator,
    AndroidEmulator,
    AndroidPhysical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceState {
    Booted,
    Shutdown,
    Offline,
    Unauthorized,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub platform: DevicePlatform,
    pub state: DeviceState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub is_physical: bool,
}

#[async_trait]
pub trait DeviceCommandRunner: Send + Sync {
    async fn run(
        &self,
        executable: &str,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> CoreResult<CommandOutput>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemDeviceRunner;

#[async_trait]
impl DeviceCommandRunner for SystemDeviceRunner {
    async fn run(
        &self,
        executable: &str,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> CoreResult<CommandOutput> {
        let mut command = Command::new(executable);
        command.args(args);
        crate::process::run(&mut command, stdin, Some(Duration::from_secs(60))).await
    }
}

async fn run_checked(
    runner: &dyn DeviceCommandRunner,
    executable: &str,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> CoreResult<Vec<u8>> {
    let output = runner.run(executable, args, stdin).await?;
    if output.timed_out {
        return Err(CoreError::retryable(
            ErrorCode::Timeout,
            format!("{executable} timed out"),
        ));
    }
    if output.exit_code != Some(0) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail: String = stderr.trim().chars().take(512).collect();
        return Err(CoreError::new(
            ErrorCode::IoError,
            format!("{executable} failed ({:?}): {detail}", output.exit_code),
        ));
    }
    Ok(output.stdout)
}

fn check_png(output: Vec<u8>) -> CoreResult<Vec<u8>> {
    if output.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok(output)
    } else {
        Err(CoreError::new(
            ErrorCode::ProtocolError,
            "Device did not return a PNG screenshot",
        ))
    }
}

fn valid_host(host: &str) -> bool {
    if let Some(address) = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
    {
        return address.parse::<Ipv6Addr>().is_ok();
    }
    let host = host.strip_suffix('.').unwrap_or(host);
    if host
        .bytes()
        .all(|byte| byte.is_ascii_digit() || byte == b'.')
    {
        return host.parse::<Ipv4Addr>().is_ok();
    }
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

fn valid_port(port: &str) -> bool {
    !port.is_empty()
        && port.len() <= 5
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|port| port > 0)
}

fn split_host_port(authority: &str) -> Option<(&str, &str)> {
    let (host, port) = authority.rsplit_once(':')?;
    (valid_host(host) && valid_port(port)).then_some((host, port))
}

fn validate_web_url(url: &str) -> CoreResult<()> {
    let invalid = || CoreError::invalid_argument("Expected an absolute HTTP or HTTPS URL");
    let (scheme, rest) = url.split_once("://").ok_or_else(invalid)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || !(valid_host(authority) || split_host_port(authority).is_some())
        || url.chars().any(|ch| {
            ch.is_whitespace() || ch.is_control() || matches!(ch, '\\' | '<' | '>' | '"' | '\x60')
        })
    {
        return Err(invalid());
    }
    for (index, _) in url.match_indices('%') {
        if !url
            .as_bytes()
            .get(index + 1..index + 3)
            .is_some_and(|escape| escape.iter().all(u8::is_ascii_hexdigit))
        {
            return Err(invalid());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

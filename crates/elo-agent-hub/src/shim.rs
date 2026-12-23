//! A stable, per-profile stdio entry point for the Rust daemon.

use std::path::{Path, PathBuf};

use elo_protocol::{
    error::{CoreError, CoreResult},
    traits::RemoteCommandRunnerApi,
};

use crate::{files, remote};

pub const SHIM_RELATIVE_PATH: &str = ".moshi/bin/moshi-mcp-stdio";
pub const SCRIPT: &str = include_str!("scripts/moshi-mcp-stdio.sh");

pub fn validate_profile(profile: &str) -> CoreResult<()> {
    if profile.is_empty()
        || profile.len() > 200
        || matches!(profile, "." | "..")
        || !profile
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(files::malformed("Moshi profile name"));
    }
    Ok(())
}

pub(crate) fn is_absolute_command(path: &str) -> bool {
    let bytes = path.as_bytes();
    !path.contains(['\0', '\r', '\n'])
        && (path.starts_with('/')
            || path.starts_with("\\\\")
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && matches!(bytes[2], b'/' | b'\\')))
}

#[derive(Debug, Clone)]
pub enum ShimUpstream {
    LocalSocket(PathBuf),
    RemoteProxyDirectory(String),
}

#[derive(Debug, Clone)]
pub struct ShimOptions {
    pub profile: String,
    pub daemon: PathBuf,
    pub cache: PathBuf,
    pub upstream: ShimUpstream,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledShim {
    pub command: PathBuf,
    pub runtime: PathBuf,
}

fn path_string(path: &Path) -> CoreResult<&str> {
    path.to_str()
        .filter(|path| is_absolute_command(path))
        .ok_or_else(|| files::malformed("absolute shim path"))
}

impl ShimOptions {
    pub fn runtime_pointer(&self) -> CoreResult<String> {
        validate_profile(&self.profile)?;
        let daemon = path_string(&self.daemon)?;
        let cache = path_string(&self.cache)?;
        let (mode, endpoint) = match &self.upstream {
            ShimUpstream::LocalSocket(socket) => ("local", path_string(socket)?),
            ShimUpstream::RemoteProxyDirectory(directory) => {
                ("remote", remote::remote_path(directory)?)
            }
        };
        Ok(format!(
            "MOSHI_MCP_EXEC={daemon}\nMOSHI_MCP_ENDPOINT={endpoint}\nMOSHI_MCP_CACHE={cache}\nMOSHI_MCP_MODE={mode}\n"
        ))
    }
}

pub fn install_local_shim(home: &Path, options: &ShimOptions) -> CoreResult<InstalledShim> {
    let pointer = options.runtime_pointer()?;
    if !cfg!(unix) {
        return Err(CoreError::new(
            elo_protocol::error::ErrorCode::Unavailable,
            "The local daemon stdio transport requires Unix sockets",
        ));
    }
    for path in [&options.daemon, &options.cache] {
        remote::remote_path(path_string(path)?)?;
    }
    if let ShimUpstream::LocalSocket(socket) = &options.upstream {
        remote::remote_path(path_string(socket)?)?;
    }
    let daemon = std::fs::metadata(&options.daemon).map_err(files::io_error)?;
    if !daemon.is_file() {
        return Err(files::malformed("daemon executable"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if daemon.permissions().mode() & 0o111 == 0 {
            return Err(files::malformed("daemon executable permissions"));
        }
    }
    let home = std::fs::canonicalize(home).map_err(files::io_error)?;
    let command = files::checked_path(&home, Path::new(SHIM_RELATIVE_PATH), true)?;
    let bin = command
        .parent()
        .ok_or_else(|| files::malformed("shim path"))?;
    files::private_directory(&home.join(".moshi"))?;
    files::private_directory(bin)?;
    let runtime = bin.join(format!("mcp-stdio-runtime.{}.env", options.profile));
    files::sync_lock(&command, || {
        files::snapshot(&command, 64 * 1024)?;
        files::write_private(&runtime, pointer.as_bytes(), 0o600, 64 * 1024)?;
        files::write_private(&command, SCRIPT.as_bytes(), 0o700, 64 * 1024)?;
        Ok(InstalledShim {
            command: command.clone(),
            runtime,
        })
    })
}

pub async fn install_remote_shim(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    home: &str,
    daemon: &str,
    runtime: &str,
    profile: &str,
) -> CoreResult<String> {
    for path in [home, daemon, runtime] {
        remote::remote_path(path)?;
    }
    let options = ShimOptions {
        profile: profile.to_owned(),
        daemon: daemon.into(),
        cache: remote::join(runtime, "mcp-tools-cache.json").into(),
        upstream: ShimUpstream::RemoteProxyDirectory(remote::join(runtime, "mcp-proxies")),
    };
    let pointer = options.runtime_pointer()?;
    let stdout = remote::script(
        runner,
        host,
        "moshi-agent-shim",
        include_str!("scripts/shim-install.sh"),
        &[home, profile, daemon, &pointer, SCRIPT],
        None,
    )
    .await?;
    let response = remote::frame(&stdout, "MOSHI_MCP_SHIM_V1", "MOSHI_MCP_SHIM_END", 1)?;
    if response[0] != home {
        return Err(files::changed("Remote home"));
    }
    Ok(remote::join(home, SHIM_RELATIVE_PATH))
}

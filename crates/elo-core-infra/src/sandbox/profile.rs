use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use elo_protocol::error::{CoreError, CoreResult};
use regex::Regex;

use super::{NetworkAccess, SandboxBackend, SandboxMode, SandboxProfile};
use crate::io_error;

pub const DEFAULT_DENIED_PATHS: &[&str] = &[
    "~/.ssh",
    "~/.aws",
    "~/.gnupg",
    "~/Library/Keychains",
    "~/.config/gh",
    "~/.kube",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedSandboxProfile {
    pub mode: SandboxMode,
    pub backend: SandboxBackend,
    pub required: bool,
    pub workspace_root: PathBuf,
    pub additional_read_paths: Vec<PathBuf>,
    pub additional_write_paths: Vec<PathBuf>,
    pub deny_read_paths: Vec<PathBuf>,
    pub network_access: NetworkAccess,
    pub env_allowlist: Option<Vec<String>>,
}

pub fn resolve_sandbox_profile(profile: &SandboxProfile) -> CoreResult<ResolvedSandboxProfile> {
    let workspace_root = canonical_sandbox_path(&profile.workspace_root, None)?;
    let mut resolved = ResolvedSandboxProfile {
        mode: profile.mode,
        backend: profile.backend.unwrap_or(SandboxBackend::Auto),
        required: profile.required.unwrap_or(false),
        workspace_root,
        additional_read_paths: Vec::new(),
        additional_write_paths: Vec::new(),
        deny_read_paths: Vec::new(),
        network_access: profile.network_access.unwrap_or(NetworkAccess::None),
        env_allowlist: profile.env_allowlist.clone(),
    };
    if profile.mode == SandboxMode::Off {
        return Ok(resolved);
    }
    let root = &resolved.workspace_root;
    if is_filesystem_root(&profile.workspace_root) || root.parent().is_none() || !root.is_dir() {
        return Err(CoreError::invalid_argument(
            "Sandbox workspace must be an existing directory below the filesystem root",
        ));
    }
    resolved.additional_read_paths = resolve_paths(
        profile.additional_read_paths.iter().map(String::as_str),
        root,
    )?;
    resolved.additional_write_paths = resolve_paths(
        profile.additional_write_paths.iter().map(String::as_str),
        root,
    )?;
    resolved.deny_read_paths = resolve_paths(
        DEFAULT_DENIED_PATHS
            .iter()
            .copied()
            .chain(profile.deny_read_paths.iter().map(String::as_str)),
        root,
    )?;
    if resolved
        .deny_read_paths
        .iter()
        .any(|deny| is_within(root, deny))
    {
        return Err(CoreError::invalid_argument(
            "Sandbox workspace is covered by a denied path",
        ));
    }
    Ok(resolved)
}

fn resolve_paths<'a>(
    paths: impl IntoIterator<Item = &'a str>,
    root: &Path,
) -> CoreResult<Vec<PathBuf>> {
    let mut resolved = Vec::new();
    for path in paths {
        if is_filesystem_root(path) {
            return Err(CoreError::invalid_argument(
                "Sandbox grants cannot use the filesystem root",
            ));
        }
        let path = canonical_sandbox_path(path, Some(root))?;
        if path.parent().is_none() {
            return Err(CoreError::invalid_argument(
                "Sandbox grants cannot use the filesystem root",
            ));
        }
        if !resolved.contains(&path) {
            resolved.push(path);
        }
    }
    Ok(resolved)
}

fn is_filesystem_root(path: &str) -> bool {
    // Also reject literal Windows roots when a project is being checked on Unix.
    static WINDOWS_ROOT: OnceLock<Regex> = OnceLock::new();
    let windows_root = WINDOWS_ROOT.get_or_init(|| {
        Regex::new(r"(?i)^(?:[a-z]:[\\/]+|[\\/]{2}[?.][\\/](?:UNC[\\/][^\\/]+[\\/]+[^\\/]+|[a-z]:[\\/]+)|[\\/]{2}[^\\/]+[\\/]+[^\\/]+|\\+)")
            .expect("valid Windows path prefix pattern")
    });
    let windows = path.contains('\\') || path.as_bytes().get(1) == Some(&b':') || cfg!(windows);
    let prefix = if windows {
        windows_root.find(path).map(|prefix| prefix.end())
    } else {
        None
    };
    let path = if let Some(prefix) = prefix {
        &path[prefix..]
    } else if let Some(absolute) = path.strip_prefix('/') {
        absolute
    } else {
        return false;
    };
    let mut depth = 0_usize;
    for component in path.split(|character| character == '/' || (windows && character == '\\')) {
        match component {
            "" | "." => {}
            ".." => depth = depth.saturating_sub(1),
            _ => depth += 1,
        }
    }
    depth == 0
}

/// Canonicalize the longest existing ancestor and then append missing descendants.
pub fn canonical_sandbox_path(path: &str, base: Option<&Path>) -> CoreResult<PathBuf> {
    if path.is_empty() || has_control_characters(path) {
        return Err(CoreError::invalid_argument(
            "Sandbox paths must be non-empty and contain no control characters",
        ));
    }
    let tilde_path = if path == "~" {
        Some("")
    } else {
        path.strip_prefix("~/").or_else(|| {
            if cfg!(windows) {
                path.strip_prefix("~\\")
            } else {
                None
            }
        })
    };
    let absolute = if let Some(relative) = tilde_path {
        let home = dirs::home_dir()
            .ok_or_else(|| CoreError::invalid_argument("Home directory is unavailable"))?;
        let relative = relative.trim_start_matches(|character| {
            character == '/' || (cfg!(windows) && character == '\\')
        });
        home.join(relative)
    } else if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        let base = match base {
            Some(base) => base.to_path_buf(),
            None => std::env::current_dir()
                .map_err(|error| io_error("Unable to resolve current directory", error))?,
        };
        base.join(path)
    };
    if !absolute.is_absolute() {
        return Err(CoreError::invalid_argument(
            "Unable to resolve an absolute sandbox path",
        ));
    }
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        if component == Component::ParentDir {
            normalized.pop();
        } else if component != Component::CurDir {
            normalized.push(component.as_os_str());
        }
    }

    let mut ancestor = normalized.as_path();
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(ancestor) {
            Ok(real) => {
                let mut real = external_path(real);
                real.extend(missing.into_iter().rev());
                return Ok(real);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if fs::symlink_metadata(ancestor).is_ok() {
                    return Err(io_error("Unable to resolve sandbox symlink", error));
                }
                let part = ancestor
                    .file_name()
                    .ok_or_else(|| io_error("Unable to resolve sandbox path", error))?;
                missing.push(part);
                ancestor = ancestor
                    .parent()
                    .expect("path with a file name has a parent");
            }
            Err(error) => return Err(io_error("Unable to resolve sandbox path", error)),
        }
    }
}

#[cfg(windows)]
fn external_path(path: PathBuf) -> PathBuf {
    if let Some(text) = path.to_str() {
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(drive) = text.strip_prefix(r"\\?\") {
            if drive.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(drive);
            }
        }
    }
    path
}

#[cfg(not(windows))]
fn external_path(path: PathBuf) -> PathBuf {
    path
}

pub(super) fn is_within(path: &Path, root: &Path) -> bool {
    #[cfg(windows)]
    {
        let mut components = path.components();
        root.components().all(|root| {
            components
                .next()
                .is_some_and(|path| path.as_os_str().eq_ignore_ascii_case(root.as_os_str()))
        })
    }
    #[cfg(not(windows))]
    {
        path.starts_with(root)
    }
}

pub(super) fn path_text(path: &Path) -> CoreResult<&str> {
    path.to_str()
        .ok_or_else(|| CoreError::invalid_argument("Sandbox path is not UTF-8"))
}

fn has_control_characters(text: &str) -> bool {
    text.bytes().any(|byte| byte.is_ascii_control())
}

pub fn escape_sbpl_string(value: &str) -> CoreResult<String> {
    if has_control_characters(value) {
        return Err(CoreError::invalid_argument(
            "Invalid control character in SBPL string",
        ));
    }
    Ok(format!(
        "\"{}\"",
        value.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

pub fn filter_sandbox_env(
    env: &BTreeMap<String, String>,
    allowlist: Option<&[String]>,
) -> BTreeMap<String, String> {
    match allowlist {
        Some(keys) => keys
            .iter()
            .filter_map(|key| env.get(key).map(|value| (key.clone(), value.clone())))
            .collect(),
        None => env.clone(),
    }
}

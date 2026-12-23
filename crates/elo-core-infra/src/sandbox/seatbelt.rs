use std::ffi::OsString;
use std::path::Path;

use elo_protocol::error::{CoreError, CoreResult};

use super::profile::{is_within, path_text};
use super::{
    NetworkAccess, ProbeCache, ResolvedSandboxProfile, SandboxBackend, SandboxLaunch, SandboxMode,
    SandboxProfile, cached_probe, canonical_sandbox_path, escape_sbpl_string,
    private_temp_directory, probe_output, resolve_sandbox_profile, validate_command,
};
use crate::io_error;

const SEATBELT: &str = "/usr/bin/sandbox-exec";
static PROBE: ProbeCache<()> = ProbeCache::const_new(None);
const SYSTEM_READ_PATHS: &[&str] = &[
    "/System",
    "/usr",
    "/bin",
    "/sbin",
    "/private/etc",
    "/Library/Apple",
];
const DEVICE_READ_PATHS: &[&str] = &["/", "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"];

pub struct SeatbeltSandbox;

impl SeatbeltSandbox {
    pub async fn probe() -> bool {
        if !cfg!(target_os = "macos") {
            return false;
        }
        let args = [
            "-p", "(version 1) (deny default) (allow process-exec) (allow file-read* file-map-executable)",
            "--", "/usr/bin/true",
        ].map(OsString::from);
        cached_probe(&PROBE, (), async {
            probe_output(Path::new(SEATBELT), &args).await.is_some()
        })
        .await
    }

    pub fn wrap(
        command: &str,
        args: &[String],
        profile: &SandboxProfile,
    ) -> CoreResult<SandboxLaunch> {
        validate_command(command, args)?;
        let policy = resolve_sandbox_profile(profile)?;
        wrap(command, args, &policy)?.with_environment(&policy, None)
    }

    pub fn generate_profile(profile: &SandboxProfile) -> CoreResult<String> {
        sbpl(&resolve_sandbox_profile(profile)?, None)
    }
}

pub(super) fn wrap(
    command: &str,
    args: &[String],
    policy: &ResolvedSandboxProfile,
) -> CoreResult<SandboxLaunch> {
    let temp = if policy.mode == SandboxMode::WorkspaceWrite {
        let root = canonical_sandbox_path(path_text(&std::env::temp_dir())?, None)?;
        Some(
            private_temp_directory("elo-seatbelt-", &root).map_err(|error| {
                io_error("Unable to create Seatbelt temporary directory", error)
            })?,
        )
    } else {
        None
    };
    let temp_path = temp.as_ref().map(|directory| directory.path());
    if temp_path.is_some_and(|temp| {
        policy
            .deny_read_paths
            .iter()
            .any(|deny| is_within(temp, deny))
    }) {
        return Err(CoreError::invalid_argument(
            "Seatbelt temporary directory is covered by a denied path",
        ));
    }
    let mut argv = vec![
        "-p".into(),
        sbpl(policy, temp_path)?.into(),
        "--".into(),
        command.into(),
    ];
    argv.extend(args.iter().map(OsString::from));
    let mut launch = SandboxLaunch::new(
        SEATBELT,
        argv,
        policy.workspace_root.clone(),
        SandboxBackend::Seatbelt,
    );
    launch.temp_directory = temp_path.map(Path::to_path_buf);
    launch.resources = temp;
    Ok(launch)
}

fn sbpl(policy: &ResolvedSandboxProfile, temp: Option<&Path>) -> CoreResult<String> {
    if policy.mode == SandboxMode::Off {
        return Err(CoreError::invalid_argument(
            "Seatbelt requires an active sandbox mode",
        ));
    }
    let mut writes = Vec::new();
    if policy.mode == SandboxMode::WorkspaceWrite {
        for path in policy
            .additional_write_paths
            .iter()
            .map(|path| path.as_path())
            .chain(std::iter::once(policy.workspace_root.as_path()))
            .chain(temp)
        {
            let text = path_text(path)?;
            if !writes.contains(&text) {
                writes.push(text);
            }
        }
    }
    let mut reads = SYSTEM_READ_PATHS.to_vec();
    for path in std::iter::once(&policy.workspace_root).chain(&policy.additional_read_paths) {
        let path = path_text(path)?;
        if !reads.contains(&path) {
            reads.push(path);
        }
    }
    for path in &writes {
        if !reads.contains(path) {
            reads.push(path);
        }
    }

    let read_filters = filters("subpath", reads.iter().copied())?;
    let metadata_filters = filters("path-ancestors", reads)?;
    let write_filters = filters("subpath", writes)?;
    let denied = policy
        .deny_read_paths
        .iter()
        .map(|path| path_text(path))
        .collect::<CoreResult<Vec<_>>>()?;
    let deny_filters = filters("subpath", denied)?;
    let network = match policy.network_access {
        NetworkAccess::None => "(deny network* system-socket)",
        NetworkAccess::Loopback => concat!(
            "(allow system-socket (socket-domain AF_INET) (socket-domain AF_INET6))\n",
            "(allow network-bind network-inbound (local ip \"localhost:*\"))\n",
            "(allow network-outbound (remote ip \"localhost:*\"))",
        ),
        NetworkAccess::Full => concat!(
            "(allow network* system-socket)\n",
            "(allow mach-lookup (global-name \"com.apple.TrustEvaluationAgent\"))",
        ),
    };
    let mut lines = vec![
        "(version 1)".into(),
        "(deny default)".into(),
        "(allow process-exec process-fork)".into(),
        "(allow process-info* (target same-sandbox))".into(),
        "(allow signal (target same-sandbox))".into(),
        "(allow sysctl-read)".into(),
    ];
    emit_rule(
        &mut lines,
        "allow file-read* file-test-existence file-map-executable",
        read_filters
            .into_iter()
            .chain(filters("literal", DEVICE_READ_PATHS.iter().copied())?)
            .collect(),
    );
    emit_rule(
        &mut lines,
        "allow file-read-metadata file-test-existence",
        metadata_filters
            .into_iter()
            .chain(filters("literal", ["/etc", "/var", "/tmp"])?)
            .collect(),
    );
    emit_rule(&mut lines, "allow file-write*", write_filters);
    emit_rule(
        &mut lines,
        "deny file-read* file-test-existence file-map-executable file-write*",
        deny_filters,
    );
    lines.push(network.into());
    Ok(lines.join("\n"))
}

fn filters<'a>(kind: &str, paths: impl IntoIterator<Item = &'a str>) -> CoreResult<Vec<String>> {
    paths
        .into_iter()
        .map(|path| Ok(format!("({kind} {})", escape_sbpl_string(path)?)))
        .collect()
}

fn emit_rule(lines: &mut Vec<String>, expression: &str, filters: Vec<String>) {
    if !filters.is_empty() {
        lines.push(format!("({expression}\n  {})", filters.join("\n  ")));
    }
}

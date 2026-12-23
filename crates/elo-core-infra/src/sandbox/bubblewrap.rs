use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};

use super::profile::is_within;
use super::{
    NetworkAccess, ProbeCache, ResolvedSandboxProfile, SandboxBackend, SandboxLaunch, SandboxMode,
    SandboxProfile, cached_probe, canonical_sandbox_path, find_executable, private_temp_directory,
    probe_output, resolve_sandbox_profile, validate_command,
};
use crate::io_error;

const ISOLATION: &[&str] = &[
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
];
const RUNTIME_PATHS: &[&str] = &["/usr", "/bin", "/lib", "/lib64", "/etc"];
static PROBE: ProbeCache<(PathBuf, NetworkAccess)> = ProbeCache::const_new(None);

pub struct BubblewrapSandbox;

impl BubblewrapSandbox {
    pub async fn probe(network: NetworkAccess) -> Option<PathBuf> {
        if !cfg!(target_os = "linux") {
            return None;
        }
        let executable = find_executable("bwrap")?;
        cached_probe(&PROBE, (executable.clone(), network), async {
            probe_bubblewrap(&executable, network).await.is_some()
        })
        .await
        .then_some(executable)
    }

    pub fn wrap(
        command: &str,
        args: &[String],
        profile: &SandboxProfile,
        executable: &Path,
    ) -> CoreResult<SandboxLaunch> {
        validate_command(command, args)?;
        let policy = resolve_sandbox_profile(profile)?;
        wrap(command, args, &policy, executable)?.with_environment(&policy, None)
    }
}

async fn probe_bubblewrap(executable: &Path, network: NetworkAccess) -> Option<Vec<u8>> {
    let mut argv = base_args(network);
    argv.extend(runtime_mounts().ok()?.argv);
    argv.extend(["--remount-ro", "/"].map(OsString::from));
    let (launcher, args, _resources) =
        with_filter(executable, argv, network, [OsString::from("/bin/true")]).ok()?;
    probe_output(&launcher, &args).await
}

pub(super) fn wrap(
    command: &str,
    args: &[String],
    policy: &ResolvedSandboxProfile,
    executable: &Path,
) -> CoreResult<SandboxLaunch> {
    if policy.mode == SandboxMode::Off {
        return Err(CoreError::invalid_argument(
            "Bubblewrap requires an active sandbox mode",
        ));
    }
    let runtime = runtime_mounts()?;
    let mut writable = Vec::new();
    if policy.mode == SandboxMode::WorkspaceWrite {
        writable.push(&policy.workspace_root);
        writable.extend(&policy.additional_write_paths);
    }
    let mut mounts = Vec::new();
    for path in std::iter::once(&policy.workspace_root)
        .chain(&policy.additional_read_paths)
        .chain(writable.iter().copied())
    {
        if !mounts.contains(&path)
            && !policy
                .deny_read_paths
                .iter()
                .any(|deny| is_within(path, deny))
        {
            mounts.push(path);
        }
    }
    // Install parents first so a later mount cannot hide a nested grant.
    mounts.sort_by_key(|path| path.as_os_str().len());

    let mut argv = base_args(policy.network_access);
    argv.extend(runtime.argv);
    argv.extend(["--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev"].map(OsString::from));
    for path in &mounts {
        let write = writable.iter().any(|root| is_within(path, root));
        let runtime_overlap = runtime
            .roots
            .iter()
            .any(|root| is_within(path, root) || is_within(root, path));
        if path.as_path() == Path::new("/tmp")
            || is_within(path, Path::new("/proc"))
            || is_within(path, Path::new("/dev"))
            || (write && runtime_overlap)
        {
            return Err(CoreError::invalid_argument(format!(
                "Sandbox grant overlaps a Bubblewrap runtime mount: {}",
                path.display()
            )));
        }
        let stats = fs::metadata(path)
            .map_err(|error| io_error("Unable to inspect Bubblewrap bind path", error))?;
        if !stats.is_file() && !stats.is_dir() {
            return Err(CoreError::invalid_argument(format!(
                "Invalid Bubblewrap bind path: {}",
                path.display()
            )));
        }
        bind(
            &mut argv,
            if write { "--bind" } else { "--ro-bind" },
            path,
            path,
        );
    }

    let roots: Vec<&Path> = mounts
        .iter()
        .map(|path| path.as_path())
        .chain(runtime.roots.iter().map(|path| path.as_path()))
        .chain([Path::new("/dev"), Path::new("/proc")])
        .collect();
    let mut denied: Vec<_> = policy.deny_read_paths.iter().collect();
    denied.sort_by_key(|path| path.as_os_str().len());
    let mut masked: Vec<&PathBuf> = Vec::new();
    for deny in denied {
        if !roots
            .iter()
            .any(|root| is_within(deny, root) || is_within(root, deny))
            || masked.iter().any(|parent| is_within(deny, parent))
        {
            continue;
        }
        let stats = match fs::metadata(deny) {
            Ok(stats) => stats,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(io_error("Unable to inspect Bubblewrap denied path", error)),
        };
        if stats.is_dir() {
            argv.extend(["--perms", "000", "--tmpfs"].map(OsString::from));
            argv.push(deny.into());
            argv.extend([OsString::from("--remount-ro"), deny.into()]);
        } else {
            bind(&mut argv, "--ro-bind", Path::new("/dev/null"), deny);
        }
        masked.push(deny);
    }

    argv.extend(["--remount-ro", "/", "--chdir"].map(OsString::from));
    argv.push(policy.workspace_root.as_os_str().to_owned());
    let command = std::iter::once(OsString::from(command)).chain(args.iter().map(OsString::from));
    let (launcher, argv, resources) =
        with_filter(executable, argv, policy.network_access, command)?;
    let mut launch = SandboxLaunch::new(
        launcher,
        argv,
        policy.workspace_root.clone(),
        SandboxBackend::Bubblewrap,
    );
    launch.resources = resources;
    Ok(launch)
}

fn base_args(network: NetworkAccess) -> Vec<OsString> {
    let mut argv: Vec<_> = ISOLATION.iter().map(OsString::from).collect();
    argv.push(
        if network == NetworkAccess::Full {
            "--share-net"
        } else {
            "--unshare-net"
        }
        .into(),
    );
    argv
}

struct RuntimeMounts {
    roots: Vec<PathBuf>,
    argv: Vec<OsString>,
}

fn runtime_mounts() -> CoreResult<RuntimeMounts> {
    let mut roots = Vec::new();
    let mut argv = Vec::new();
    let mut aliases = Vec::new();
    for path in RUNTIME_PATHS {
        let target = canonical_sandbox_path(path, None)?;
        if !roots.contains(&target) {
            bind(&mut argv, "--ro-bind-try", &target, &target);
            roots.push(target.clone());
        }
        // Preserve usr-merge aliases without creating duplicate mounts that could bypass masks.
        if Path::new(path) != target {
            bind(&mut aliases, "--symlink", &target, Path::new(path));
        }
    }
    argv.extend(aliases);
    Ok(RuntimeMounts { roots, argv })
}

fn bind(argv: &mut Vec<OsString>, option: &str, source: &Path, destination: &Path) {
    argv.extend([option.into(), source.into(), destination.into()]);
}

fn with_filter(
    executable: &Path,
    mut args: Vec<OsString>,
    network: NetworkAccess,
    command: impl IntoIterator<Item = OsString>,
) -> CoreResult<(PathBuf, Vec<OsString>, Option<tempfile::TempDir>)> {
    if network == NetworkAccess::Full {
        args.push("--".into());
        args.extend(command);
        return Ok((executable.to_owned(), args, None));
    }
    let filter = network_filter(network)?;
    let directory = private_temp_directory("elo-bwrap-", &std::env::temp_dir())
        .map_err(|error| io_error("Unable to create Bubblewrap seccomp directory", error))?;
    let path = directory.path().join("seccomp");
    let mut file = tempfile::NamedTempFile::new_in(directory.path())
        .map_err(|error| io_error("Unable to create Bubblewrap seccomp filter", error))?;
    file.write_all(&filter)
        .map_err(|error| io_error("Unable to write Bubblewrap seccomp filter", error))?;
    file.persist(&path)
        .map_err(|error| io_error("Unable to install Bubblewrap seccomp filter", error.error))?;
    args.extend(["--seccomp", "3", "--"].map(OsString::from));
    args.extend(command);
    // The script is constant. The filter path, bwrap executable, and every command
    // argument are passed positionally. The shell opens FD 3 before exec.
    let mut shell_args = vec![
        "-c".into(),
        r#"filter=$1; shift; exec "$@" 3<"$filter""#.into(),
        "elo-bwrap".into(),
        path.into(),
        executable.into(),
    ];
    shell_args.extend(args);
    Ok(("/bin/sh".into(), shell_args, Some(directory)))
}

fn network_filter(network: NetworkAccess) -> CoreResult<Vec<u8>> {
    // Native Linux audit architecture and syscall numbers for the supported ABIs.
    let (arch, socket, socketpair) = match std::env::consts::ARCH {
        "x86_64" => (0xc000_003e, 41, 53),
        "aarch64" => (0xc000_00b7, 198, 199),
        _ => {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Restricted Bubblewrap networking requires x86_64 or aarch64",
            ));
        }
    };
    let load = |offset| (0x20, 0, 0, offset); // BPF_LD | BPF_W | BPF_ABS
    let eq = |value, yes, no| (0x15, yes, no, value);
    let ret = |value| (0x06, 0, 0, value);
    let deny = ret(0x0005_0001); // SECCOMP_RET_ERRNO | EPERM
    let allow = ret(0x7fff_0000);
    let loopback = network == NetworkAccess::Loopback;
    let mut instructions = vec![
        load(4),
        eq(arch, 1, 0),
        ret(0x8000_0000), // Kill foreign syscall ABIs.
        load(0),
        (0x35, 0, 1, 0x4000_0000),
        deny, // Reject x32 syscall numbers.
        eq(425, 0, 1),
        deny, // io_uring_setup can create sockets.
        eq(socketpair, 0, 4),
        load(16),
        eq(1, 0, 1),
        allow,
        deny, // AF_UNIX socketpairs for IPC.
        eq(socket, 0, if loopback { 5 } else { 1 }),
    ];
    if loopback {
        instructions.extend([load(16), eq(2, 2, 0), eq(10, 1, 0), deny, allow]); // AF_INET/AF_INET6.
    } else {
        instructions.push(deny);
    }
    instructions.push(allow);

    let mut bytes = Vec::with_capacity(instructions.len() * 8);
    for (code, yes, no, value) in instructions {
        bytes.extend(u16::to_ne_bytes(code));
        bytes.extend([yes, no]);
        bytes.extend(u32::to_ne_bytes(value));
    }
    Ok(bytes)
}

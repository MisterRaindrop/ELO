use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;

#[cfg(unix)]
use elo_core_infra::sandbox::BubblewrapSandbox;
use elo_core_infra::sandbox::{
    DEFAULT_DENIED_PATHS, DevContainerOptions, DevContainerSandbox, NetworkAccess, SandboxBackend,
    SandboxManager, SandboxMode, SandboxOptions, SandboxProfile, SeatbeltSandbox,
    canonical_sandbox_path, escape_sbpl_string, filter_sandbox_env, resolve_sandbox_profile,
};
use elo_protocol::error::ErrorCode;

fn profile(root: &Path) -> SandboxProfile {
    SandboxProfile {
        mode: SandboxMode::WorkspaceWrite,
        backend: None,
        required: None,
        workspace_root: root.to_str().unwrap().into(),
        additional_read_paths: vec![],
        additional_write_paths: vec![],
        deny_read_paths: vec![],
        network_access: None,
        env_allowlist: None,
    }
}

#[test]
fn resolution_uses_workspace_relative_paths_and_default_credential_denials() {
    let temp = tempfile::tempdir().unwrap();
    let mut input = profile(temp.path());
    input.additional_read_paths = vec!["future/file".into(), "./future/file".into()];
    input.additional_write_paths = vec!["~/.uncreated-elo-fixture/subdir".into()];
    let resolved = resolve_sandbox_profile(&input).unwrap();
    assert_eq!(
        resolved.additional_read_paths,
        [resolved.workspace_root.join("future/file")]
    );
    let home = canonical_sandbox_path("~", None).unwrap();
    assert_eq!(
        resolved.additional_write_paths,
        [home.join(".uncreated-elo-fixture/subdir")]
    );
    for path in DEFAULT_DENIED_PATHS {
        let expected = canonical_sandbox_path(path, None).unwrap();
        assert!(resolved.deny_read_paths.contains(&expected), "{path}");
    }
    assert_eq!(resolved.network_access, NetworkAccess::None);
}

#[test]
fn rejects_portable_root_grants_and_a_denied_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let mut input = profile(temp.path());
    for root in [
        "/",
        "/folder/..",
        "C:/",
        "C:/any/..",
        r"C:\",
        r"\\server\share\",
        r"\\?\UNC\server\share",
    ] {
        input.additional_read_paths = vec![root.into()];
        assert_eq!(
            resolve_sandbox_profile(&input).unwrap_err().code,
            ErrorCode::InvalidArgument,
            "{root}"
        );
    }
    input.additional_read_paths.clear();
    input.deny_read_paths.push(".".into());
    assert_eq!(
        resolve_sandbox_profile(&input).unwrap_err().code,
        ErrorCode::InvalidArgument
    );
    assert!(canonical_sandbox_path("a\nb", None).is_err());
}

#[cfg(unix)]
#[test]
fn resolves_missing_descendants_through_symlink_ancestors_and_blocks_root_aliases() {
    use std::os::unix::fs::symlink;

    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().join("project");
    let target = temp.path().join("target");
    fs::create_dir(&project).unwrap();
    fs::create_dir(&target).unwrap();
    symlink(&target, project.join("shortcut")).unwrap();
    symlink("/", project.join("root-alias")).unwrap();
    let mut input = profile(&project);
    input.additional_write_paths = vec!["shortcut/not-yet/child".into()];
    input.deny_read_paths = vec!["shortcut/credential".into()];
    let resolved = resolve_sandbox_profile(&input).unwrap();
    let target = target.canonicalize().unwrap();
    assert_eq!(
        resolved.additional_write_paths,
        [target.join("not-yet/child")]
    );
    assert!(
        resolved
            .deny_read_paths
            .contains(&target.join("credential"))
    );

    input.additional_read_paths = vec!["root-alias".into()];
    assert!(resolve_sandbox_profile(&input).is_err());
    input.additional_read_paths.clear();
    fs::remove_file(project.join("shortcut")).unwrap();
    symlink(target.join("missing-target"), project.join("shortcut")).unwrap();
    assert!(resolve_sandbox_profile(&input).is_err());
}

#[test]
fn seatbelt_emits_ordered_grants_and_denials_with_safe_string_literals() {
    assert_eq!(
        escape_sbpl_string("a \"quoted\" \\ path").unwrap(),
        r#""a \"quoted\" \\ path""#
    );
    assert!(escape_sbpl_string("bad\0").is_err());

    let temp = tempfile::tempdir().unwrap();
    let mut input = profile(temp.path());
    input.additional_write_paths.push("writable".into());
    input.deny_read_paths.push("writable/keys".into());
    input.network_access = Some(NetworkAccess::Loopback);
    let sbpl = SeatbeltSandbox::generate_profile(&input).unwrap();
    let policy = resolve_sandbox_profile(&input).unwrap();
    for path in [
        policy.workspace_root.join("writable"),
        policy.workspace_root.join("writable/keys"),
    ] {
        assert!(sbpl.contains(&format!(
            "(subpath {})",
            escape_sbpl_string(path.to_str().unwrap()).unwrap()
        )));
    }
    let write = sbpl.find("(allow file-write*").unwrap();
    let deny = sbpl.find("(deny file-read*").unwrap();
    assert!(write < deny);
    assert!(sbpl.contains(r#"(allow network-outbound (remote ip "localhost:*"))"#));
    assert!(sbpl.contains("(deny default)"));

    input.mode = SandboxMode::ReadOnly;
    input.network_access = Some(NetworkAccess::None);
    let sbpl = SeatbeltSandbox::generate_profile(&input).unwrap();
    assert!(!sbpl.contains("(allow file-write*"));
    assert!(sbpl.contains("(deny network* system-socket)"));
}

#[test]
fn seatbelt_wrap_keeps_private_tmpdir_until_launch_is_dropped() {
    let temp = tempfile::tempdir().unwrap();
    let mut input = profile(temp.path());
    input.env_allowlist = Some(vec!["TMPDIR".into()]);
    let launch = SeatbeltSandbox::wrap("echo", &["hello world".into()], &input).unwrap();
    let argv: Vec<_> = launch
        .args
        .iter()
        .map(|arg| arg.to_str().unwrap())
        .collect();
    let tmp = launch.temp_directory.as_ref().unwrap().to_owned();
    assert_eq!(launch.backend, SandboxBackend::Seatbelt);
    assert_eq!(launch.executable, PathBuf::from("/usr/bin/sandbox-exec"));
    assert_eq!(argv[0], "-p");
    assert_eq!(argv[2..], ["--", "echo", "hello world"]);
    assert!(argv[1].contains(&escape_sbpl_string(tmp.to_str().unwrap()).unwrap()));
    assert_eq!(launch.env["TMPDIR"], tmp.to_str().unwrap());
    assert!(tmp.is_dir());
    drop(launch);
    assert!(!tmp.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn bubblewrap_orders_mounts_masks_credentials_and_passes_seccomp_fd() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("repo");
    fs::create_dir_all(root.join("read-only")).unwrap();
    fs::create_dir_all(root.join("credentials")).unwrap();
    fs::write(root.join("secret-file"), "host file must survive").unwrap();
    let external = temp.path().join("read grant");
    fs::create_dir(&external).unwrap();
    let backend = temp.path().join("bwrap fixture");
    fs::write(
        &backend,
        r#"#!/bin/sh
[ "$(wc -c <&3)" -gt 40 ] || exit 2
for word; do last=$word; done
printf '%s' "$last"
"#,
    )
    .unwrap();
    fs::set_permissions(&backend, fs::Permissions::from_mode(0o700)).unwrap();

    let mut input = profile(&root);
    input.additional_read_paths = vec![external.to_str().unwrap().into(), "read-only".into()];
    input.deny_read_paths = vec!["credentials".into(), "secret-file".into()];
    input.network_access = Some(NetworkAccess::None);
    let launch =
        BubblewrapSandbox::wrap("echo", &["argv ' with spaces".into()], &input, &backend).unwrap();
    let args: Vec<_> = launch
        .args
        .iter()
        .map(|arg| arg.to_str().unwrap())
        .collect();
    assert!(args.contains(&"--unshare-net"));
    assert!(args.contains(&"--disable-userns"));
    assert!(!args.windows(3).any(|pair| pair == ["--ro-bind", "/", "/"]));
    assert_eq!(
        &args[args.len() - 5..],
        ["--seccomp", "3", "--", "echo", "argv ' with spaces"]
    );
    let root = root.canonicalize().unwrap();
    let root_text = root.to_str().unwrap();
    let parent = args
        .windows(3)
        .position(|args| args == ["--bind", root_text, root_text])
        .unwrap();
    let child = root.join("read-only");
    let child_text = child.to_str().unwrap();
    let child = args
        .windows(3)
        .position(|args| args == ["--bind", child_text, child_text])
        .unwrap();
    assert!(parent < child);
    let external = external.canonicalize().unwrap();
    let external = external.to_str().unwrap();
    assert!(
        args.windows(3)
            .any(|args| args == ["--ro-bind", external, external])
    );
    let credential = root.join("credentials");
    assert!(
        args.windows(4)
            .any(|args| args == ["--perms", "000", "--tmpfs", credential.to_str().unwrap()])
    );
    assert!(args.windows(3).any(|args| args
        == [
            "--ro-bind",
            "/dev/null",
            root.join("secret-file").to_str().unwrap()
        ]));
    assert_eq!(launch.env["TMPDIR"], "/tmp");
    let filter_path = PathBuf::from(args[3]);
    assert!(filter_path.is_file());
    let output = launch.run(None, Duration::from_secs(5)).await.unwrap();
    assert_eq!(
        output.exit_code,
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"argv ' with spaces");
    drop(launch);
    assert!(!filter_path.exists());
    assert_eq!(
        fs::read_to_string(root.join("secret-file")).unwrap(),
        "host file must survive"
    );

    input.mode = SandboxMode::ReadOnly;
    input.network_access = Some(NetworkAccess::Full);
    let launch = BubblewrapSandbox::wrap("true", &[], &input, &backend).unwrap();
    let args: Vec<_> = launch
        .args
        .iter()
        .map(|arg| arg.to_str().unwrap())
        .collect();
    assert_eq!(launch.executable, backend);
    assert!(args.contains(&"--share-net"));
    assert!(!args.contains(&"--seccomp"));
    assert!(
        args.windows(3)
            .any(|args| args == ["--ro-bind", root_text, root_text])
    );
}

#[test]
fn devcontainer_checks_jsonc_policy_and_preserves_container_exec_arguments() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir(temp.path().join(".devcontainer")).unwrap();
    let config = temp.path().join(".devcontainer/devcontainer.json");
    fs::write(
        &config,
        r#"{
        /* block comment */
        "name": "a // b with \"quotes\"",
        "image": "https://registry.example/org/image", // line comment
        "values": [1, 2,],
    }"#,
    )
    .unwrap();
    let mut input = profile(temp.path());
    input.network_access = Some(NetworkAccess::Full);
    let launch = DevContainerSandbox::wrap(
        "git",
        &["status".into()],
        &input,
        &DevContainerOptions::default(),
        None,
    )
    .unwrap();
    let args: Vec<_> = launch
        .args
        .iter()
        .map(|arg| arg.to_str().unwrap())
        .collect();
    assert_eq!(args[..2], ["exec", "--workspace-folder"]);
    assert_eq!(
        Path::new(args[4]),
        canonical_sandbox_path(config.to_str().unwrap(), None).unwrap()
    );
    assert_eq!(args[5..], ["--", "git", "status"]);

    let mut options = DevContainerOptions {
        container_id: Some("team_container-1".into()),
    };
    let launch = DevContainerSandbox::wrap("git", &[], &input, &options, None).unwrap();
    assert_eq!(launch.executable, PathBuf::from("docker"));
    assert_eq!(launch.args, ["exec", "-i", "team_container-1", "git"]);

    options.container_id = Some("--exploit-option".into());
    assert!(DevContainerSandbox::wrap("git", &[], &input, &options, None).is_err());
    input.required = Some(true);
    assert!(
        DevContainerSandbox::wrap("git", &[], &input, &DevContainerOptions::default(), None)
            .is_err()
    );
    fs::write(&config, "[1]").unwrap();
    assert!(DevContainerSandbox::find_config(temp.path().to_str().unwrap()).is_err());
}

#[cfg(unix)]
#[test]
fn devcontainer_rejects_a_configuration_symlink_outside_the_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("workspace");
    fs::create_dir(&root).unwrap();
    let config = temp.path().join("outside.json");
    fs::write(&config, "{}").unwrap();
    std::os::unix::fs::symlink(config, root.join(".devcontainer.json")).unwrap();
    assert!(DevContainerSandbox::find_config(root.to_str().unwrap()).is_err());
}

#[tokio::test]
async fn sandbox_manager_filters_environment_and_errors_when_required_backend_is_unavailable() {
    let env = BTreeMap::from([
        ("PATH".into(), "/bin".into()),
        ("PRIVATE_TOKEN".into(), "secret".into()),
    ]);
    let options = SandboxOptions {
        env: Some(env.clone()),
        ..SandboxOptions::default()
    };
    let allowlist = Some(vec!["PATH".into(), "ABSENT".into()]);
    assert_eq!(
        filter_sandbox_env(&env, allowlist.as_deref()),
        BTreeMap::from([("PATH".into(), "/bin".into())])
    );
    assert_eq!(filter_sandbox_env(&env, Some(&[])), BTreeMap::new());

    let temp = tempfile::tempdir().unwrap();
    let mut input = profile(temp.path());
    input.mode = SandboxMode::Off;
    input.env_allowlist = allowlist;
    let manager = SandboxManager::new();
    let launch = manager
        .wrap_command("/usr/bin/env", &[], &input, &options)
        .await
        .unwrap();
    assert_eq!(launch.backend, SandboxBackend::None);
    assert_eq!(launch.env, BTreeMap::from([("PATH".into(), "/bin".into())]));
    #[cfg(unix)]
    {
        let output = launch.run(None, Duration::from_secs(5)).await.unwrap();
        assert_eq!(output.exit_code, Some(0));
        assert_eq!(output.stdout, b"PATH=/bin\n");
    }
    input.required = Some(true);
    assert_eq!(
        manager
            .wrap_command("true", &[], &input, &options)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    input.mode = SandboxMode::ReadOnly;
    input.backend = Some(if cfg!(target_os = "macos") {
        SandboxBackend::Bubblewrap
    } else {
        SandboxBackend::Seatbelt
    });
    assert_eq!(
        manager
            .wrap_command("true", &[], &input, &options)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Unavailable
    );
}

#[tokio::test]
async fn auto_selection_agrees_with_the_host_probes() {
    let temp = tempfile::tempdir().unwrap();
    let mut input = profile(temp.path());
    input.mode = SandboxMode::ReadOnly;
    let manager = SandboxManager::new();
    let capabilities = manager
        .detect_capabilities(&DevContainerOptions::default())
        .await
        .unwrap();
    let launch = manager
        .wrap_command("/usr/bin/true", &[], &input, &SandboxOptions::default())
        .await
        .unwrap();
    assert_eq!(capabilities.platform, std::env::consts::OS);
    let expected = if capabilities.seatbelt {
        SandboxBackend::Seatbelt
    } else if capabilities.bubblewrap {
        SandboxBackend::Bubblewrap
    } else {
        SandboxBackend::None
    };
    assert_eq!(launch.backend, expected);
    assert_eq!(
        launch.fallback_reason.is_some(),
        expected == SandboxBackend::None
    );
}

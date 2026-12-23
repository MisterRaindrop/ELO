use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
    process::{Command, Stdio},
};

fn command(home: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_elo-uplink"));
    // Never invoke the test machine's systemctl, loginctl or use its HOME.
    cmd.env_clear()
        .env("HOME", home)
        .env("PATH", home.join("bin"));
    cmd
}

fn read(home: &Path, args: &[&str]) -> Value {
    let out = command(home).args(args).output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

fn registered(home: &Path) {
    let dir = home.join(".config/elo-uplink");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("config.json"),
        json!({"host_id":"host_1234567890abcdef",
        "space_id":"space","relay_url":"https://relay.test","ssh_loopback_port":2222})
        .to_string(),
    )
    .unwrap();
    fs::write(dir.join("identity.key"), STANDARD.encode([7; 32])).unwrap();
    fs::write(dir.join("host_secret"), "private").unwrap();
}

fn build_dir(binary: &[u8]) -> String {
    let sha256 = hex::encode(Sha256::digest(binary));
    format!("{}-{}", env!("CARGO_PKG_VERSION"), &sha256[..12])
}

fn candidate_dir() -> String {
    build_dir(&fs::read(env!("CARGO_BIN_EXE_elo-uplink")).unwrap())
}

#[test]
fn read_only_inspect_concurrent_cli_writers_and_idempotent_stdin_init() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    assert_eq!(read(home, &["inspect"])["installed"], false);
    assert!(!home.join(".config").exists());
    registered(home);
    let mut children = Vec::new();
    for i in 1..=12 {
        children.push(
            command(home)
                .arg("authorize")
                .arg(STANDARD.encode([i; 32]))
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        );
    }
    for child in children {
        assert!(child.wait_with_output().unwrap().status.success());
    }
    let mut child = command(home)
        .arg("init")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let input = json!({"space_id":"space","relay_url":"https://relay.test","ssh_loopback_port":22,
        "initial_client_pub":STANDARD.encode([1;32])});
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let reply: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(reply["ssh_loopback_port"], 2222);
    let report = read(home, &["inspect"]);
    assert_eq!(report["noise_pub_key"], reply["host_pub"]);
    assert_eq!(report["authorized_clients"], 12);
    let path = home.join(".config/elo-uplink/authorized_clients.json");
    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(
        read(home, &["revoke", &STANDARD.encode([1; 32])])["authorized"],
        false
    );
    assert_eq!(read(home, &["inspect"])["authorized_clients"], 11);
    assert_eq!(read(home, &["reset-identity"])["reset"], true);
    assert_eq!(read(home, &["inspect"])["host_id"], Value::Null);
}

#[test]
fn proxy_diagnostics_do_not_contaminate_stdout() {
    let tmp = tempfile::tempdir().unwrap();
    let result = command(tmp.path())
        .args(["proxy", "--host", "host_1234567890abcdef", "--socket"])
        .arg(tmp.path().join("missing.sock"))
        .args(["--deadline-ms", "50"])
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(result.stdout.is_empty());
    assert!(!result.stderr.is_empty());
}

#[test]
fn refuses_downgrade_and_does_not_run_install_commands() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    let root = home.join(".moshi/uplink");
    let newer = root.join("versions/99.0.0");
    fs::create_dir_all(&newer).unwrap();
    symlink(&newer, root.join("current")).unwrap();
    let out = command(home).args(["service", "install"]).output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("downgrade"));
    assert_eq!(fs::read_link(root.join("current")).unwrap(), newer);
    assert!(!home.join(".config/systemd").exists());
}

#[test]
fn service_install_checks_linger_and_promotes_only_ready_binary() {
    // An isolated stand-in for systemd publishes the same locked pidfile
    // and readiness record as serve. Never address the machine's own units.
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    let bin = home.join("bin");
    fs::create_dir(&bin).unwrap();
    let script = |name: &str, body: &str| {
        let path = bin.join(name);
        fs::write(&path, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    };
    script("id", "echo fake-user");
    script(
        "loginctl",
        r#"
case "$*" in
  "show-user fake-user -p Linger") if [ -f "$HOME/linger" ]; then echo Linger=yes; else echo Linger=no; fi ;;
  "enable-linger fake-user") echo yes > "$HOME/linger" ;;
  *) exit 1 ;;
esac"#,
    );
    script(
        "systemctl",
        r#"
if [ "$*" = "--user restart elo-uplink.service" ]; then
    if [ -e "$HOME/.moshi/uplink/current" ]; then exit 1; fi
    echo '{"pid":42,"boot_instance_id":"abc","state":"online"}' > "$HOME/.config/elo-uplink/status.json"
    printf 42 > "$HOME/.config/elo-uplink/serve.pid"
fi"#,
    );
    let state = home.join(".config/elo-uplink");
    let guard = fs::File::create(state.join(".serve.lock")).unwrap();
    guard.lock().unwrap();
    let out = command(home)
        .args(["service", "install"])
        .env("HTTPS_PROXY", "http://proxy.test:8080")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["persistence"], "systemd-linger");
    assert_eq!(report["running"], true);
    assert_eq!(report["installed_version"], env!("CARGO_PKG_VERSION"));
    assert!(home.join(".moshi/uplink/current/elo-uplink").is_file());
    assert!(
        fs::read_to_string(home.join(".config/systemd/user/elo-uplink.service"))
            .unwrap()
            .contains("/current/elo-uplink")
    );
    let env = state.join("service.env");
    assert_eq!(env.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    assert!(
        fs::read_to_string(env)
            .unwrap()
            .contains("HTTPS_PROXY=\"http://proxy.test:8080\"")
    );
}

fn systemctl(home: &Path, body: &str) {
    let bin = home.join("bin");
    fs::create_dir_all(&bin).unwrap();
    let path = bin.join("systemctl");
    fs::write(
        &path,
        format!("#!/bin/sh\nset -eu\necho \"$*\" >> \"$HOME/calls\"\n{body}\n"),
    )
    .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
}

#[test]
fn up_first_install_keeps_a_real_detached_process_until_down() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let state = home.join(".config/elo-uplink");
    registered(home);
    // No external DNS, certificates, proxy or listening socket required.
    fs::write(
        state.join("config.json"),
        json!({
            "host_id":"host_test","space_id":"space","relay_url":"http://127.0.0.1:1",
            "ssh_loopback_port":2222
        })
        .to_string(),
    )
    .unwrap();
    let tx = state.join("up_tx.json");
    fs::write(
        &tx,
        json!({
            "tx_id":"test","space_id":"space","relay_url":"http://127.0.0.1:1",
            "stage":"registered","token_hash":"a".repeat(64),"started_at":1234
        })
        .to_string(),
    )
    .unwrap();
    let keys = home.join(".ssh/authorized_keys");
    fs::create_dir(home.join(".ssh")).unwrap();
    let keep = "ssh-ed25519 AAAA personal\nssh-ed25519 AAAA elo-uplink:space2:123456789abc\n";
    fs::write(
        &keys,
        format!("{keep}ssh-ed25519 AAAA # elo-uplink:space:abcdef012345\n"),
    )
    .unwrap();

    let start = std::time::Instant::now();
    let result = command(home)
        .args(["up", "--ssh-port", "2022"])
        .output()
        .unwrap();
    let elapsed = start.elapsed();
    let live = read(home, &["service", "status"]);
    // Stop the child before assertions, including on failure paths.
    let down = read(home, &["down"]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(elapsed >= std::time::Duration::from_secs(15));
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["processState"], "running");
    assert_eq!(report["controlState"], "connecting");
    assert_eq!(report["ssh_loopback_port"], 2022);
    assert_eq!(live["running"], true);
    assert_eq!(live["persistence"], "ephemeral-nohup");
    assert_eq!(down["processState"], "stopped");
    assert_eq!(read(home, &["service", "status"])["running"], false);
    assert!(!state.join("serve.pid").exists());
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&tx).unwrap()).unwrap()["stage"],
        "started"
    );
    let current = home.join(".moshi/uplink/current/elo-uplink");
    let staged = home
        .join(".moshi/uplink/versions")
        .join(candidate_dir())
        .join("elo-uplink");
    assert!(String::from_utf8_lossy(&result.stderr).contains(&current.display().to_string()));
    assert_eq!(
        fs::read_link(home.join(".local/bin/elo-uplink")).unwrap(),
        current
    );
    assert_eq!(
        current.canonicalize().unwrap(),
        staged.canonicalize().unwrap()
    );
    assert_eq!(
        staged.metadata().unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(fs::read_to_string(&keys).unwrap().lines().count(), 3);
    for count in [1, 0] {
        assert_eq!(
            read(home, &["down", "--remove-ssh-keys"])["removedSshKeys"],
            count
        );
        assert_eq!(fs::read_to_string(&keys).unwrap(), keep);
    }
    assert_eq!(
        fs::read_to_string(state.join("host_secret")).unwrap(),
        "private"
    );
}

#[test]
fn first_up_failed_systemd_launch_stops_and_disables_without_publishing() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    systemctl(
        home,
        r#"
if [ "$*" = "--user restart elo-uplink.service" ]; then
    [ ! -e "$HOME/.moshi/uplink/current" ]
    [ ! -e "$HOME/.local/bin/elo-uplink" ]
    /bin/cat "$HOME/.config/systemd/user/elo-uplink.service" > "$HOME/attempt"
    exit 1
fi"#,
    );
    let out = command(home).arg("up").output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("cannot restart"));
    assert!(
        fs::read_to_string(home.join("attempt"))
            .unwrap()
            .contains(&format!("/versions/{}/elo-uplink\" serve", candidate_dir()))
    );
    let calls = fs::read_to_string(home.join("calls")).unwrap();
    assert!(calls.contains("--user enable elo-uplink.service"));
    assert!(calls.contains("--user stop elo-uplink.service\n--user disable elo-uplink.service"));
    assert!(!home.join(".moshi/uplink/current").is_symlink());
    assert!(!home.join(".local/bin/elo-uplink").is_symlink());
}

#[test]
fn service_install_failed_upgrade_restores_previous_program_and_environment() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    let root = home.join(".moshi/uplink");
    let old = root.join("versions/0.0.1");
    fs::create_dir_all(&old).unwrap();
    symlink(&old, root.join("current")).unwrap();
    let state = home.join(".config/elo-uplink");
    let guard = fs::File::create(state.join(".serve.lock")).unwrap();
    guard.lock().unwrap();
    let env = state.join("service.env");
    fs::write(&env, "OLD=1\n").unwrap();
    systemctl(
        home,
        r#"
if [ "$*" = "--user restart elo-uplink.service" ]; then
    case "$(/bin/cat "$HOME/.config/systemd/user/elo-uplink.service")" in
        *"/versions/0.0.1/elo-uplink"*) ;;
        *) exit 1 ;;
    esac
    echo '{"pid":44,"boot_instance_id":"restored","state":"online"}' > "$HOME/.config/elo-uplink/status.json"
    printf 44 > "$HOME/.config/elo-uplink/serve.pid"
fi"#,
    );
    let out = command(home).args(["service", "install"]).output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("restored previous version"));
    assert_eq!(fs::read_link(root.join("current")).unwrap(), old);
    assert_eq!(fs::read_to_string(&env).unwrap(), "OLD=1\n");
    assert!(
        !fs::read_to_string(home.join("calls"))
            .unwrap()
            .contains("disable")
    );
}

#[test]
fn same_version_failed_upgrade_restores_binary_environment_and_running_service() {
    let previous = b"old build";
    let candidate = candidate_dir();
    for (old_name, args, fail_after_ready) in [
        (env!("CARGO_PKG_VERSION").to_owned(), &["up"][..], false),
        (build_dir(previous), &["service", "install"][..], true),
        (candidate.clone(), &["up"][..], false),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        registered(home);
        let root = home.join(".moshi/uplink");
        let old = root.join("versions").join(&old_name);
        fs::create_dir_all(&old).unwrap();
        let original = home.join("original");
        if old_name == candidate {
            fs::copy(env!("CARGO_BIN_EXE_elo-uplink"), &original).unwrap();
        } else {
            fs::write(&original, previous).unwrap();
        }
        fs::set_permissions(&original, fs::Permissions::from_mode(0o700)).unwrap();
        fs::copy(&original, old.join("elo-uplink")).unwrap();
        symlink(&old, root.join("current")).unwrap();
        let state = home.join(".config/elo-uplink");
        let guard = fs::File::create(state.join(".serve.lock")).unwrap();
        guard.lock().unwrap();
        fs::write(state.join("serve.pid"), "42").unwrap();
        fs::write(
            state.join("status.json"),
            r#"{"pid":42,"boot_instance_id":"old","state":"online"}"#,
        )
        .unwrap();
        let env = state.join("service.env");
        fs::write(&env, "HTTPS_PROXY=\"old\"\n").unwrap();
        systemctl(
            home,
            r#"
if [ "$*" = "--user restart elo-uplink.service" ]; then
    state="$HOME/.config/elo-uplink"
    /usr/bin/cmp -s "$HOME/original" "$HOME/.moshi/uplink/current/elo-uplink"
    unit=$(/bin/cat "$HOME/.config/systemd/user/elo-uplink.service")
    case "$(/bin/cat "$state/service.env")" in
        'HTTPS_PROXY="new"')
            case "$unit" in *"/versions/$CANDIDATE/elo-uplink"*) ;; *) exit 1 ;; esac
            echo attempted > "$HOME/attempt"
            [ "$FAIL_AFTER_READY" = true ] || exit 1
            echo '{"pid":42,"boot_instance_id":"candidate","state":"online"}' > "$state/status.json" ;;
        'HTTPS_PROXY="old"')
            case "$unit" in *"/versions/$PREVIOUS/elo-uplink"*) ;; *) exit 1 ;; esac
            echo '{"pid":43,"boot_instance_id":"restored","state":"online"}' > "$state/status.json"
            printf 43 > "$state/serve.pid" ;;
        *) exit 1 ;;
    esac
elif [ "$*" = "--user daemon-reload" ] && [ "$FAIL_AFTER_READY" = true ] &&
     [ -e "$HOME/attempt" ] && [ ! -e "$HOME/reload-failed" ]; then
    echo failed > "$HOME/reload-failed"
    exit 1
fi"#,
        );
        let out = command(home)
            .args(args)
            .env("PREVIOUS", &old_name)
            .env("CANDIDATE", &candidate)
            .env("FAIL_AFTER_READY", fail_after_ready.to_string())
            .env("HTTPS_PROXY", "new")
            .output()
            .unwrap();
        let error = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success());
        assert!(error.contains("restored previous version"), "{error}");
        assert!(home.join("attempt").exists());
        assert_eq!(home.join("reload-failed").exists(), fail_after_ready);
        assert_eq!(fs::read_link(root.join("current")).unwrap(), old);
        assert_eq!(
            fs::read(old.join("elo-uplink")).unwrap(),
            fs::read(original).unwrap()
        );
        assert!(!root.join("previous").is_symlink());
        assert!(!home.join(".local/bin/elo-uplink").is_symlink());
        assert_eq!(fs::read_to_string(env).unwrap(), "HTTPS_PROXY=\"old\"\n");
        let status = read(home, &["service", "status"]);
        assert_eq!(status["process"]["boot_instance_id"], "restored");
        assert_eq!(status["process"]["state"], "online");
        assert_eq!(status["installed_version"], env!("CARGO_PKG_VERSION"));
    }
}

#[test]
fn up_cli_rejects_unsafe_or_missing_ticket_before_start() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    for args in [
        &["up"][..],
        &["up", "--force-reset"],
        &["up", "--ssh-port", "0"],
    ] {
        let out = command(home).args(args).output().unwrap();
        assert!(!out.status.success());
    }
    let mut input = json!({
        "v":1,"space_id":"spc_a","relay_url":"https://relay.test",
        "join_token":"ab".repeat(32),"attest_secret":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([17;32]),
        "initial_client_pub":STANDARD.encode([123;32]),"auto_ssh_key":true,
        "initial_ssh_pub":"ssh-ed25519 AAAA\nssh-ed25519 BBBB"
    });
    let rejected = |ticket: String, expected: &str| {
        let mut child = command(home)
            .args(["up", "--stdin"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(ticket.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success());
        assert!(out.stdout.is_empty());
        let error = String::from_utf8(out.stderr).unwrap();
        assert!(error.contains(expected), "{error}");
        assert!(!error.contains(&"ab".repeat(32)));
    };
    rejected(input.to_string(), "single-line SSH public key");
    assert!(!home.join(".config/elo-uplink/identity.key").exists());
    registered(home);
    input["auto_ssh_key"] = json!(false);
    input.as_object_mut().unwrap().remove("initial_ssh_pub");
    rejected(
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(input.to_string()),
        "--force-reset",
    );
    assert_eq!(
        fs::read_to_string(home.join(".config/elo-uplink/host_secret")).unwrap(),
        "private"
    );
    assert!(!home.join(".ssh").exists());
}

#[test]
fn first_up_disables_systemd_if_exec_fails_after_restart_returns_success() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    systemctl(
        home,
        r#"
case "$*" in
    "--user show elo-uplink.service -p ActiveState -p SubState")
        echo ActiveState=activating
        echo SubState=auto-restart ;;
esac"#,
    );
    let out = command(home).arg("up").output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("exited before becoming ready"));
    assert!(
        fs::read_to_string(home.join("calls"))
            .unwrap()
            .contains("--user disable elo-uplink.service")
    );
    assert!(!home.join(".moshi/uplink/current").is_symlink());
    assert!(!home.join(".local/bin/elo-uplink").is_symlink());
}

#[test]
fn up_restarts_online_service_and_down_disables_user_unit() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    systemctl(
        home,
        r#"
if [ "$*" = "--user restart elo-uplink.service" ]; then
    case "$(/bin/cat "$HOME/.config/systemd/user/elo-uplink.service")" in
        *"/versions/"*) ;;
        *) exit 1 ;;
    esac
    echo "{\"pid\":42,\"boot_instance_id\":\"$$\",\"state\":\"online\"}" > "$HOME/.config/elo-uplink/status.json"
    printf 42 > "$HOME/.config/elo-uplink/serve.pid"
fi"#,
    );
    let state = home.join(".config/elo-uplink");
    let guard = fs::File::create(state.join(".serve.lock")).unwrap();
    guard.lock().unwrap();
    let one = read(
        home,
        &["up", "--with-core", "--core-uds", "/run/mobile.sock"],
    );
    let two = read(home, &["up"]);
    let config: Value =
        serde_json::from_slice(&fs::read(state.join("config.json")).unwrap()).unwrap();
    assert_eq!(config["core_enabled"], true);
    assert_eq!(config["core_uds_path"], "/run/mobile.sock");
    assert_eq!(two["processState"], "running");
    assert_eq!(two["controlState"], "online");
    assert_ne!(
        one["process"]["boot_instance_id"],
        two["process"]["boot_instance_id"]
    );
    assert_eq!(one["host_pub"], two["host_pub"]);
    assert_eq!(two["ssh_loopback_port"], 2222);
    drop(guard);
    assert_eq!(read(home, &["down"])["processState"], "stopped");
    let calls = fs::read_to_string(home.join("calls")).unwrap();
    assert_eq!(
        calls.matches("--user restart elo-uplink.service").count(),
        2
    );
    assert!(calls.ends_with("--user stop elo-uplink.service\n--user disable elo-uplink.service\n"));
}

#[test]
fn up_rejects_overlong_core_socket_before_persisting_or_starting() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    let path = home.join(".config/elo-uplink/config.json");
    let original = fs::read(&path).unwrap();
    let out = command(home)
        .args([
            "up",
            "--with-core",
            "--core-uds",
            &format!("/{}", "x".repeat(107)),
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("107"));
    assert_eq!(fs::read(path).unwrap(), original);
    assert!(!home.join(".moshi/uplink").exists());
}

#[test]
fn anchor_owner_requires_stdin_validates_and_protects_the_pinned_root() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    let state = home.join(".config/elo-uplink");
    let path = state.join("config.json");
    let first = STANDARD.encode([7; 32]);
    let other = STANDARD.encode([8; 32]);
    let anchor = |space: &str, key: &str, epoch: u64, force: bool, ok: bool| {
        let mut cmd = command(home);
        cmd.args(["anchor-owner", "--stdin"]);
        if force {
            cmd.arg("--force");
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let input = json!({"space_id":space, "owner_pub":key, "root_epoch":epoch});
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.to_string().as_bytes())
            .unwrap();
        let before = fs::read(&path).unwrap();
        let out = child.wait_with_output().unwrap();
        assert_eq!(out.status.success(), ok, "{out:?}");
        if !ok {
            assert!(out.stdout.is_empty());
            assert_eq!(fs::read(&path).unwrap(), before);
            return;
        }
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap(),
            json!({"ok":true, "space_id":space, "owner_pub":key, "root_epoch":epoch})
        );
        let cfg: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(cfg["owner_pub"], key);
        assert_eq!(cfg["root_epoch"], epoch);
        assert_eq!(cfg["host_id"], "host_1234567890abcdef");
        assert_eq!(cfg["ssh_loopback_port"], 2222);
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    };
    assert!(
        !command(home)
            .arg("anchor-owner")
            .output()
            .unwrap()
            .status
            .success()
    );
    anchor("other", &first, 1, true, false);
    anchor("space", &STANDARD.encode([0; 31]), 1, true, false);
    anchor("space", &"01".repeat(32), 1, false, false);
    anchor("space", &first, 0, true, false);
    anchor("space", &first, 1, false, true);
    let cached = state.join("roster.json");
    fs::write(&cached, b"unchanged").unwrap();
    anchor("space", &first, 1, false, true);
    assert_eq!(fs::read(&cached).unwrap(), b"unchanged");
    anchor("space", &first, 2, false, true);
    assert!(!cached.exists());
    anchor("space", &first, 1, false, false);
    anchor("space", &other, 3, false, false);
    anchor("space", &other, 1, true, true);
    assert!(state.join(".lock").exists());
}

#[test]
fn down_removes_both_managed_formats_only_for_this_space() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    registered(home);
    fs::create_dir(home.join(".ssh")).unwrap();
    let path = home.join(".ssh/authorized_keys");
    let keep =
        "# BEGIN elo-uplink-roster:space2\nssh-ed25519 OTHER\n# END elo-uplink-roster:space2\n";
    fs::write(
        &path,
        format!(
            "{keep}ssh-ed25519 OLD elo-uplink:space:abcdef012345\n\
        # BEGIN elo-uplink-roster:space\nssh-ed25519 ONE\nssh-ed25519 TWO\n\
        # END elo-uplink-roster:space\nssh-ed25519 PERSONAL"
        ),
    )
    .unwrap();
    for count in [3, 0] {
        assert_eq!(
            read(home, &["down", "--remove-ssh-keys"])["removedSshKeys"],
            count
        );
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            format!("{keep}ssh-ed25519 PERSONAL")
        );
    }
}

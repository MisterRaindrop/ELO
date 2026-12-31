use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};

use elo_core_infra::runner::{
    CommandInvocation, ReplayStep, RunnerCall, RunnerResponse, serialize_remote_argv,
};
use elo_core_infra::{HostStore, LOCAL_HOST_ID, RecordingCommandRunner, RemoteCommandRunner};
use elo_protocol::error::{CoreError, ErrorCode};
use elo_protocol::traits::{CommandOutput, CommandRequest, RemoteCommandRunnerApi};

fn request(host_id: &str, executable: &str, args: &[&str]) -> CommandRequest {
    CommandRequest {
        host_id: host_id.into(),
        executable: executable.into(),
        args: args.iter().map(|arg| (*arg).into()).collect(),
        cwd: None,
        env: BTreeMap::new(),
        stdin: None,
        timeout_ms: None,
    }
}

fn local_runner(store: &std::path::Path) -> RemoteCommandRunner {
    RemoteCommandRunner::new(Arc::new(HostStore::new(store)))
}

#[test]
fn runner_child_fixture() {
    match std::env::var("ELO_INFRA_TEST_CHILD").as_deref() {
        Ok("echo") => {
            let mut input = Vec::new();
            std::io::stdin().read_to_end(&mut input).unwrap();
            std::io::stdout().write_all(&input).unwrap();
            std::io::stdout().flush().unwrap();
            eprintln!("{}", std::env::current_dir().unwrap().display());
            std::process::exit(7);
        }
        Ok("sleep") => {
            println!("started");
            std::thread::sleep(Duration::from_secs(15));
            std::process::exit(0);
        }
        _ => {}
    }
}

fn fixture_request(mode: &str) -> CommandRequest {
    let fixture = std::env::current_exe().unwrap();
    let mut request = request(
        LOCAL_HOST_ID,
        fixture.to_str().unwrap(),
        &["--exact", "runner_child_fixture", "--nocapture"],
    );
    request
        .env
        .insert("ELO_INFRA_TEST_CHILD".into(), mode.into());
    request
}

#[tokio::test]
async fn local_runner_preserves_cwd_environment_stdin_and_exit_status() {
    let temp = tempfile::tempdir().unwrap();
    let runner = local_runner(&temp.path().join("hosts.json"));
    let mut request = fixture_request("echo");
    let cwd = temp.path().canonicalize().unwrap();
    request.cwd = Some(cwd.to_str().unwrap().into());
    request.stdin = Some(vec![0, 0xff, b'x']);
    request.timeout_ms = Some(0);
    let output = runner.exec_command(request).await.unwrap();
    assert_eq!(output.exit_code, Some(7));
    assert!(!output.timed_out);
    assert!(output.stdout.ends_with(&[0, 0xff, b'x']));
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains(temp.path().file_name().unwrap().to_str().unwrap())
    );
}

#[tokio::test]
async fn timeout_stops_a_running_child_and_preserves_partial_output() {
    let runner = local_runner(std::path::Path::new("unused-fixture-host-store.json"));
    let mut request = fixture_request("sleep");
    request.timeout_ms = Some(650);
    let start = Instant::now();
    let output = runner.exec_command(request).await.unwrap();
    assert!(output.timed_out);
    assert_eq!(output.exit_code, None);
    assert!(String::from_utf8_lossy(&output.stdout).contains("started"));
    assert!(start.elapsed() < Duration::from_secs(4));
}

#[cfg(unix)]
#[tokio::test]
async fn timeout_handles_a_descendant_holding_the_pipes_after_parent_exit() {
    let temp = tempfile::tempdir().unwrap();
    let marker = temp.path().join("descendant-survived");
    let runner = local_runner(&temp.path().join("hosts.json"));
    let mut request = request(
        LOCAL_HOST_ID,
        "/bin/sh",
        &[
            "-c",
            r#"(printf ready; sleep 1; touch "$1") & exit 0"#,
            "elo",
            marker.to_str().unwrap(),
        ],
    );
    request.timeout_ms = Some(200);
    let output = runner.exec_command(request).await.unwrap();
    assert!(output.timed_out);
    assert_eq!(output.stdout, b"ready");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!marker.exists());
}

#[tokio::test]
async fn local_listing_is_sorted_filtered_limited_and_does_not_follow_links() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join("a")).unwrap();
    fs::write(root.join("a/child"), "nested").unwrap();
    fs::write(root.join("b"), "first level").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join("a"), root.join("c-link")).unwrap();

    let runner = local_runner(&root.join("hosts.json"));
    let dir = root.to_str().unwrap();
    let (limited, truncated) = runner
        .list_directory(LOCAL_HOST_ID, dir, true, None, Some(2))
        .await
        .unwrap();
    assert!(truncated);
    assert!(limited[0].is_dir);
    assert!(limited[1].path.ends_with('b'));

    let (filtered, truncated) = runner
        .list_directory(LOCAL_HOST_ID, dir, true, Some(i64::MAX), None)
        .await
        .unwrap();
    assert!(!truncated);
    assert_eq!(filtered.len(), 1);
    assert!(filtered[0].path.ends_with('a'));

    let (all, truncated) = runner
        .list_directory(LOCAL_HOST_ID, dir, true, None, Some(3))
        .await
        .unwrap();
    assert!(!truncated);
    assert_eq!(all.len(), 3);
    assert!(all[2].path.ends_with("child"));
    assert_eq!(all[2].size, 6);
    let chunk = runner
        .read_file_chunk(LOCAL_HOST_ID, &all[2].path, 0, 6)
        .await
        .unwrap();
    assert_eq!(all[2].size, chunk.size);
    assert_eq!(all[2].mtime_ms, chunk.mtime_ms);
    assert_eq!(all[2].inode, chunk.inode);
    assert_eq!(chunk.inode.is_some(), cfg!(unix));
}

#[tokio::test]
async fn chunking_keeps_utf8_scalars_whole_and_reports_byte_offsets() {
    let temp = tempfile::tempdir().unwrap();
    let runner = local_runner(&temp.path().join("hosts.json"));
    let file = temp.path().join("UTF-8");
    fs::write(&file, "ab🚀编cd").unwrap();
    let path = file.to_str().unwrap();
    for (offset, limit, text, consumed, eof) in [
        (0, 4, "ab", 2, false),
        (2, 1, "🚀", 4, false),
        (6, 4, "编c", 4, false),
        (10, 4, "d", 1, true),
        (u64::MAX, 4, "", 0, true),
    ] {
        let result = runner
            .read_file_chunk(LOCAL_HOST_ID, path, offset, limit)
            .await
            .unwrap();
        assert_eq!(
            (result.data.as_str(), result.bytes_read, result.eof),
            (text, consumed, eof)
        );
        assert_eq!(result.size, 11);
    }

    fs::write(&file, [0xff, 0xf0, 0x9f, 0x9a, 0x80, b'x']).unwrap();
    let first = runner
        .read_file_chunk(LOCAL_HOST_ID, path, 0, 4)
        .await
        .unwrap();
    assert_eq!(first.bytes_read, 1);
    assert_eq!(first.data, "�");
    assert_eq!(
        runner
            .read_file_chunk(LOCAL_HOST_ID, path, 1, 4)
            .await
            .unwrap()
            .data,
        "🚀"
    );
}

#[test]
fn quoting_preserves_empty_words_metacharacters_and_newlines() {
    assert_eq!(
        serialize_remote_argv(&[
            "echo".into(),
            "a'b".into(),
            "".into(),
            "a\n$(echo bad)".into()
        ]),
        "'echo' 'a'\"'\"'b' '' 'a\n$(echo bad)'"
    );
}

#[tokio::test]
async fn recorder_compares_invocations_without_spawning_and_replays_in_order() {
    let mut command = request("remote", "nonexistent command", &["", "a'b", "--flag"]);
    command.cwd = Some("/dir with spaces".into());
    let recorder = RecordingCommandRunner::new();
    assert_eq!(
        recorder
            .exec_command(command.clone())
            .await
            .unwrap()
            .exit_code,
        Some(0)
    );
    let expected = CommandInvocation {
        host_id: command.host_id.clone(),
        executable: command.executable.clone(),
        args: command.args.clone(),
        cwd: command.cwd.clone(),
    };
    assert_eq!(recorder.invocations(), [expected.clone()]);

    let steps = vec![
        ReplayStep {
            call: RunnerCall::Exec(expected.clone()),
            result: Ok(RunnerResponse::Command(CommandOutput {
                exit_code: Some(3),
                stdout: b"replay".to_vec(),
                stderr: vec![],
                timed_out: false,
            })),
        },
        ReplayStep {
            call: RunnerCall::ReadFileChunk {
                host_id: "remote".into(),
                path: "/none".into(),
                offset: 4,
                max_bytes: 9,
            },
            result: Err(CoreError::not_found("fixture file missing")),
        },
    ];
    let encoded = serde_json::to_value(steps).unwrap();
    assert_eq!(
        encoded[0]["call"],
        serde_json::json!({
            "method": "exec", "hostId": "remote", "executable": "nonexistent command",
            "args": ["", "a'b", "--flag"], "cwd": "/dir with spaces"
        })
    );
    let steps: Vec<ReplayStep> = serde_json::from_value(encoded).unwrap();
    let replay = RecordingCommandRunner::replay(steps);
    let mut wrong = command.clone();
    wrong.args.clear();
    assert_eq!(
        replay.exec_command(wrong).await.unwrap_err().code,
        ErrorCode::Conflict
    );
    assert_eq!(replay.remaining(), 2);
    let output = replay.exec_command(command).await.unwrap();
    assert_eq!(
        (output.exit_code, output.stdout),
        (Some(3), b"replay".to_vec())
    );
    assert_eq!(
        replay
            .read_file_chunk("remote", "/none", 4, 9)
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(replay.remaining(), 0);
    assert_eq!(replay.invocations().last(), Some(&expected));
}

#[cfg(unix)]
#[tokio::test]
async fn ssh_dispatch_quotes_positional_args_and_uses_credential_helper_and_mux() {
    use std::os::unix::fs::PermissionsExt;

    use async_trait::async_trait;
    use elo_protocol::error::CoreResult;
    use elo_protocol::traits::CredentialStoreApi;
    use serde_json::json;

    const SECRET: &str = "fixture $ secret ' value ☃\n";

    struct Credential;
    #[async_trait]
    impl CredentialStoreApi for Credential {
        async fn get_secret(&self, reference: &str) -> CoreResult<Option<String>> {
            assert_eq!(reference, "fixture:key");
            Ok(Some(SECRET.into()))
        }
        async fn set_secret(&self, _: &str, _: &str) -> CoreResult<()> {
            unreachable!()
        }
        async fn delete_secret(&self, _: &str) -> CoreResult<()> {
            unreachable!()
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("hosts.json");
    fs::write(&path, json!({"version": 1, "hosts": [{
        "id": "remote", "displayName": "Fake SSH", "address": "localhost", "sshPort": 2222, "username": "dev",
        "authKind": "password", "authRef": "fixture:key", "preferredTransport": "ssh",
        "createdAt": "2026-01-01", "updatedAt": "2026-01-01"
    }]}).to_string()).unwrap();
    let ssh = temp.path().join("fake-ssh");
    fs::write(temp.path().join("fake-ssh.expected"), SECRET).unwrap();
    fs::write(
        &ssh,
        r#"#!/bin/sh
set -eu
test "$1" = "-T"
test "$SSH_ASKPASS_REQUIRE" = "force"
test "${MOSHI_HUB_ASKPASS_SECRET+x}" != x
if /usr/bin/env | /usr/bin/grep -Fq -f "$0.expected"; then exit 71; fi
if printf '%s\n' "$@" | /usr/bin/grep -Fq -f "$0.expected"; then exit 72; fi
if /usr/bin/grep -Fq -f "$0.expected" "$SSH_ASKPASS"; then exit 73; fi
"$SSH_ASKPASS" 'Enter password:' > "$0.first"
"$SSH_ASKPASS" 'Enter jump password:' > "$0.second"
"$SSH_ASKPASS" 'Enter target password:' > "$0.third"
"$SSH_ASKPASS" 'Enter fourth password:' > "$0.fourth"
test ! -e "$MOSHI_EPHEMERAL_ASKPASS_SOCK"
if "$SSH_ASKPASS" 'Enter fifth password:' > "$0.fifth"; then
    test ! -s "$0.fifth"
fi
batch=0 control=0 destination=0
for word; do
    case "$word" in
        BatchMode=no) batch=1;;
        ControlPath=/*-%C) control=1;;
        dev@localhost) destination=1;;
    esac
    last=$word
done
test "$batch$control$destination" = "111"
exec /bin/sh -c "$last"
"#,
    )
    .unwrap();
    fs::set_permissions(&ssh, fs::Permissions::from_mode(0o700)).unwrap();
    let runner =
        RemoteCommandRunner::with_credentials(Arc::new(HostStore::new(path)), Arc::new(Credential))
            .with_ssh_executable(ssh);
    let dir = temp.path().join("repo's working tree");
    fs::create_dir(&dir).unwrap();
    let mut request = request(
        "remote",
        "/bin/sh",
        &[
            "-c",
            r#"test -f "./a'b" && printf '%s|%s' "$1" "$REMOTE_VALUE""#,
            "elo",
            "a;$(false) ' value",
        ],
    );
    fs::write(dir.join("a'b"), "").unwrap();
    request.cwd = Some(dir.to_str().unwrap().into());
    request
        .env
        .insert("REMOTE_VALUE".into(), "passed\nenv".into());
    let output = runner.exec_command(request).await.unwrap();
    assert_eq!(
        output.exit_code,
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"a;$(false) ' value|passed\nenv");
    for suffix in ["first", "second", "third", "fourth"] {
        assert_eq!(
            fs::read(temp.path().join(format!("fake-ssh.{suffix}"))).unwrap(),
            SECRET.as_bytes()
        );
    }
    assert!(
        fs::read(temp.path().join("fake-ssh.fifth"))
            .unwrap()
            .is_empty()
    );

    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
    {
        let file = dir.join("a'b");
        fs::write(&file, "a🚀b").unwrap();
        fs::create_dir(dir.join("sub")).unwrap();
        fs::write(dir.join("sub/next"), "nested").unwrap();
        std::os::unix::fs::symlink(&dir, dir.join("symlink-loop")).unwrap();

        let (list, truncated) = runner
            .list_directory("remote", dir.to_str().unwrap(), true, None, Some(2))
            .await
            .unwrap();
        assert!(truncated);
        assert_eq!(list.len(), 2);
        assert!(list[0].path.ends_with("a'b"));
        assert!(list[1].is_dir);
        let file = file.to_str().unwrap();
        let first = runner.read_file_chunk("remote", file, 0, 4).await.unwrap();
        let second = runner
            .read_file_chunk("remote", file, first.bytes_read, 5)
            .await
            .unwrap();
        assert_eq!(
            (first.data, first.bytes_read, first.eof),
            ("a".into(), 1, false)
        );
        assert_eq!(
            (second.data, second.bytes_read, second.eof),
            ("🚀b".into(), 5, true)
        );
    }
}

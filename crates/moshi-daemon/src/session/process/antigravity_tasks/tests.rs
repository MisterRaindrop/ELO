use super::*;
use crate::session::process::{InfoCache, Process};
use std::fs;
use std::io::{BufRead, BufReader};
use std::os::unix::{fs::symlink, process::CommandExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

const SESSION: &str = "11111111-1111-4111-8111-111111111111";
const OTHER: &str = "22222222-2222-4222-8222-222222222222";
const START: u64 = 1_704_067_200_000;
const NOW: u64 = START + 30_000;
const DATE: &str = "2024-01-01T00:00:00Z";

struct Fixture {
    _dir: tempfile::TempDir,
    scope: TerminalBrain,
    state: PathBuf,
    transcript: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        // Parallel native tests must not contend for the same per-terminal I/O slot.
        static NEXT_ID: AtomicU32 = AtomicU32::new(1);
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_owned();
        let scope = TerminalBrain {
            brain_root: home.join(".gemini/antigravity-cli/brain"),
            home,
            terminal_id: format!("d{:010x}", NEXT_ID.fetch_add(1, Ordering::Relaxed)),
            created_at: START - 60_000,
            hook_seq: Some(1),
        };
        let state = resume::state_path(&scope.home, &scope.terminal_id, "transcript").unwrap();
        let transcript = scope
            .brain_root
            .join(SESSION)
            .join(".system_generated/logs/transcript.jsonl");
        for path in [&state, &transcript] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
        }
        let f = Self {
            _dir: dir,
            scope,
            state,
            transcript,
        };
        f.set_meta(100);
        f.write(&start(9, "sleep 600", Value::Null));
        f
    }

    fn set_meta(&self, pid: u32) {
        let meta = json!({"panePid":pid, "agent":"antigravity",
            "payload":{"session_id":SESSION, "transcript_path":self.transcript}});
        fs::write(&self.state, meta.to_string()).unwrap();
    }

    fn write(&self, body: &str) {
        fs::write(&self.transcript, body).unwrap();
    }

    fn detect(&self, rows: &Rows) -> Vec<Value> {
        detect(
            rows,
            100,
            || read_tasks(&self.scope, 100, NOW),
            |_, parent| {
                assert_eq!(parent, 110);
                Some(START)
            },
        )
    }
}

fn tree(command: &str) -> Rows {
    [
        (100, 1, "-zsh"),
        (110, 100, "/opt/homebrew/bin/agy"),
        (120, 110, command),
    ]
    .into_iter()
    .map(|(pid, ppid, cmd)| {
        (
            pid,
            Process {
                ppid,
                command: cmd.into(),
            },
        )
    })
    .collect()
}

fn start(index: u64, command: &str, daemon: Value) -> String {
    let planner = json!({"step_index":index-2, "source":"MODEL", "type":"PLANNER_RESPONSE",
        "tool_calls":[{"name":"update_steps"},{"name":"run_command","args":{"CommandLine":command, "IsDaemon":daemon}}]});
    let task = json!({"step_index":index, "source":"MODEL", "type":"GENERIC", "status":"RUNNING", "created_at":DATE,
        "content":format!("Created At: {DATE}\nTool is running as a background task with task id: {SESSION}/task-{index}\nTask Description: token=privatevalue\nTask logs are available at: file:///private/log")});
    format!("{planner}\n{task}\n")
}

fn completion(sender: &str, result: &str) -> String {
    let message = json!({"step_index":20,"type":"SYSTEM_MESSAGE","source":"SYSTEM","content":format!(
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp={DATE} sender={sender}/task-9 priority=MESSAGE_PRIORITY_HIGH content=Task id \"{sender}/task-9\" {result}")});
    format!("{message}\n")
}

fn expected(pid: u32) -> Value {
    json!({"pid":pid, "agent":"antigravity", "command":"task-9"})
}

#[test]
fn only_idle_antigravity_can_request_brain_evidence() {
    let home = Path::new("/home/test");
    for (agent, state, enabled) in [
        ("antigravity", "idle", true),
        ("claude", "idle", false),
        ("codex", "idle", false),
        ("antigravity", "working", false),
        ("antigravity", "waiting_permission", false),
        ("antigravity", "ended", false),
    ] {
        let options = BTreeMap::from([
            ("@moshi_agent".into(), agent.into()),
            ("@moshi_state".into(), state.into()),
        ]);
        assert_eq!(
            TerminalBrain::from_options(home, "term", 1, &options).is_some(),
            enabled
        );
        assert!(TerminalBrain::from_options(home, "../term", 1, &options).is_none());
    }
}

#[test]
fn native_process_info_requires_a_live_child_and_only_returns_its_task_id() {
    let mut f = Fixture::new();
    f.scope.created_at = now_ms();
    // The stdin pipe keeps the parent alive. Closing it also cleans up the child on unwind.
    let mut parent = Command::new("/bin/bash").arg0("agy")
        .args(["--noprofile", "--norc", "-c",
            r#"/bin/sleep 15 & job=$!; echo "$job"; read -r done; kill "$job" 2>/dev/null; wait "$job" 2>/dev/null; exit 0"#])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut line = String::new();
    BufReader::new(parent.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let child = line.trim().parse::<u32>().unwrap();
    let root = parent.id();
    f.set_meta(root);
    f.write(&start(9, "sleep 15", json!(false)).replace(DATE, &crate::protocol::timestamp()));
    let cache = InfoCache::default();
    // bash's fork can precede the child's exec by a few ms.
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while native::process_name(child) != "sleep" && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let observed = cache.read(root, None, Some(&f.scope));
    let unscoped = cache.read(root, None, None);
    assert!(native::child_start_ms(child, 1).is_none());
    drop(parent.stdin.take());
    parent.wait().unwrap();
    assert_eq!(
        observed["nestedAgents"],
        json!([expected(child)]),
        "{observed}"
    );
    assert!(unscoped.get("nestedAgents").is_none());
    assert!(native::child_start_ms(child, root).is_none());
    assert!(
        cache
            .read(root, None, Some(&f.scope))
            .get("nestedAgents")
            .is_none()
    );
}

#[test]
fn accepts_plain_and_json_encoded_commands_with_exact_shell_or_npm_wrappers() {
    let f = Fixture::new();
    assert_eq!(f.detect(&tree("/bin/sleep 600")), [expected(120)]);
    f.write(&start(9, r#""npm run build""#, json!("false")));
    for cmd in [
        "npm run build",
        "/bin/zsh -lc 'npm run build'",
        "node /tools/npm-cli.js run build",
    ] {
        assert_eq!(f.detect(&tree(cmd)), [expected(120)], "{cmd}");
    }
    for cmd in [
        "npm run build:other",
        "echo npm run build",
        "sh -c npm run build && sleep 600",
    ] {
        assert!(f.detect(&tree(cmd)).is_empty());
    }
}

#[test]
fn accepts_only_the_bound_system_sender_for_completion_and_cancellation() {
    let f = Fixture::new();
    let rows = tree("sleep 600");
    let task = start(9, "sleep 600", json!(false));
    for end in [
        "finished with result:\nCommand exited with code 0.",
        "finished with result:\nCommand exited with code 1.",
        "was canceled with result:",
        "was cancelled.",
    ] {
        f.write(&(task.clone() + &completion(SESSION, end)));
        assert!(f.detect(&rows).is_empty(), "{end}");
    }
    for other in [
        completion(OTHER, "finished with result:"),
        completion(SESSION, "was canceled").replace(r#""SYSTEM""#, r#""MODEL""#),
        completion(SESSION, "was canceled").replacen(SESSION, OTHER, 1),
        completion(SESSION, "was canceled").replace("The following", "Quoted: The following"),
    ] {
        f.write(&(task.clone() + &other));
        assert_eq!(f.detect(&rows), [expected(120)]);
    }
}

#[test]
fn rejects_daemons_orphaned_records_stale_times_and_ambiguous_pid_matches() {
    let mut f = Fixture::new();
    let rows = tree("sleep 600");
    let task = start(9, "sleep 600", json!(false));
    for body in [
        start(9, "sleep 600", json!(true)),
        start(9, "sleep 600", json!("true")),
        task.clone() + &start(12, "sleep 600", json!(true)),
        task.clone() + &start(12, "sleep 600", json!(false)),
        task.replace(SESSION, OTHER),
        task.replace("RUNNING", "DONE"),
        task.replace("run_command", "other"),
        task.replace("Tool is running", "Quoted: Tool is running"),
        task.lines().nth(1).unwrap().to_owned(),
        task.clone() + r#"{"step_index":"#,
        task.replace(DATE, "2024-01-01T00:00:31Z"),
    ] {
        f.write(&body);
        assert!(f.detect(&rows).is_empty(), "{body}");
    }
    f.write(&task);
    for observed in [None, Some(START - 3001), Some(START + 3001)] {
        assert!(
            detect(
                &rows,
                100,
                || read_tasks(&f.scope, 100, NOW),
                |_, _| observed
            )
            .is_empty()
        );
    }
    assert!(
        read_tasks(&f.scope, 100, START + MAX_AGE_MS)
            .unwrap()
            .is_empty()
    );
    let mut duplicate = tree("sleep 600");
    duplicate.insert(
        121,
        Process {
            ppid: 110,
            command: "sleep 600".into(),
        },
    );
    assert!(f.detect(&duplicate).is_empty());
    f.scope.created_at = START + 1001;
    assert!(f.detect(&rows).is_empty());
}

#[test]
fn process_info_keeps_nested_cli_arguments_private_before_and_after_stop() {
    let f = Fixture::new();
    let cache = InfoCache::default();
    let rows = std::sync::Arc::new(tree("codex exec token=privatevalue /private/log"));
    for brain in [None, Some(&f.scope)] {
        *cache.snapshot.lock().unwrap() = Some((std::time::Instant::now(), rows.clone()));
        assert_eq!(
            cache.read(100, None, brain)["nestedAgents"],
            json!([{"pid":120,"agent":"codex","command":"codex"}])
        );
    }
}

#[test]
fn no_probe_without_a_single_eligible_parent_or_when_a_nested_agent_wins() {
    let probe = |rows: &Rows| {
        detect(
            rows,
            100,
            || panic!("unexpected disk read"),
            |_, _| unreachable!(),
        )
    };
    for cmd in [
        "node /tools/mcp-stdio",
        "node /opt/daemon-entry.js",
        "npx gemini-api-docs",
        "moshi-mcp-stdio",
        "node /tools/tool_mcp-stdio.js",
    ] {
        assert!(probe(&tree(cmd)).is_empty(), "{cmd}");
    }
    assert_eq!(
        probe(&tree("codex exec token=privatevalue /private/log")),
        [json!({"pid":120,"agent":"codex","command":"codex"})]
    );
    let mut rows = tree("sleep 600");
    rows.get_mut(&120).unwrap().ppid = 100;
    assert!(probe(&rows).is_empty());
    let mut rows = tree("sleep 600");
    rows.insert(
        130,
        Process {
            ppid: 100,
            command: "agy".into(),
        },
    );
    assert!(probe(&rows).is_empty());
    rows.insert(
        130,
        Process {
            ppid: 110,
            command: "node /opt/agent-router run codex".into(),
        },
    );
    rows.insert(
        140,
        Process {
            ppid: 130,
            command: "codex app-server --stdio".into(),
        },
    );
    assert_eq!(
        probe(&rows),
        [json!({"pid":140, "agent":"codex", "command":"codex app-server --stdio"})]
    );
}

#[test]
fn only_reads_the_bounded_tail_and_rejects_malformed_or_mismatched_state() {
    let f = Fixture::new();
    let rows = tree("sleep 600");
    let large = format!("{}\n", "x".repeat(TAIL_LIMIT + 50));
    let task = start(9, "sleep 600", json!(false));
    f.write(&(task.clone() + &large));
    assert!(f.detect(&rows).is_empty());
    f.write(&(large + &task));
    assert_eq!(f.detect(&rows), [expected(120)]);
    let original = fs::read_to_string(&f.state).unwrap();
    for state in [
        original.replace("antigravity\"", "claude\""),
        original.replacen(SESSION, OTHER, 1),
        original.replace("/logs/", "/logs/../logs/"),
        original.replace("/brain/", "/outside/"),
        original.clone() + &" ".repeat(META_LIMIT),
        "bad".into(),
    ] {
        fs::write(&f.state, state).unwrap();
        assert!(f.detect(&rows).is_empty());
    }
    f.set_meta(101);
    assert!(f.detect(&rows).is_empty());
    fs::remove_file(&f.state).unwrap();
    assert!(f.detect(&rows).is_empty());
}

#[test]
fn rejects_linked_state_transcript_intermediate_directories_and_hard_links() {
    let f = Fixture::new();
    let rows = tree("sleep 600");
    for path in [
        f.state.as_path(),
        f.state.parent().unwrap(),
        &f.transcript,
        f.transcript.parent().unwrap(),
        &f.scope.brain_root.join(SESSION),
        &f.scope.brain_root,
    ] {
        let outside = f.scope.home.join("outside");
        fs::rename(path, &outside).unwrap();
        symlink(&outside, path).unwrap();
        assert!(f.detect(&rows).is_empty(), "{}", path.display());
        fs::remove_file(path).unwrap();
        fs::rename(&outside, path).unwrap();
    }
    for path in [&f.state, &f.transcript] {
        let other = f.scope.home.join("other");
        fs::hard_link(path, &other).unwrap();
        assert!(f.detect(&rows).is_empty());
        fs::remove_file(other).unwrap();
    }
    assert_eq!(f.detect(&rows), [expected(120)]);
}

#[test]
fn camel_case_meta_prefers_compact_and_only_falls_back_on_missing_file() {
    let f = Fixture::new();
    let rows = tree("sleep 600");
    let full = f.transcript.with_file_name(FULL);
    let meta = json!({"panePid":100,"agent":"antigravity","payload":{
        "conversationId":SESSION,"rootConversationId":SESSION,"transcriptPath":full}});
    let write_meta = |value: &Value| fs::write(&f.state, value.to_string()).unwrap();
    write_meta(&meta);
    fs::write(&full, start(9, "sleep 600", json!(true))).unwrap();
    assert_eq!(f.detect(&rows), [expected(120)]);
    fs::remove_file(&f.transcript).unwrap();
    fs::write(&full, start(9, "sleep 600", Value::Null)).unwrap();
    assert_eq!(f.detect(&rows), [expected(120)]);
    for (key, value) in [
        ("session_id", OTHER),
        ("rootConversationId", OTHER),
        ("conversationId", "../escape"),
        ("transcript_path", "file:///bad"),
        ("transcriptPath", "/outside/transcript_full.jsonl"),
        (
            "transcriptPath",
            &full.to_str().unwrap().replace("/logs/", "/logs/./"),
        ),
    ] {
        let mut bad = meta.clone();
        bad["payload"][key] = json!(value);
        write_meta(&bad);
        assert!(f.detect(&rows).is_empty(), "{key}");
    }
    write_meta(&meta);
    symlink(&full, &f.transcript).unwrap();
    assert!(f.detect(&rows).is_empty());
    fs::remove_file(&f.transcript).unwrap();
    let outside = f.scope.home.join("other");
    fs::hard_link(&full, &outside).unwrap();
    assert!(f.detect(&rows).is_empty());
    fs::remove_file(&outside).unwrap();
    fs::rename(&full, &outside).unwrap();
    symlink(&outside, &full).unwrap();
    assert!(f.detect(&rows).is_empty());
}

#[test]
fn multiline_quoted_and_mcp_arguments_are_exact_and_never_disclosed() {
    let f = Fixture::new();
    let script = format!(
        "python3 - <<'PY'\n\tprint('token=privatevalue')\r\n#{}\nPY",
        "x".repeat(6000)
    );
    for command in [
        script.as_str(),
        "cargo test -p elo-connectors-mcp",
        "vitest run mcp.test.ts",
        "echo agent-router daemon-entry.js",
        r#""/usr/bin/foo" "bar""#,
        "cd ios && FOO=1 xcodebuild -destination 'generic/platform=iOS' 2>&1 | tail -n 50",
        "(cd ios && env FOO=1 xcodebuild) | tail -50",
    ] {
        for value in [command.to_owned(), json!(command).to_string()] {
            f.write(&start(9, &value, Value::Null));
            assert_eq!(
                f.detect(&tree(&format!("/bin/zsh -lc {command}"))),
                [expected(120)]
            );
            assert!(
                f.detect(&tree(&format!("bash -c {command} && true")))
                    .is_empty()
            );
        }
    }
    for invalid in [
        "\0",
        "\x1b",
        "\x7f",
        "\u{202e}",
        "\u{200b}",
        &"a".repeat(COMMAND_LIMIT),
    ] {
        let command = format!("sleep 600{invalid}");
        assert!(command_line(&json!(command)).is_none());
        assert!(task_commands(&command).is_none());
    }
    for cmd in [
        "agent-router list",
        "node /tools/agent-router config",
        "zsh -c 'node /tools/mcp-stdio'",
    ] {
        assert!(task_commands(cmd).is_none());
    }
}

#[test]
fn parallel_slots_survive_interleaved_events_and_async_wait_only_allows_earlier_starts() {
    let f = Fixture::new();
    let running = |index| {
        start(index, "ignored", Value::Null)
            .lines()
            .nth(1)
            .unwrap()
            .to_owned()
    };
    for wait in [json!("10000"), json!(10000)] {
        let planner = json!({"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[
            {"name":"call_mcp_tool"},
            {"name":"run_command","args":{"CommandLine":"sleep 100","IsDaemon":true}},
            {"name":"run_command","args":{"CommandLine":"sleep 600","IsDaemon":null,"WaitMsBeforeAsync":wait}},
            {"name":"run_command","args":{"CommandLine":"sleep 900","IsDaemon":"false"}}
        ]});
        let tool = json!({"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE"});
        let message = json!({"step_index":4,"source":"SYSTEM","type":"SYSTEM_MESSAGE"});
        let checkpoint = json!({"step_index":6,"source":"SYSTEM","type":"CHECKPOINT"});
        f.write(&format!(
            "{planner}\n{tool}\n{message}\n{}\n{checkpoint}\n{}\n{}\n",
            running(5),
            running(7),
            running(8)
        ));
        let mut rows = tree("sleep 600");
        for (pid, cmd) in [(121, "sleep 100"), (122, "sleep 900")] {
            rows.insert(
                pid,
                Process {
                    ppid: 110,
                    command: cmd.into(),
                },
            );
        }
        let tasks = detect(
            &rows,
            100,
            || read_tasks(&f.scope, 100, NOW),
            |pid, _| Some(if pid == 120 { START - 13_000 } else { START }),
        );
        assert_eq!(
            tasks,
            [
                json!({"pid":120,"agent":"antigravity","command":"task-7"}),
                json!({"pid":122,"agent":"antigravity","command":"task-8"})
            ]
        );
        for ms in [START - 13_001, START + 3001] {
            assert!(
                detect(
                    &tree("sleep 600"),
                    100,
                    || read_tasks(&f.scope, 100, NOW),
                    |_, _| Some(ms)
                )
                .is_empty()
            );
        }
    }
    let single = json!({"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[
        {"name":"run_command","args":{"CommandLine":"sleep 600"}}]});
    f.write(&format!("{single}\n{}\n", running(9)));
    assert_eq!(f.detect(&tree("sleep 600")), [expected(120)]);
    let mut ambiguous = single;
    ambiguous["tool_calls"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"run_command","args":{"CommandLine":"sleep 900","IsDaemon":"true"}}));
    f.write(&format!("{ambiguous}\n{}\n", running(9)));
    assert!(f.detect(&tree("sleep 600")).is_empty());
}

#[test]
fn backfills_large_outputs_with_a_hard_cap_and_keeps_completion_authoritative() {
    let f = Fixture::new();
    let rows = tree("sleep 600");
    let task = start(9, "sleep 600", Value::Null);
    let big = json!({"step_index":10,"type":"GENERIC","content":"x".repeat(TAIL_LIMIT+500)});
    f.write(&format!("{task}{big}\n"));
    assert_eq!(f.detect(&rows), [expected(120)]);
    f.write(&format!(
        "{task}{big}\n{}",
        completion(SESSION, "was cancelled.")
    ));
    assert!(f.detect(&rows).is_empty());
    f.write(&format!("{task}{big}\n{big}\n{big}\n{big}\n"));
    assert!(f.detect(&rows).is_empty());
}

#[test]
fn wrapper_and_aliased_argv0_keep_the_actual_agy_parent() {
    let f = Fixture::new();
    for launcher in [
        "sh /bin/agy",
        "node /pkg/antigravity-cli/dist/index.js",
        "npx -y antigravity-cli",
    ] {
        let mut rows = tree("sleep 600");
        rows.get_mut(&110).unwrap().command = launcher.into();
        assert_eq!(f.detect(&rows), [expected(120)]);
        rows.insert(
            115,
            Process {
                ppid: 110,
                command: "/path/to/agy".into(),
            },
        );
        rows.get_mut(&120).unwrap().ppid = 115;
        assert_eq!(
            detect(
                &rows,
                100,
                || read_tasks(&f.scope, 100, NOW),
                |_, p| (p == 115).then_some(START)
            ),
            [expected(120)]
        );
    }
}

#[test]
fn native_heredoc_matches_cli_metadata_and_drops_the_dot_on_exit() {
    let mut f = Fixture::new();
    f.scope.created_at = now_ms();
    let command = format!(
        ": <<'PY'\n\t# mcp token=private{}\nPY\necho ready\nread -r done",
        "x".repeat(5000)
    );
    // The child shell waits on our pipe. No user CLI, credentials or network are needed.
    let mut parent = Command::new("/bin/bash")
        .arg0("agy")
        .args([
            "--noprofile",
            "--norc",
            "-c",
            r#"exec 3<&0; /bin/bash -c "$1" <&3 & job=$!; echo "$job"; wait "$job""#,
            "agy",
            &command,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(parent.stdout.take().unwrap()).lines();
    let output = [
        lines.next().unwrap().unwrap(),
        lines.next().unwrap().unwrap(),
    ];
    assert!(output.iter().any(|s| s == "ready"));
    let pid = output.iter().find_map(|s| s.parse::<u32>().ok()).unwrap();
    let root = parent.id();
    let full = f.transcript.with_file_name(FULL);
    let meta = json!({"panePid": root,"agent":"antigravity","payload":{
        "conversationId": SESSION,"rootConversationId":SESSION,"transcriptPath":full}});
    fs::write(&f.state, meta.to_string()).unwrap();
    f.write(
        &start(9, &json!(command).to_string(), json!("false"))
            .replace(DATE, &crate::protocol::timestamp()),
    );
    let cache = InfoCache::default();
    let observed = cache.read(root, None, Some(&f.scope));
    drop(parent.stdin.take());
    parent.wait().unwrap();
    assert_eq!(observed["nestedAgents"], json!([expected(pid)]));
    assert!(
        cache
            .read(root, None, Some(&f.scope))
            .get("nestedAgents")
            .is_none()
    );
}

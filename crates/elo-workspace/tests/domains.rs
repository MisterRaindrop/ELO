use std::cmp::Ordering;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::RpcRequest;
use elo_protocol::traits::{
    CommandOutput, CommandRequest, CoreModule, RemoteCommandRunnerApi, RemoteEntry,
    RemoteReadResult,
};
use elo_workspace::cli_update::{
    CheckRequest, Cli, CliUpdater, Diagnostic, Installation, Platform, UpdateRequest,
    canonical_install_target, compare_versions, installation_lock_keys, parse_cli_version,
    plan_update, redact_failure,
};
use elo_workspace::search::{
    LocalSessionIndex, REMOTE_SEARCH_SCRIPT, Role, SearchAgent, SearchQuery, SearchRequest,
    SearchService, SearchSort, SessionDocument, SessionMessage, TranscriptRoot,
};
use elo_workspace::usage_stats::{
    Provider, UsageQuery, UsageRoot, UsageStats, aggregate_usage, parse_jsonl,
};
use elo_workspace::worktrees::{
    CheckoutState, CleanupGuard, CleanupRequest, OverviewRequest, RemoveRequest, ReuseRequest,
    WorktreeRegistry, parse_worktree_porcelain,
};
use elo_workspace::{
    CliUpdateModule, PYTHON_STDIN_BOOTSTRAP, SearchModule, UsageStatsModule, WorktreesModule,
};
use serde_json::{Value, json};

const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";
const OLD: &str = "1123456789abcdef0123456789abcdef01234567";
const COMMON: &str = "/repo/.git";
const LINKED: &str = "/workspace/linked";
const BRANCH: &str = "refs/heads/moshi/task";

struct Step {
    executable: String,
    args: Vec<String>,
    stdin: Option<Value>,
    answer: CoreResult<CommandOutput>,
}

#[derive(Default)]
struct Replay {
    commands: Mutex<HashMap<String, VecDeque<Step>>>,
    directories: Mutex<HashMap<String, Vec<RemoteEntry>>>,
    backlink: Mutex<Option<String>>,
}

impl Replay {
    fn push(
        &self,
        host: &str,
        executable: &str,
        args: &[&str],
        stdin: Option<Value>,
        answer: CoreResult<CommandOutput>,
    ) {
        self.commands
            .lock()
            .unwrap()
            .entry(host.into())
            .or_default()
            .push_back(Step {
                executable: executable.into(),
                args: args.iter().map(|arg| (*arg).into()).collect(),
                stdin,
                answer,
            });
    }

    fn git(&self, host: &str, args: &[&str], stdout: impl AsRef<[u8]>) {
        self.push(host, "git", args, None, Ok(output(0, stdout, b"")));
    }

    fn common(&self, host: &str, path: &str) {
        self.git(
            host,
            &[
                "-C",
                path,
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
            ],
            format!("{COMMON}\n"),
        );
    }

    fn registry(&self, host: &str, stdout: impl AsRef<[u8]>) {
        self.git(
            host,
            &[
                "--git-dir=/repo/.git",
                "worktree",
                "list",
                "--porcelain",
                "-z",
            ],
            stdout,
        );
    }

    fn ensure_empty(&self) {
        assert!(
            self.commands
                .lock()
                .unwrap()
                .values()
                .all(VecDeque::is_empty)
        );
    }
}

fn output(exit_code: i32, stdout: impl AsRef<[u8]>, stderr: impl AsRef<[u8]>) -> CommandOutput {
    CommandOutput {
        exit_code: Some(exit_code),
        stdout: stdout.as_ref().to_vec(),
        stderr: stderr.as_ref().to_vec(),
        timed_out: false,
    }
}

#[async_trait]
impl RemoteCommandRunnerApi for Replay {
    async fn exec_command(&self, req: CommandRequest) -> CoreResult<CommandOutput> {
        let step = self
            .commands
            .lock()
            .unwrap()
            .get_mut(&req.host_id)
            .and_then(VecDeque::pop_front)
            .unwrap_or_else(|| panic!("unexpected command on {}: {}", req.host_id, req.executable));
        assert_eq!(req.executable, step.executable);
        assert_eq!(req.args, step.args);
        assert!(req.timeout_ms.is_some());
        assert!(req.cwd.is_none());
        assert_eq!(
            req.stdin
                .map(|bytes| serde_json::from_slice::<Value>(&bytes).unwrap()),
            step.stdin
        );
        step.answer
    }

    async fn list_directory(
        &self,
        _: &str,
        path: &str,
        recursive: bool,
        _: Option<i64>,
        _: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        assert!(!recursive);
        let paths = self.directories.lock().unwrap();
        Ok((
            paths
                .get(path)
                .unwrap_or_else(|| panic!("unexpected directory: {path}"))
                .clone(),
            false,
        ))
    }

    async fn read_file_chunk(
        &self,
        _: &str,
        path: &str,
        offset: u64,
        _: usize,
    ) -> CoreResult<RemoteReadResult> {
        assert_eq!(path, "/repo/.git/worktrees/linked/gitdir");
        assert_eq!(offset, 0);
        let data = self
            .backlink
            .lock()
            .unwrap()
            .clone()
            .expect("expected read");
        Ok(RemoteReadResult {
            size: data.len() as u64,
            bytes_read: data.len() as u64,
            data,
            mtime_ms: 0,
            inode: None,
            eof: true,
        })
    }
}

fn main_tree(branch: &str) -> String {
    format!("worktree /repo\0HEAD {HEAD}\0branch {branch}\0\0")
}

fn linked_tree(path: &str, head: &str, extra: &str) -> String {
    format!("worktree {path}\0HEAD {head}\0branch {BRANCH}\0{extra}\0")
}

#[test]
fn porcelain_handles_nul_quoted_windows_bare_and_detached() {
    let input = format!(
        "worktree /repo.git\0bare\0\0worktree /tmp/with\nnewline\0HEAD {HEAD}\0detached\0locked line 1\nline 2\0\0"
    );
    let rows = parse_worktree_porcelain(input).unwrap();
    assert!(rows[0].bare && rows[0].main);
    assert!(rows[1].detached && rows[1].locked);
    assert_eq!(rows[1].path, "/tmp/with\nnewline");
    assert_eq!(rows[1].lock_reason.as_deref(), Some("line 1\nline 2"));
    let input = format!(
        "worktree C:/Main\r\nHEAD {HEAD}\r\nbranch refs/heads/main\r\n\r\nworktree \"C:/t\\303\\251\"\r\nHEAD {HEAD}\r\ndetached\r\nprunable gitdir missing\r\n\r\n"
    );
    let rows = parse_worktree_porcelain(input).unwrap();
    assert_eq!(rows[1].path, "C:/té");
    assert_eq!(rows[1].prune_reason.as_deref(), Some("gitdir missing"));
    for bad in [
        "",
        "worktree /no-head\n\n",
        "worktree /repo\0bare\0worktree /other\0",
        "worktree /a\0bare\0\0worktree /a\0bare\0\0",
    ] {
        assert_eq!(
            parse_worktree_porcelain(bad).unwrap_err().code,
            ErrorCode::ProtocolError
        );
    }
}

fn reuse() -> ReuseRequest {
    ReuseRequest {
        host_id: "ssh".into(),
        repository: "/repo".into(),
        path: LINKED.into(),
        branch: "moshi/task".into(),
    }
}

#[tokio::test]
async fn reuse_fails_closed_for_registry_errors_and_branch_conflicts() {
    let replay = Arc::new(Replay::default());
    let registry = WorktreeRegistry::new(replay.clone());
    for rows in [
        main_tree(BRANCH) + &linked_tree(LINKED, HEAD, ""),
        main_tree("refs/heads/main")
            + &linked_tree(LINKED, HEAD, "")
            + &linked_tree("/workspace/duplicate", HEAD, ""),
        main_tree("refs/heads/main") + &linked_tree(LINKED, HEAD, "prunable gitdir missing\0"),
        main_tree("refs/heads/main")
            + &linked_tree("/workspace/elsewhere", HEAD, "locked offline\0"),
    ] {
        replay.common("ssh", "/repo");
        replay.registry("ssh", rows);
        assert_eq!(
            registry.reuse(reuse()).await.unwrap_err().code,
            ErrorCode::Conflict
        );
    }
    replay.common("ssh", "/repo");
    replay.push(
        "ssh",
        "git",
        &[
            "--git-dir=/repo/.git",
            "worktree",
            "list",
            "--porcelain",
            "-z",
        ],
        None,
        Ok(output(128, b"", b"registry failed")),
    );
    assert_eq!(
        registry.reuse(reuse()).await.unwrap_err().code,
        ErrorCode::IoError
    );
    replay.ensure_empty();
}

#[tokio::test]
async fn reuse_checks_admin_backlink_and_supports_older_git() {
    let replay = Arc::new(Replay::default());
    let registry = WorktreeRegistry::new(replay.clone());
    for backlink in [
        "/workspace/copied/.git\n",
        "../../../../workspace/linked/.git\n",
        "/workspace/linked/.git\n",
    ] {
        replay.common("ssh", "/repo");
        replay.push(
            "ssh",
            "git",
            &[
                "--git-dir=/repo/.git",
                "worktree",
                "list",
                "--porcelain",
                "-z",
            ],
            None,
            Ok(output(129, b"", b"error: unknown switch `z'")),
        );
        replay.git(
            "ssh",
            &["--git-dir=/repo/.git", "worktree", "list", "--porcelain"],
            (main_tree("refs/heads/main") + &linked_tree(LINKED, HEAD, "")).replace('\0', "\n"),
        );
        replay.git(
            "ssh",
            &[
                "-C",
                LINKED,
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
            ],
            format!("{LINKED}\n"),
        );
        replay.common("ssh", LINKED);
        replay.git(
            "ssh",
            &[
                "-C",
                LINKED,
                "rev-parse",
                "--path-format=absolute",
                "--absolute-git-dir",
            ],
            b"/repo/.git/worktrees/linked\n",
        );
        *replay.backlink.lock().unwrap() = Some(backlink.into());
        if backlink.contains("/linked/") {
            replay.git(
                "ssh",
                &["-C", LINKED, "symbolic-ref", "--quiet", "HEAD"],
                format!("{BRANCH}\n"),
            );
            assert_eq!(registry.reuse(reuse()).await.unwrap().path, LINKED);
        } else {
            assert_eq!(
                registry.reuse(reuse()).await.unwrap_err().code,
                ErrorCode::Conflict
            );
        }
    }
    replay.ensure_empty();
}

#[tokio::test]
async fn overview_deduplicates_repositories_and_reads_branch_status() {
    let replay = Arc::new(Replay::default());
    replay.git(
        "ssh",
        &["-C", "/repo/subdir", "rev-parse", "--show-toplevel"],
        b"/repo\n",
    );
    replay.common("ssh", "/repo");
    replay.registry(
        "ssh",
        main_tree("refs/heads/main") + &linked_tree(LINKED, HEAD, ""),
    );
    for path in ["/repo", LINKED] {
        replay.git(
            "ssh",
            &[
                "-C",
                path,
                "status",
                "--porcelain=v2",
                "--branch",
                "-z",
                "--untracked-files=normal",
                "--ignore-submodules=dirty",
            ],
            b"# branch.upstream origin/main\0# branch.ab +4 -2\0? tmp\0",
        );
    }
    let overview = WorktreeRegistry::new(replay.clone())
        .overview(OverviewRequest {
            host_id: "ssh".into(),
            directories: vec!["/repo/subdir".into(), "/repo/subdir".into()],
            shown_worktrees: vec![LINKED.into()],
        })
        .await
        .unwrap();
    assert_eq!(overview[0].directories["/repo/subdir"], "/repo");
    assert_eq!(overview[0].worktrees.len(), 2);
    let linked = &overview[0].status[LINKED];
    assert_eq!(
        (linked.dirty, linked.ahead, linked.behind),
        (true, Some(4), Some(2))
    );
    replay.ensure_empty();
}

struct Guard {
    ended: AtomicBool,
    bind_during_end: bool,
}

#[async_trait]
impl CleanupGuard for Guard {
    async fn prepare_sessions(&self, _: &str, _: &str, end: bool) -> CoreResult<()> {
        assert!(end);
        self.ended.store(true, AtomicOrdering::SeqCst);
        Ok(())
    }
    async fn ensure_unreferenced(&self, _: &str, _: &str) -> CoreResult<()> {
        if self.bind_during_end && self.ended.load(AtomicOrdering::SeqCst) {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "A Bot bound the worktree",
            ));
        }
        Ok(())
    }
}

fn cleanup() -> CleanupRequest {
    CleanupRequest {
        host_id: "ssh".into(),
        repository: "/repo".into(),
        path: LINKED.into(),
    }
}

fn stale_inspection(replay: &Replay, head: &str) {
    replay.registry(
        "ssh",
        main_tree("refs/heads/main") + &linked_tree(LINKED, head, "prunable gitdir missing\0"),
    );
    replay.git(
        "ssh",
        &[
            "--git-dir=/repo/.git",
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "--contains",
            head,
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
        format!("{BRANCH}\n"),
    );
}

#[tokio::test]
async fn cleanup_replays_stale_empty_and_rechecks_bots_and_head_after_sessions_end() {
    for (changed_head, bind_during_end) in [(true, false), (false, true), (false, false)] {
        let replay = Arc::new(Replay::default());
        replay.directories.lock().unwrap().extend([
            (
                "/workspace".into(),
                vec![RemoteEntry {
                    path: LINKED.into(),
                    size: 0,
                    mtime_ms: 0,
                    inode: None,
                    is_dir: true,
                }],
            ),
            (LINKED.into(), vec![]),
        ]);
        let guard = Arc::new(Guard {
            ended: AtomicBool::new(false),
            bind_during_end,
        });
        let registry = WorktreeRegistry::new(replay.clone()).with_cleanup_guard(guard.clone());
        replay.common("ssh", "/repo");
        stale_inspection(&replay, HEAD);
        let planned = registry.plan_cleanup(&cleanup()).await.unwrap();
        assert_eq!(planned.state, CheckoutState::StaleEmpty);
        replay.common("ssh", "/repo");
        stale_inspection(&replay, HEAD);
        stale_inspection(&replay, if changed_head { OLD } else { HEAD });
        if !changed_head && !bind_during_end {
            replay.push(
                "ssh",
                "python3",
                &[
                    "-I",
                    "-B",
                    "-c",
                    "import os,sys; p=sys.argv[1]; os._exit(1) if os.path.normcase(os.path.realpath(p)) != os.path.normcase(os.path.normpath(p)) else os.rmdir(p)",
                    LINKED,
                ],
                None,
                Ok(output(0, b"", b"")),
            );
            replay.git(
                "ssh",
                &["--git-dir=/repo/.git", "worktree", "remove", "--", LINKED],
                b"",
            );
            replay.registry("ssh", main_tree("refs/heads/main"));
        }
        let result = registry
            .remove(RemoveRequest {
                target: cleanup(),
                token: planned.token,
                end_sessions: true,
            })
            .await;
        assert!(guard.ended.load(AtomicOrdering::SeqCst));
        if changed_head || bind_during_end {
            assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
        } else {
            assert_eq!(result.unwrap().state, CheckoutState::StaleEmpty);
        }
        replay.ensure_empty();
    }
}

#[test]
fn all_cli_versions_and_update_plans_follow_installation_channels() {
    let samples = [
        "2.1.4 (Claude Code)",
        "codex-cli 0.130.0",
        "opencode 1.9.12",
        "opencode2 v2.5.0",
        "\x1b[32m0.41.0-preview.2\x1b[0m",
        "2026.03.11-abc1234",
        "kimi, version 2.3.4",
        "0.20.6",
        "GitHub Copilot CLI 1.2.3",
        "grok v0.33.22+build.7",
        "codebuddy-code 3.0.5",
    ];
    let expected = [
        "2.1.4",
        "0.130.0",
        "1.9.12",
        "2.5.0",
        "0.41.0-preview.2",
        "2026.03.11",
        "2.3.4",
        "0.20.6",
        "1.2.3",
        "0.33.22+build.7",
        "3.0.5",
    ];
    for ((cli, output_text), version) in Cli::ALL.into_iter().zip(samples).zip(expected) {
        assert_eq!(
            parse_cli_version(cli, output_text).as_deref(),
            Some(version)
        );
        assert_eq!(compare_versions(version, "9999.0.0"), Some(Ordering::Less));
        let program_path = format!("/usr/local/bin/{}", cli.executable());
        let installation = Installation {
            platform: Platform::Unix,
            program_path: program_path.clone(),
            real_path: program_path,
            installed_version: version.into(),
        };
        let plan = plan_update(cli, &installation, Some("9999.0.0")).unwrap();
        assert_eq!(plan.update_available, Some(true));
        assert_eq!(plan.runnable, cli != Cli::Gemini);
        assert!(!plan.command.is_empty());
    }
    assert_eq!(
        compare_versions("1.2.3-rc.10", "1.2.3-rc.2"),
        Some(Ordering::Greater)
    );
    assert_eq!(
        compare_versions("1.2.3+different", "1.2.3"),
        Some(Ordering::Equal)
    );
    assert_eq!(
        compare_versions("2026.03.11", "2026.3.10"),
        Some(Ordering::Greater)
    );
    assert_eq!(
        parse_cli_version(Cli::Codex, "v01.2.3 2.0.0-rc.01 x1.2.3"),
        None
    );
}

fn codex_install() -> Installation {
    Installation {
        platform: Platform::Unix,
        program_path: "/opt/homebrew/bin/codex".into(),
        real_path: "/opt/homebrew/Caskroom/codex/0.130.0/codex".into(),
        installed_version: "0.130.0".into(),
    }
}

#[test]
fn alias_locks_share_package_and_installer_families_and_diagnostics_redact() {
    let first = Installation {
        platform: Platform::Unix,
        program_path: "/nvm/bin/opencode".into(),
        real_path: "/nvm/lib/node_modules/@opencode/cli/bin/opencode.js".into(),
        installed_version: "2.1.0".into(),
    };
    let second = Installation {
        program_path: "/nvm/bin/opencode2".into(),
        real_path: "/nvm/lib/node_modules/@opencode/cli/bin/opencode2.js".into(),
        ..first.clone()
    };
    assert_eq!(
        canonical_install_target(&first),
        canonical_install_target(&second)
    );
    assert_eq!(
        installation_lock_keys(Cli::Opencode, &first),
        installation_lock_keys(Cli::Opencode2, &second)
    );
    let other = Installation {
        real_path: "/other/opencode2".into(),
        ..second
    };
    let first_keys = installation_lock_keys(Cli::Opencode, &first);
    assert!(
        installation_lock_keys(Cli::Opencode2, &other)
            .iter()
            .any(|key| first_keys.contains(key))
    );
    let diagnostic =
        redact_failure(b"EACCES npm_token='secret' https://my-login:my-password@proxy; opaque123");
    assert_eq!(diagnostic, Diagnostic::PermissionDenied);
    let rendered = format!(
        "{} {}",
        serde_json::to_string(&diagnostic).unwrap(),
        diagnostic.summary()
    );
    for secret in ["secret", "my-login", "my-password", "opaque123"] {
        assert!(!rendered.contains(secret));
    }
    let mut old = codex_install();
    old.installed_version = "0.121.0".into();
    assert_eq!(
        plan_update(Cli::Codex, &old, None).unwrap().command,
        ["brew", "upgrade", "--cask", "codex"]
    );
}

#[tokio::test]
async fn update_checks_identity_and_passes_supervisor_fixed_argv_and_keys() {
    let replay = Arc::new(Replay::default());
    let updater = CliUpdater::new(replay.clone());
    let install = codex_install();
    let probe = json!({"op":"probe", "program":"codex"});
    let before = json!({"v":1,"ok":true,"installation":install});
    let push = |request: Value, reply: Value| {
        let replay_script = include_str!("../src/cli_update_supervisor.py");
        replay.push(
            "ssh-alias",
            "python3",
            &["-I", "-B", "-c", PYTHON_STDIN_BOOTSTRAP],
            Some(json!({"script": replay_script, "request": request})),
            Ok(output(0, reply.to_string(), b"npm_token=my-super-secret")),
        );
    };
    push(probe.clone(), before.clone());
    let plan = updater
        .check(CheckRequest {
            host_id: "ssh-alias".into(),
            cli: Cli::Codex,
            latest_version: Some("0.140.0".into()),
        })
        .await
        .unwrap();
    push(probe.clone(), before.clone());
    let result = updater
        .update(UpdateRequest {
            host_id: "ssh-alias".into(),
            cli: Cli::Codex,
            install_id: "stale".into(),
            latest_version: "0.140.0".into(),
        })
        .await
        .unwrap();
    assert_eq!(result.diagnostic, Some(Diagnostic::InstallChanged));
    push(probe, before);
    let mut after = install.clone();
    after.installed_version = "0.140.0".into();
    push(
        json!({"op":"update", "program":"codex", "installation":install, "args":["update"],
        "lockKeys": installation_lock_keys(Cli::Codex, &install)}),
        json!({"v":1,"ok":true,"installation":after}),
    );
    let result = updater
        .update(UpdateRequest {
            host_id: "ssh-alias".into(),
            cli: Cli::Codex,
            install_id: plan.install_id,
            latest_version: "0.140.0".into(),
        })
        .await
        .unwrap();
    assert!(result.ok);
    assert_eq!(result.installed_version.as_deref(), Some("0.140.0"));
    replay.ensure_empty();
}

fn document(
    id: &str,
    path: &str,
    agent: SearchAgent,
    updated: i64,
    messages: &[(Role, &str)],
) -> SessionDocument {
    SessionDocument {
        agent,
        session_id: id.into(),
        path: path.into(),
        cwd: None,
        title: "Test thread".into(),
        created: Some(updated - 1),
        updated: Some(updated),
        messages: messages
            .iter()
            .map(|(role, message)| SessionMessage {
                role: *role,
                text: (*message).into(),
                at: Some(updated),
            })
            .collect(),
    }
}

#[test]
fn fts5_supports_trigram_phrases_short_terms_filters_and_indexes_replacements() {
    let mut index = LocalSessionIndex::in_memory().unwrap();
    let a = document(
        "session-0001",
        "/first",
        SearchAgent::Claude,
        100,
        &[(Role::User, "Test SQLite FTS search 数据库索引")],
    );
    let b = document(
        "session-0002",
        "/second",
        SearchAgent::Codex,
        200,
        &[
            (Role::Assistant, "sqlite"),
            (Role::User, "working indexing"),
        ],
    );
    index.replace_session(&a).unwrap();
    index.replace_session(&b).unwrap();
    let find = |index: &LocalSessionIndex, query: &str, agents| {
        index
            .search(
                "local",
                &SearchQuery {
                    query: query.into(),
                    agents,
                    ..Default::default()
                },
            )
            .unwrap()
            .hits
    };
    let both = vec![SearchAgent::Claude, SearchAgent::Codex];
    let hit = find(&index, "\"sqlite fts\" 据库", both.clone())
        .pop()
        .unwrap();
    assert_eq!(hit.session_id, "session-0001");
    assert_eq!(hit.role, Some(Role::User));
    assert!(
        hit.snippet
            .iter()
            .any(|part| part.matched && part.text == "SQLite FTS")
    );
    assert!(
        hit.snippet
            .iter()
            .any(|part| part.matched && part.text == "据库")
    );
    assert_eq!(find(&index, "数据库", both.clone()).len(), 1);
    assert_eq!(
        find(&index, "sqlite indexing", both.clone())[0].session_id,
        "session-0002"
    );
    assert_eq!(find(&index, "SQLITE", vec![SearchAgent::Codex]).len(), 1);
    assert!(find(&index, "\" OR *", vec![]).is_empty());
    index
        .replace_session(&document(
            "session-0001",
            "/first",
            SearchAgent::Claude,
            300,
            &[(Role::User, "new text")],
        ))
        .unwrap();
    assert!(find(&index, "数据库", both.clone()).is_empty());
    index.remove_session(SearchAgent::Codex, "/second").unwrap();
    assert!(find(&index, "sqlite", both).is_empty());
}

#[tokio::test]
async fn search_fans_out_with_legacy_wire_format_and_keeps_partial_results() {
    let replay = Arc::new(Replay::default());
    let mut index = LocalSessionIndex::in_memory().unwrap();
    index
        .replace_session(&document(
            "session-local",
            "/local",
            SearchAgent::Codex,
            20,
            &[(Role::User, "find $literal")],
        ))
        .unwrap();
    let service = SearchService::new(replay.clone(), "local", index).with_roots(vec![]);
    let input = json!({"v":1,"op":"search","query":"$literal","agents":["claude","codex"],
        "sort":"newest","limit":50,"seconds":3,"querySeconds":8});
    replay.push("ssh", "python3", &["-I","-B","-c",PYTHON_STDIN_BOOTSTRAP], Some(json!({"script":REMOTE_SEARCH_SCRIPT,"request":input.clone()})), Ok(output(0,
        format!("banner\n{}\n", json!({"v":1,"hits":[{"agent":"claude","id":"session-remote","title":"SSH",
            "path":"/remote","messages":1,"updated":41,"role":"assistant","snippet":[["$literal",1]],"score":0.2}]})), b"")));
    replay.push(
        "down",
        "python3",
        &["-I", "-B", "-c", PYTHON_STDIN_BOOTSTRAP],
        Some(json!({"script": REMOTE_SEARCH_SCRIPT, "request": input})),
        Err(CoreError::new(
            ErrorCode::Unavailable,
            "private transport detail",
        )),
    );
    let result = service
        .search(SearchRequest {
            host_ids: Some(vec![
                "ssh".into(),
                "local".into(),
                "ssh".into(),
                "down".into(),
            ]),
            query: SearchQuery {
                query: "$literal".into(),
                sort: SearchSort::Newest,
                ..Default::default()
            },
        })
        .await
        .unwrap();
    assert_eq!(result.hosts.len(), 3);
    assert_eq!(
        result
            .hits
            .iter()
            .map(|hit| hit.source.as_str())
            .collect::<Vec<_>>(),
        ["ssh", "local"]
    );
    assert!(result.hits[0].snippet[0].matched);
    assert_eq!(
        result.hosts[0].error.as_ref().unwrap().code,
        ErrorCode::Unavailable
    );
    replay.ensure_empty();
}

#[test]
fn native_search_refresh_imports_transcripts_and_removes_deleted_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("claude-session.jsonl");
    std::fs::write(&path, r#"{"type":"user","sessionId":"claude-session","message":{"content":[{"type":"text","text":"exact unique keyword"}]}}"#).unwrap();
    let roots = [TranscriptRoot {
        agent: SearchAgent::Claude,
        path: dir.path().into(),
    }];
    let db = dir.path().join("local-search.sqlite");
    let mut index = LocalSessionIndex::open(&db).unwrap();
    assert_eq!(
        index
            .refresh(&roots, std::time::Duration::from_secs(2))
            .unwrap()
            .indexed,
        1
    );
    assert_eq!(
        index
            .refresh(&roots, std::time::Duration::from_secs(2))
            .unwrap()
            .indexed,
        0
    );
    drop(index);
    let mut index = LocalSessionIndex::open(&db).unwrap();
    let query = SearchQuery {
        query: "unique keyword".into(),
        ..Default::default()
    };
    assert_eq!(index.search("local", &query).unwrap().hits.len(), 1);
    std::fs::remove_file(path).unwrap();
    assert_eq!(
        index
            .refresh(&roots, std::time::Duration::from_secs(2))
            .unwrap()
            .removed,
        1
    );
    assert!(index.search("local", &query).unwrap().hits.is_empty());
}

#[test]
fn streams_four_usage_formats_deduplicates_and_prices_by_day_provider_and_model() {
    let claude = r#"{"type":"assistant","timestamp":"2026-10-01T00:01:00+08:00","message":{"id":"a","model":"claude-sonnet-4-6-20260501","usage":{"input_tokens":100,"output_tokens":4,"cache_read_input_tokens":200,"cache_creation_input_tokens":8,"cache_creation":{"ephemeral_1h_input_tokens":4}}}}
{"type":"assistant","timestamp":"2026-10-01T00:01:00+08:00","message":{"id":"a","model":"claude-sonnet-4-6-20260501","usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":200,"cache_creation_input_tokens":8,"cache_creation":{"ephemeral_1h_input_tokens":4}}}}
malformed
"#;
    let codex = r#"{"type":"turn_context","payload":{"model":"gpt-5.4","turn_id":"t"}}
{"type":"event_msg","timestamp":"2026-10-01T01:00:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":10,"output_tokens":8,"cached_input_tokens":3,"reasoning_output_tokens":2}}}}
{"type":"event_msg","timestamp":"2026-10-01T01:00:01Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":10,"output_tokens":8,"cached_input_tokens":3,"reasoning_output_tokens":2}}}}
{"type":"event_msg","timestamp":"2026-10-01T01:02:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":20,"output_tokens":10,"cached_input_tokens":8,"reasoning_output_tokens":3},"last_token_usage":{"input_tokens":10,"output_tokens":2,"cached_input_tokens":5,"reasoning_output_tokens":1}}}}
"#;
    let gemini = r#"{"sessionId":"gemini-session","startTime":"2026-10-02T01:00:00Z"}
{"id":"g","model":"gemini-2.5-pro-preview-06-05","tokens":{"input":250000,"cached":10000,"tool":10,"output":5,"thoughts":25}}
"#;
    let opencode = r#"{"type":"step_finish","timestamp":1790902800000,"part":{"id":"part","messageID":"msg","cost":0.02,"tokens":{"input":10,"output":3,"reasoning":2,"cache":{"read":2,"write":3}}}}
{"type":"message.updated","properties":{"info":{"role":"assistant","id":"msg","providerID":"openai","modelID":"gpt-5","time":{"created":1790902800000},"cost":0.02,"tokens":{"input":10,"output":3,"reasoning":2,"cache":{"read":2,"write":3}}}}}
"#;
    let mut all = Vec::new();
    for (provider, transcript) in [
        (Provider::Claude, claude),
        (Provider::Codex, codex),
        (Provider::Gemini, gemini),
        (Provider::Opencode, opencode),
    ] {
        let parsed = parse_jsonl(provider, transcript.as_bytes()).unwrap();
        assert_eq!(
            parsed.skipped_lines,
            usize::from(provider == Provider::Claude)
        );
        all.extend(parsed.events.clone());
        all.extend(parsed.events);
    }
    let result = aggregate_usage(all.clone(), &UsageQuery::default()).unwrap();
    assert_eq!(result.totals.requests, 5);
    let c = &result.by_provider[&Provider::Claude];
    assert_eq!(
        (c.tokens.total, c.tokens.cache_write_1h, c.requests),
        (328, 4, 1)
    );
    assert!((c.cost_usd.unwrap() - 0.000699).abs() < 1e-10);
    let c = &result.by_provider[&Provider::Codex];
    assert_eq!(
        (
            c.tokens.input,
            c.tokens.output,
            c.tokens.reasoning,
            c.tokens.cache_read
        ),
        (20, 10, 3, 8)
    );
    let g = &result.by_provider[&Provider::Gemini];
    assert_eq!(
        (g.tokens.input, g.tokens.output, g.tokens.reasoning),
        (250010, 30, 25)
    );
    assert!((g.cost_usd.unwrap() - 0.602975).abs() < 1e-10);
    assert_eq!(result.by_provider[&Provider::Opencode].cost_usd, Some(0.02));
    assert!(
        result
            .by_model
            .iter()
            .any(|model| model.model == "openai/gpt-5")
    );
    let day = aggregate_usage(
        all,
        &UsageQuery {
            from_day: Some("2026-09-30".into()),
            through_day: Some("2026-09-30".into()),
            providers: None,
        },
    )
    .unwrap();
    assert_eq!(day.totals.requests, 1);
    assert_eq!(day.daily[0].model, "claude-sonnet-4-6");
}

#[test]
fn opencode_sums_individual_steps_and_drops_the_overlapping_message_snapshot() {
    let source = r#"{"type":"step_finish","timestamp":1790902800000,"part":{"id":"p1","messageID":"m","cost":0.02,"tokens":{"input":12,"output":3}}}
{"type":"step_finish","timestamp":1790902801000,"part":{"id":"p2","messageID":"m","cost":0.01,"tokens":{"input":7,"output":10}}}
{"type":"message.updated","properties":{"info":{"role":"assistant","id":"m","modelID":"gpt-5","time":{"created":1790902800000},"cost":0.03,"tokens":{"input":7,"output":10}}}}
"#;
    let parsed = parse_jsonl(Provider::Opencode, source.as_bytes()).unwrap();
    let usage = aggregate_usage(parsed.events, &UsageQuery::default()).unwrap();
    assert_eq!(
        (
            usage.totals.requests,
            usage.totals.tokens.input,
            usage.totals.tokens.output
        ),
        (2, 19, 13)
    );
    assert_eq!(usage.totals.cost_usd, Some(0.03));
    assert_eq!(usage.by_model[0].model, "gpt-5");
}

#[test]
fn usage_cache_tracks_rewrites_and_keeps_unknown_cost_unpriced() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("usage.jsonl");
    let mut stats = UsageStats::new(vec![UsageRoot {
        provider: Provider::Claude,
        path: dir.path().into(),
    }]);
    let record = |tokens| {
        format!(
            r#"{{"type":"assistant","timestamp":"2026-09-30T00:00:00Z","message":{{"model":"unlisted","usage":{{"input_tokens":{tokens}}}}}}}"#
        )
    };
    std::fs::write(&file, record(10)).unwrap();
    let initial = stats.report(&UsageQuery::default()).unwrap();
    assert_eq!(
        (initial.totals.tokens.input, initial.totals.cost_usd),
        (10, None)
    );
    std::fs::write(&file, record(92)).unwrap();
    assert_eq!(
        stats
            .report(&UsageQuery::default())
            .unwrap()
            .totals
            .tokens
            .input,
        92
    );
    std::fs::remove_file(file).unwrap();
    assert_eq!(
        stats
            .report(&UsageQuery::default())
            .unwrap()
            .totals
            .requests,
        0
    );
}

#[tokio::test]
async fn four_core_modules_dispatch_requests_and_keep_rpc_ids() {
    let runner = Arc::new(Replay::default());
    let modules: Vec<(Box<dyn CoreModule>, DomainId)> = vec![
        (
            Box::new(WorktreesModule(WorktreeRegistry::new(runner.clone()))),
            DomainId::Worktrees,
        ),
        (
            Box::new(CliUpdateModule(CliUpdater::new(runner.clone()))),
            DomainId::CliUpdate,
        ),
        (
            Box::new(SearchModule(
                SearchService::new(runner, "local", LocalSessionIndex::in_memory().unwrap())
                    .with_roots(vec![]),
            )),
            DomainId::Search,
        ),
        (
            Box::new(UsageStatsModule::new(UsageStats::default())),
            DomainId::UsageStats,
        ),
    ];
    for (module, domain) in &modules {
        assert_eq!(module.domain_id(), *domain);
        let answer = module
            .handle_rpc(RpcRequest {
                id: "incoming-id".into(),
                method: "invalid".into(),
                params: Value::Null,
                timeout_ms: None,
            })
            .await;
        assert!(!answer.ok);
        assert_eq!(answer.id, "incoming-id");
        assert_eq!(answer.error.unwrap().code, ErrorCode::NotFound);
    }
    let report = modules[3]
        .0
        .handle_rpc(RpcRequest {
            id: "stats".into(),
            method: "usage-stats.report".into(),
            params: Value::Null,
            timeout_ms: None,
        })
        .await;
    assert!(report.ok);
    assert_eq!(report.result.unwrap()["totals"]["requests"], 0);
}

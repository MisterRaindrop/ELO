#![cfg(unix)]

use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{
    CommandOutput, CommandRequest, RemoteCommandRunnerApi, RemoteEntry, RemoteReadResult,
};
use elo_workspace::PYTHON_STDIN_BOOTSTRAP;
use elo_workspace::cli_update::{
    CheckRequest, Cli, CliUpdater, Diagnostic, Installation, Platform, UpdateRequest,
    installation_lock_keys,
};
use elo_workspace::search::{LocalSessionIndex, SearchQuery, SearchRequest, SearchService};
use elo_workspace::worktrees::{
    CheckoutState, CleanupGuard, CleanupRequest, RemoveRequest, ReuseRequest, WorktreeRegistry,
};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

struct FixtureRunner {
    home: PathBuf,
}

fn runner_error(error: io::Error) -> CoreError {
    let code = if error.kind() == io::ErrorKind::NotFound {
        ErrorCode::NotFound
    } else {
        ErrorCode::IoError
    };
    CoreError::new(code, error.to_string())
}

#[async_trait]
impl RemoteCommandRunnerApi for FixtureRunner {
    async fn exec_command(&self, req: CommandRequest) -> CoreResult<CommandOutput> {
        let path = format!(
            "{}/bin:{}",
            self.home.display(),
            std::env::var("PATH").unwrap()
        );
        let mut command = Command::new(&req.executable);
        command
            .args(req.args)
            .envs(req.env)
            .env("PATH", path)
            .env("HOME", &self.home)
            .env("CLAUDE_CONFIG_DIR", self.home.join(".claude"))
            .env("CODEX_HOME", self.home.join(".codex"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(cwd) = req.cwd {
            command.current_dir(cwd);
        }
        let mut child = command.spawn().map_err(runner_error)?;
        if let Some(input) = req.stdin {
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(&input).await.map_err(runner_error)?;
        }
        let output = tokio::time::timeout(
            Duration::from_millis(req.timeout_ms.unwrap_or(10_000)),
            child.wait_with_output(),
        )
        .await
        .map_err(|_| CoreError::new(ErrorCode::Timeout, "Fixture command timed out"))?
        .map_err(runner_error)?;
        Ok(CommandOutput {
            exit_code: output.status.code(),
            stdout: output.stdout,
            stderr: output.stderr,
            timed_out: false,
        })
    }

    async fn list_directory(
        &self,
        _: &str,
        path: &str,
        recursive: bool,
        _: Option<i64>,
        limit: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        assert!(!recursive);
        let mut truncated = false;
        let mut entries = Vec::new();
        let mut children = std::fs::read_dir(path)
            .map_err(runner_error)?
            .collect::<io::Result<Vec<_>>>()
            .map_err(runner_error)?;
        children.sort_by_key(|child| child.file_name());
        for child in children {
            if entries.len() == limit.unwrap_or(5000) {
                truncated = true;
                break;
            }
            entries.push(RemoteEntry {
                path: child.path().to_string_lossy().into(),
                size: 0,
                mtime_ms: 0,
                inode: None,
                is_dir: child.file_type().map_err(runner_error)?.is_dir(),
            });
        }
        Ok((entries, truncated))
    }

    async fn read_file_chunk(
        &self,
        _: &str,
        path: &str,
        offset: u64,
        max_bytes: usize,
    ) -> CoreResult<RemoteReadResult> {
        assert_eq!(offset, 0);
        let bytes = std::fs::read(path).map_err(runner_error)?;
        let data = String::from_utf8_lossy(&bytes[..bytes.len().min(max_bytes)]).into();
        Ok(RemoteReadResult {
            data,
            bytes_read: bytes.len().min(max_bytes) as u64,
            size: bytes.len() as u64,
            mtime_ms: 0,
            inode: None,
            eof: bytes.len() <= max_bytes,
        })
    }
}

fn available(command: &str) -> bool {
    std::process::Command::new(command)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn git(path: &Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "Git fixture command failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

struct Clear;

#[async_trait]
impl CleanupGuard for Clear {
    async fn prepare_sessions(&self, _: &str, _: &str, _: bool) -> CoreResult<()> {
        Ok(())
    }
    async fn ensure_unreferenced(&self, _: &str, _: &str) -> CoreResult<()> {
        Ok(())
    }
}

#[tokio::test]
async fn truncated_parent_does_not_hide_a_live_checkout() {
    if !available("git") || !available("python3") {
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let base = directory.path().canonicalize().unwrap();
    let linked = base.join("worktree");
    git(&base, &["init", "-q", "-b", "main"]);
    git(
        &base,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "-qm",
            "initial",
            "--allow-empty",
        ],
    );
    git(
        &base,
        &[
            "worktree",
            "add",
            "-qb",
            "moshi/task",
            linked.to_str().unwrap(),
        ],
    );
    for i in 0..5001 {
        std::fs::File::create(base.join(i.to_string())).unwrap();
    }
    let registry = WorktreeRegistry::new(Arc::new(FixtureRunner { home: base.clone() }));
    let target = CleanupRequest {
        host_id: "local".into(),
        repository: base.to_str().unwrap().into(),
        path: linked.to_str().unwrap().into(),
    };
    assert_eq!(
        registry.plan_cleanup(&target).await.unwrap().state,
        CheckoutState::Present
    );
    std::fs::remove_dir_all(&linked).unwrap();
    assert_eq!(
        registry.plan_cleanup(&target).await.unwrap().state,
        CheckoutState::StaleMissing
    );
    std::os::unix::fs::symlink(&base, &linked).unwrap();
    assert!(registry.plan_cleanup(&target).await.is_err());
    std::fs::remove_file(&linked).unwrap();
    for i in 0..10 {
        std::fs::remove_file(base.join(i.to_string())).unwrap();
    }
    assert_eq!(
        registry.plan_cleanup(&target).await.unwrap().state,
        CheckoutState::StaleMissing
    );
}

#[tokio::test]
async fn git_removes_only_the_confirmed_stale_checkout_and_keeps_branches() {
    if !available("git") {
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let base = directory.path().canonicalize().unwrap();
    let repo = base.join("repo");
    let linked = base.join("stale checkout");
    let unrelated = base.join("unrelated checkout");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("tracked"), "test").unwrap();
    git(&repo, &["add", "tracked"]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "-qm",
            "initial",
        ],
    );
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-qb",
            "moshi/task",
            linked.to_str().unwrap(),
        ],
    );
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-qb",
            "moshi/unrelated",
            unrelated.to_str().unwrap(),
        ],
    );
    let registry = WorktreeRegistry::new(Arc::new(FixtureRunner { home: base.clone() }))
        .with_cleanup_guard(Arc::new(Clear));
    let target = CleanupRequest {
        host_id: "local".into(),
        repository: repo.to_str().unwrap().into(),
        path: linked.to_str().unwrap().into(),
    };
    assert_eq!(
        registry
            .reuse(ReuseRequest {
                host_id: target.host_id.clone(),
                repository: target.repository.clone(),
                path: target.path.clone(),
                branch: "moshi/task".into()
            })
            .await
            .unwrap()
            .path,
        target.path
    );
    std::fs::write(linked.join(".gitignore"), "ignored\n").unwrap();
    std::fs::write(linked.join("ignored"), "protect this file").unwrap();
    assert_eq!(
        registry.plan_cleanup(&target).await.unwrap_err().code,
        ErrorCode::Conflict
    );
    std::fs::remove_dir_all(&linked).unwrap();
    std::fs::create_dir(&linked).unwrap();
    std::fs::remove_dir_all(&unrelated).unwrap();
    let plan = registry.plan_cleanup(&target).await.unwrap();
    assert_eq!(plan.state, CheckoutState::StaleEmpty);
    registry
        .remove(RemoveRequest {
            target,
            token: plan.token,
            end_sessions: false,
        })
        .await
        .unwrap();
    let others = registry
        .list("local", repo.to_str().unwrap())
        .await
        .unwrap();
    assert!(
        others
            .iter()
            .any(|entry| entry.path == unrelated.to_str().unwrap())
    );
    assert!(
        !others
            .iter()
            .any(|entry| entry.path == linked.to_str().unwrap())
    );
    git(&repo, &["show-ref", "--verify", "refs/heads/moshi/task"]);
}

fn install_shim(dir: &Path) {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let exe = dir.join("bin/opencode");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    std::fs::write(
        &exe,
        r#"#!/bin/sh
case "$1" in
  --version)
    if test -f "$HOME/release"; then cat "$HOME/release"; else printf '2.2.0\n'; fi
    ;;
  upgrade)
    : > "$HOME/updating"
    while ! test -f "$HOME/continue"; do sleep .02; done
    printf '2.3.0\n' > "$HOME/release"
    ;;
  *) exit 9 ;;
esac
"#,
    )
    .unwrap();
    std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
    symlink("opencode", dir.join("bin/opencode2")).unwrap();
}

#[tokio::test]
async fn update_serializes_aliases_in_the_controller_and_on_the_target() {
    if !available("python3") {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let path = home.path().canonicalize().unwrap();
    install_shim(&path);
    let runner = Arc::new(FixtureRunner { home: path.clone() });
    let first = CliUpdater::new(runner.clone());
    let second = CliUpdater::new(runner.clone());
    let check = |host: &str, cli| CheckRequest {
        host_id: host.into(),
        cli,
        latest_version: Some("2.3.0".into()),
    };
    let a = first
        .check(check("host-alias-one", Cli::Opencode))
        .await
        .unwrap();
    let b = second
        .check(check("host-alias-two", Cli::Opencode2))
        .await
        .unwrap();
    let request = |host: &str, cli, install_id| UpdateRequest {
        host_id: host.into(),
        cli,
        install_id,
        latest_version: "2.3.0".into(),
    };
    let running = tokio::spawn(async move {
        first
            .update(request("host-alias-one", Cli::Opencode, a.install_id))
            .await
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while !path.join("updating").is_file() {
        assert!(Instant::now() < deadline, "Fixture did not start");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let busy = second
        .update(request("host-alias-two", Cli::Opencode2, b.install_id))
        .await
        .unwrap();
    // Send a second supervisor directly to model a different controller process.
    let installation = Installation {
        platform: Platform::Unix,
        program_path: path.join("bin/opencode2").to_str().unwrap().into(),
        real_path: path.join("bin/opencode").to_str().unwrap().into(),
        installed_version: "2.2.0".into(),
    };
    let request = json!({"op":"update","program":"opencode2","args":["upgrade"],
        "lockKeys":installation_lock_keys(Cli::Opencode2, &installation),"installation":installation});
    let other = runner.exec_command(CommandRequest { host_id: "other-controller".into(), executable: "python3".into(),
        args: ["-I", "-B", "-c", PYTHON_STDIN_BOOTSTRAP].into_iter().map(str::to_owned).collect(),
        cwd: None, env: Default::default(), timeout_ms: Some(4_000),
        stdin: Some(serde_json::to_vec(&json!({"script":include_str!("../src/cli_update_supervisor.py"),"request":request})).unwrap()),
    }).await;
    std::fs::write(path.join("continue"), "").unwrap();
    assert_eq!(busy.diagnostic, Some(Diagnostic::Busy));
    let output = other.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["diagnostic"],
        "busy"
    );
    let finished = running.await.unwrap().unwrap();
    assert!(finished.ok, "{finished:?}");
    assert_eq!(finished.installed_version.as_deref(), Some("2.3.0"));
}

#[tokio::test]
async fn actual_remote_python_search_preserves_trigram_results_and_highlights() {
    if !available("python3") {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join(".claude/projects/demo");
    std::fs::create_dir_all(&path).unwrap();
    std::fs::write(path.join("claude-remote-session.jsonl"),
        "{\"type\":\"user\",\"sessionId\":\"claude-remote-session\",\"timestamp\":\"2026-01-01T12:00:00Z\",\"message\":{\"content\":\"需要排查数据库索引缺失\"}}\n").unwrap();
    let runner = Arc::new(FixtureRunner {
        home: home.path().to_owned(),
    });
    let service = SearchService::new(runner, "local", LocalSessionIndex::in_memory().unwrap())
        .with_roots(vec![]);
    let result = service
        .search(SearchRequest {
            host_ids: Some(vec!["ssh".into()]),
            query: SearchQuery {
                query: "数据库".into(),
                ..Default::default()
            },
        })
        .await
        .unwrap();
    assert!(
        result.hosts[0].error.is_none(),
        "{:?}",
        result.hosts[0].error
    );
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].session_id, "claude-remote-session");
    assert!(
        result.hits[0]
            .snippet
            .iter()
            .any(|part| part.matched && part.text == "数据库")
    );
}

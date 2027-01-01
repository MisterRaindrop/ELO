mod support;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use elo_autopilot::config::{Location, WorkspaceConfig, WorkspaceSettings};
use elo_autopilot::verification::{Cancellation, Shell, VerificationRunner};
use elo_autopilot::worktree::WorktreeRuntime;
use elo_protocol::error::ErrorCode;
use serde_json::json;
use support::{LocalRunner, git, init_git};

fn workspace(path: &Path, saved: WorkspaceSettings) -> WorkspaceConfig {
    WorkspaceConfig::merge(
        &json!({"path":path,"location":{"kind":"local"}}),
        WorkspaceSettings::default(),
        None,
        saved,
    )
    .unwrap()
}

async fn assert_no_worktrees(repo: &Path, root: &Path) {
    let list = git(repo, &["worktree", "list", "--porcelain"]).await;
    assert_eq!(
        list.lines()
            .filter(|line| line.starts_with("worktree "))
            .count(),
        1,
        "{list}"
    );
    assert_eq!(
        git(
            repo,
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/heads",
                "refs/moshi/autopilot"
            ]
        )
        .await,
        "refs/heads/main"
    );
    assert_eq!(std::fs::read_dir(root).unwrap().count(), 0);
}

#[tokio::test]
async fn failed_setup_preserves_new_commits() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let root = temp.path().join("worktrees");
    std::fs::create_dir(&repo).unwrap();
    init_git(&repo).await;
    let runtime = WorktreeRuntime::new(Arc::new(LocalRunner), root.to_str().unwrap());
    for (index, (run, prefix)) in [("attached", ""), ("detached", "git checkout --detach && ")]
        .into_iter()
        .enumerate()
    {
        let config = workspace(
            &repo,
            WorkspaceSettings {
                setup_commands: Some(vec![format!(
                    "{prefix}git -c user.name=Test -c user.email=test@example.org commit --allow-empty -qm {run} && exit 9"
                )]),
                ..WorkspaceSettings::default()
            },
        );
        let error = runtime
            .prepare(&config, run, false, &Cancellation::default())
            .await
            .unwrap_err();
        assert!(error.message.contains("setup command"), "{error}");
        let log = git(&repo, &["log", "--all", "--format=%s"]).await;
        assert!(
            log.lines().any(|line| line == run),
            "lost {run} setup commit: {log}"
        );
        assert_eq!(
            git(&repo, &["branch", "--list", "moshi/ap-*"])
                .await
                .lines()
                .count(),
            index + 1
        );
        assert_eq!(
            git(&repo, &["for-each-ref", "refs/moshi/autopilot"])
                .await
                .lines()
                .count(),
            index + 1
        );
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), index + 1);
    }

    let worktree = runtime
        .prepare(
            &workspace(&repo, WorkspaceSettings::default()),
            "retry",
            false,
            &Cancellation::default(),
        )
        .await
        .unwrap();
    let path = Path::new(&worktree.work_path);
    git(
        path,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--allow-empty",
            "-qm",
            "agent",
        ],
    )
    .await;
    for _ in 0..2 {
        let error = runtime.rollback(&worktree).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert!(!error.retryable);
        assert_eq!(git(path, &["log", "-1", "--format=%s"]).await, "agent");
    }
}

#[tokio::test]
async fn copy_and_setup_failures_remove_real_worktree_and_git_refs() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let root = temp.path().join("worktrees");
    std::fs::create_dir(&repo).unwrap();
    init_git(&repo).await;
    let runtime = WorktreeRuntime::new(Arc::new(LocalRunner), root.to_str().unwrap());
    let cancel = Cancellation::default();

    let setup = workspace(
        &repo,
        WorkspaceSettings {
            setup_commands: Some(vec!["exit 9".into()]),
            ..WorkspaceSettings::default()
        },
    );
    let error = runtime
        .prepare(&setup, "setup-failure", false, &cancel)
        .await
        .unwrap_err();
    assert!(error.message.contains("setup command"), "{error}");
    assert_no_worktrees(&repo, &root).await;

    // The source directory has a tracked file at the same path in the worktree.
    // Copying into that file fails after Git has successfully created the checkout.
    std::fs::remove_file(repo.join("block")).unwrap();
    std::fs::create_dir(repo.join("block")).unwrap();
    std::fs::write(repo.join("block").join("child"), "copy me").unwrap();
    let copy = workspace(
        &repo,
        WorkspaceSettings {
            copy_files: Some(vec!["block/child".into()]),
            ..WorkspaceSettings::default()
        },
    );
    let error = runtime
        .prepare(&copy, "copy-failure", false, &cancel)
        .await
        .unwrap_err();
    assert!(error.message.contains("filesystem operation"), "{error}");
    assert_no_worktrees(&repo, &root).await;
    assert_eq!(
        std::fs::read_to_string(repo.join("block").join("child")).unwrap(),
        "copy me"
    );
}

#[tokio::test]
async fn successful_worktree_copies_only_ignored_files_and_preserves_nested_cwd() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let root = temp.path().join("worktrees");
    std::fs::create_dir(&repo).unwrap();
    init_git(&repo).await;
    std::fs::write(repo.join("fixture.env"), "VALUE=1").unwrap();
    std::fs::write(repo.join("untracked.env"), "VALUE=2").unwrap();
    std::fs::write(repo.join(".worktreeinclude"), "*.env").unwrap();
    let runtime = WorktreeRuntime::new(Arc::new(LocalRunner), root.to_str().unwrap());
    let config = workspace(&repo.join("nested"), WorkspaceSettings::default());
    let worktree = runtime
        .prepare(&config, "success", false, &Cancellation::default())
        .await
        .unwrap();
    assert_eq!(worktree.copied_ignored, Some(1));
    let worktree_root = Path::new(worktree.root_path.as_deref().unwrap());
    assert_eq!(Path::new(&worktree.work_path), worktree_root.join("nested"));
    assert!(worktree_root.join("fixture.env").is_file());
    assert!(!worktree_root.join("untracked.env").exists());
    assert!(
        runtime
            .prepare(&config, "success", false, &Cancellation::default())
            .await
            .is_err()
    );
    assert!(Path::new(&worktree.work_path).join("tracked.txt").is_file());
    runtime.rollback(&worktree).await.unwrap();
    runtime.rollback(&worktree).await.unwrap();
    assert_no_worktrees(&repo, &root).await;
}

#[test]
fn constructs_target_specific_shell_commands() {
    let (exe, args) = Shell::Posix.invocation("echo test");
    assert_eq!(exe, "sh");
    assert_eq!(args, ["-ec", "echo test"]);
    let (exe, args) = Shell::Bash.invocation("false | true");
    assert_eq!(exe, "/bin/bash");
    assert_eq!(args, ["-e", "-o", "pipefail", "-c", "false | true"]);
    let (exe, args) = Shell::PowerShell.invocation("Write-Output 'test'");
    assert_eq!(exe, "powershell.exe");
    assert!(args.last().unwrap().contains("Write-Output 'test'"));
    assert!(!args.join(" ").contains("pipefail"));
}

#[tokio::test]
async fn verification_captures_output_and_stops_on_first_failure() {
    let temp = tempfile::tempdir().unwrap();
    let runner = VerificationRunner::new(Arc::new(LocalRunner));
    let first = if cfg!(windows) {
        "Write-Output 'stdout'; [Console]::Error.WriteLine('stderr'); exit 7"
    } else {
        "printf 'stdout'; printf 'stderr' >&2; exit 7"
    };
    let result = runner
        .run(
            &Location::Local,
            temp.path().to_str().unwrap(),
            &[first.into(), "echo never".into()],
            Duration::from_secs(10),
            &Cancellation::default(),
        )
        .await
        .unwrap();
    assert!(!result.passed);
    assert_eq!(result.checks.len(), 1);
    assert_eq!(result.checks[0].exit_code, 7);
    assert!(result.checks[0].output.contains("stdout"));
    assert!(result.checks[0].output.contains("stderr"));
}

#[tokio::test]
async fn verification_timeout_kills_descendants() {
    let temp = tempfile::tempdir().unwrap();
    let runner = VerificationRunner::new(Arc::new(LocalRunner));
    let command = if cfg!(windows) {
        "Start-Process -FilePath cmd.exe -WindowStyle Hidden -ArgumentList '/d','/c','\"ping -n 4 127.0.0.1 >nul & echo leaked>orphan.txt\"'; Write-Output 'armed'; Start-Sleep -Seconds 10"
    } else {
        "(sleep 3; printf leaked > orphan.txt) & printf armed; wait"
    };
    let result = runner
        .run_step(
            &Location::Local,
            temp.path().to_str().unwrap(),
            command,
            Duration::from_millis(1800),
            &Cancellation::default(),
        )
        .await
        .unwrap();
    assert!(result.timed_out);
    assert_eq!(result.exit_code, 124);
    assert!(result.output.contains("armed"), "{}", result.output);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(!temp.path().join("orphan.txt").exists());
}

#[tokio::test]
async fn verification_can_be_cancelled() {
    let temp = tempfile::tempdir().unwrap();
    let runner = VerificationRunner::new(Arc::new(LocalRunner));
    let cancellation = Cancellation::default();
    let signal = cancellation.clone();
    let command = if cfg!(windows) {
        "Start-Sleep -Seconds 30"
    } else {
        "sleep 30"
    };
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        signal.cancel();
    });
    let error = runner
        .run_step(
            &Location::Local,
            temp.path().to_str().unwrap(),
            command,
            Duration::from_secs(20),
            &cancellation,
        )
        .await
        .unwrap_err();
    cancel_task.await.unwrap();
    assert_eq!(error.code, ErrorCode::Cancelled);
}

#[cfg(unix)]
#[tokio::test]
async fn ssh_supervisor_enforces_its_own_deadline_and_preserves_exit_124() {
    let dir = tempfile::tempdir().unwrap();
    // Exercise the remote command payload with a real POSIX host process.
    // LocalRunner stands in for the injected SSH transport.
    let runner = VerificationRunner::new(Arc::new(LocalRunner));
    let location = Location::Ssh {
        host_id: "fixture-ssh".into(),
    };
    let cwd = dir.path().to_str().unwrap();
    let cancellation = Cancellation::default();
    let exited = runner
        .run_step(
            &location,
            cwd,
            "echo exited; exit 124",
            Duration::from_secs(2),
            &cancellation,
        )
        .await
        .unwrap();
    assert_eq!(exited.exit_code, 124);
    assert!(!exited.timed_out);
    assert_eq!(exited.output.trim(), "exited");

    let timed_out = runner
        .run_step(
            &location,
            cwd,
            "(sleep 1; echo leaked > remote-orphan.txt) & echo armed; wait",
            Duration::from_millis(300),
            &cancellation,
        )
        .await
        .unwrap();
    assert!(timed_out.timed_out, "{}", timed_out.output);
    assert!(timed_out.output.contains("armed"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!dir.path().join("remote-orphan.txt").exists());
}

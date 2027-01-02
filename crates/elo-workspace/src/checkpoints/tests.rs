use super::*;

use std::{fs, path::PathBuf, process::Command};

use async_trait::async_trait;
use elo_protocol::traits::{CommandOutput, CommandRequest, RemoteEntry, RemoteReadResult};
use tempfile::TempDir;

struct LocalRunner;

#[async_trait]
impl RemoteCommandRunnerApi for LocalRunner {
    async fn exec_command(&self, req: CommandRequest) -> CoreResult<CommandOutput> {
        assert_eq!(req.host_id, "local");
        let output = tokio::process::Command::new(req.executable)
            .args(req.args)
            .envs(req.env)
            .current_dir(req.cwd.unwrap())
            .output()
            .await
            .unwrap();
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
        _: &str,
        _: bool,
        _: Option<i64>,
        _: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        unreachable!()
    }

    async fn read_file_chunk(
        &self,
        _: &str,
        _: &str,
        _: u64,
        _: usize,
    ) -> CoreResult<RemoteReadResult> {
        unreachable!()
    }
}

struct Repo {
    _temp: TempDir,
    path: PathBuf,
    data: PathBuf,
    service: ShadowCheckpointsService,
}

impl Repo {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let path = root.join("repo with spaces:and a colon");
        let data = root.join("data");
        fs::create_dir(&path).unwrap();
        let service = ShadowCheckpointsService::new(Arc::new(LocalRunner), &data);
        let repo = Self {
            _temp: temp,
            path,
            data,
            service,
        };
        repo.git(&["init", "-b", "main", "--template="]);
        repo.write("tracked.txt", "initial\n");
        repo.git(&["add", "-A"]);
        repo.git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "init",
        ]);
        repo
    }

    fn git(&self, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(&self.path)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    fn write(&self, path: &str, content: &str) {
        fs::write(self.path.join(path), content).unwrap();
    }

    fn create_input(&self) -> CheckpointCreateInput {
        CheckpointCreateInput {
            host_id: "local".into(),
            directory: self.path.to_str().unwrap().into(),
            session_id: "session".into(),
            label: "before edit".into(),
        }
    }

    async fn create(&self) -> CheckpointRecord {
        self.service.create(self.create_input()).await.unwrap()
    }

    fn list(&self) -> Vec<CheckpointRecord> {
        ShadowCheckpointsService::new(Arc::new(LocalRunner), &self.data)
            .list(CheckpointListInput {
                session_id: "session".into(),
                host_id: Some("local".into()),
                directory: None,
            })
            .unwrap()
    }

    fn bare_git_dir(&self) -> String {
        format!("--git-dir={}/.git/moshi-checkpoints", self.path.display())
    }
}

fn id(checkpoint: &CheckpointRecord) -> CheckpointIdInput {
    CheckpointIdInput {
        checkpoint_id: checkpoint.id.clone(),
    }
}

#[tokio::test]
async fn reused_worktree_path_rejects_old_checkpoints() {
    for legacy in [false, true] {
        let repo = Repo::new();
        let linked = repo.data.with_file_name("linked");
        let path = linked.to_str().unwrap();
        repo.git(&["worktree", "add", "-b", "linked", path]);
        let mut input = repo.create_input();
        input.directory = path.into();
        let record = repo.service.create(input.clone()).await.unwrap();
        if legacy {
            let mut old = json!(record);
            old.as_object_mut().unwrap().remove("workspaceId");
            old["createdAt"] = json!(1000);
            repo.service.history.save(&[old]).unwrap();
        }
        repo.git(&["worktree", "remove", path]);
        repo.git(&["worktree", "add", path, "linked"]);
        let file = linked.join("tracked.txt");
        fs::write(&file, "new checkout").unwrap();
        let failure = repo
            .service
            .restore(id(&record))
            .await
            .expect_err("restored into replacement");
        assert!(failure.message.contains("workspace"), "{failure}");
        assert!(repo.service.diff(id(&record)).await.is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "new checkout");
        assert_eq!(repo.list().len(), 1);
        fs::remove_file(&file).unwrap();
        assert_ne!(repo.service.create(input).await.unwrap().id, record.id);
        assert!(repo.service.restore(id(&record)).await.is_err());
    }
}

#[tokio::test]
async fn missing_workspace_id_is_read_only_and_invalid_ids_are_preserved() {
    let repo = Repo::new();
    let record = repo.create().await;
    let file = repo.path.join(".git/moshi-workspace-id");
    fs::remove_file(&file).unwrap();
    assert!(repo.service.diff(id(&record)).await.is_err());
    assert!(repo.service.restore(id(&record)).await.is_err());
    assert!(!file.exists());
    fs::write(&file, "invalid").unwrap();
    assert!(repo.service.create(repo.create_input()).await.is_err());
    assert_eq!(fs::read_to_string(file).unwrap(), "invalid");
}

#[tokio::test]
async fn older_linked_checkout_accepts_legacy_history() {
    let repo = Repo::new();
    let linked = repo.data.with_file_name("linked");
    let path = linked.to_str().unwrap();
    repo.git(&["worktree", "add", "-b", "linked", path]);
    let mut input = repo.create_input();
    input.directory = path.into();
    let record = repo.service.create(input.clone()).await.unwrap();
    let mut old = json!(record);
    old.as_object_mut().unwrap().remove("workspaceId");
    repo.service.history.save(&[old]).unwrap();
    let file = repo.path.join(".git/worktrees/linked/moshi-workspace-id");
    fs::remove_file(&file).unwrap();
    repo.service.diff(id(&record)).await.unwrap();
    let backup = repo
        .service
        .restore(id(&record))
        .await
        .unwrap()
        .safety_backup;
    assert!(json!(backup).get("workspaceId").is_none());
    assert!(!file.exists());
    let current = repo.service.create(input).await.unwrap();
    assert_ne!(current.id, backup.id);
    let backup = repo
        .service
        .restore(id(&record))
        .await
        .unwrap()
        .safety_backup;
    assert_eq!(backup.workspace_id, current.workspace_id);
}

#[tokio::test]
async fn preserves_ts_workspace_id_and_unknown_fields() {
    let repo = Repo::new();
    let mut ts = json!(repo.create().await);
    ts["workspaceId"] = json!(state_id());
    ts["futureField"] = json!({"version": 2});
    repo.service.history.save(&[&ts]).unwrap();
    repo.create().await;
    let history: Vec<Value> = repo.service.history.load().unwrap();
    assert_eq!(history.last().unwrap(), &ts);
    assert_eq!(history.len(), 2);
}

#[tokio::test]
async fn creates_and_deduplicates_private_snapshots() {
    let repo = Repo::new();
    repo.write("new.txt", "private content");
    // Race the host commands directly, outside the process-wide mutation lock.
    let directory = repo.path.to_str().unwrap();
    let create_id = || repo.service.workspace("local", directory, None);
    let (left, right) = tokio::join!(create_id(), create_id());
    assert_eq!(left.unwrap(), right.unwrap());
    let (first, second) = tokio::join!(repo.create(), repo.create());
    assert_eq!(first, second);
    let admin = repo.path.join(".git");
    let workspace = fs::read_to_string(admin.join("moshi-workspace-id")).unwrap();
    assert_eq!(json!(first)["workspaceId"], workspace.trim());
    assert_eq!(
        fs::read_dir(admin)
            .unwrap()
            .flatten()
            .filter(|e| e
                .file_name()
                .to_string_lossy()
                .starts_with("moshi-workspace-id"))
            .count(),
        1
    );
    assert_eq!(first.branch, "main");
    assert_eq!(first.summary, "1 file modified");
    assert_eq!(repo.list(), [first.clone()]);
    assert_eq!(repo.git(&["for-each-ref", "refs/moshi/checkpoints"]), "");
    assert_eq!(
        repo.git(&[
            &repo.bare_git_dir(),
            "show",
            &format!("{}:new.txt", first.tree_hash)
        ]),
        "private content"
    );
    repo.git(&["prune", "--expire=now"]);
    let result = repo.service.diff(id(&first)).await.unwrap();
    assert_eq!(result.files_changed, 0);
    assert_eq!(result.diff, "");
}

#[tokio::test]
async fn linked_worktree_uses_common_store_and_migrates_legacy_ref() {
    let repo = Repo::new();
    let linked = repo.path.with_file_name("linked-worktree");
    repo.git(&["worktree", "add", "-b", "linked", linked.to_str().unwrap()]);
    fs::write(linked.join("draft.txt"), "linked worktree draft").unwrap();
    let checkpoint = repo
        .service
        .create(CheckpointCreateInput {
            directory: linked.to_str().unwrap().into(),
            ..repo.create_input()
        })
        .await
        .unwrap();
    let reference = checkpoint_ref(&checkpoint);
    let private_store = repo.path.join(".git/moshi-checkpoints");
    assert!(private_store.join("HEAD").is_file());
    assert_eq!(
        repo.git(&[&repo.bare_git_dir(), "rev-parse", &reference])
            .trim(),
        checkpoint.tree_hash
    );
    repo.git(&["update-ref", &reference, &checkpoint.tree_hash]);
    fs::remove_dir_all(&private_store).unwrap();
    assert_eq!(repo.service.diff(id(&checkpoint)).await.unwrap().diff, "");
    assert!(private_store.join("HEAD").is_file());
    assert_eq!(repo.git(&["for-each-ref", "refs/moshi/checkpoints"]), "");
}

#[tokio::test]
async fn diff_and_restore_preserve_index_and_record_safety_backup() {
    let repo = Repo::new();
    repo.write("tracked.txt", "checkpoint state\n");
    repo.write("checkpoint.txt", "also in checkpoint\n");
    let checkpoint = repo.create().await;
    repo.write("tracked.txt", "current state\n");
    repo.git(&["add", "tracked.txt"]);
    let staged = repo.git(&["diff", "--cached"]);
    fs::remove_file(repo.path.join("checkpoint.txt")).unwrap();
    repo.write("new.txt", "new untracked file\n");
    let diff = repo.service.diff(id(&checkpoint)).await.unwrap();
    assert_eq!(
        (diff.files_changed, diff.insertions, diff.deletions),
        (3, 2, 2)
    );
    assert!(diff.diff.contains("-checkpoint state\n+current state"));
    assert!(!diff.truncated);

    let result = repo.service.restore(id(&checkpoint)).await.unwrap();
    assert_eq!(result.restored, checkpoint);
    assert_eq!(result.safety_backup.label, SAFETY_LABEL);
    assert_eq!(repo.list()[0], result.safety_backup);
    assert_eq!(
        fs::read_to_string(repo.path.join("tracked.txt")).unwrap(),
        "checkpoint state\n"
    );
    assert_eq!(
        fs::read_to_string(repo.path.join("checkpoint.txt")).unwrap(),
        "also in checkpoint\n"
    );
    assert!(!repo.path.join("new.txt").exists());
    assert_eq!(repo.git(&["diff", "--cached"]), staged);

    repo.service
        .restore(id(&result.safety_backup))
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo.path.join("tracked.txt")).unwrap(),
        "current state\n"
    );
    assert_eq!(
        fs::read_to_string(repo.path.join("new.txt")).unwrap(),
        "new untracked file\n"
    );
}

#[tokio::test]
async fn protects_ignored_and_untracked_paths_during_restore() {
    let repo = Repo::new();
    repo.write("collides", "in checkpoint");
    let checkpoint = repo.create().await;
    fs::remove_file(repo.path.join("collides")).unwrap();
    fs::create_dir(repo.path.join("collides")).unwrap();
    repo.write(".gitignore", "collides/keep\n");
    repo.write("collides/keep", "ignored and untracked");
    let result = repo.service.restore(id(&checkpoint)).await.unwrap_err();
    assert!(result.message.contains("overwrite a file"));
    assert_eq!(repo.list()[0].label, SAFETY_LABEL);
    assert_eq!(
        fs::read_to_string(repo.path.join("collides/keep")).unwrap(),
        "ignored and untracked"
    );
    fs::remove_file(repo.path.join("collides/keep")).unwrap();
    fs::remove_dir(repo.path.join("collides")).unwrap();
    repo.write(".gitignore", "collides\n");
    repo.write("collides", "ignored exact path");
    let result = repo.service.restore(id(&checkpoint)).await.unwrap_err();
    assert!(result.message.contains("overwrite a file"));
    assert_eq!(
        fs::read_to_string(repo.path.join("collides")).unwrap(),
        "ignored exact path"
    );
}

#[tokio::test]
async fn caps_diff_bytes_and_retains_full_stats() {
    let repo = Repo::new();
    let checkpoint = repo.create().await;
    repo.write("tracked.txt", &format!("{}\n", "界".repeat(DIFF_BYTES)));
    repo.write("new.txt", "also changed\n");
    let diff = repo.service.diff(id(&checkpoint)).await.unwrap();
    assert!(diff.truncated);
    assert!(diff.diff.len() <= DIFF_BYTES);
    assert!(!diff.diff.contains('\u{fffd}'));
    assert_eq!(
        (diff.files_changed, diff.insertions, diff.deletions),
        (2, 2, 1)
    );
}

#[tokio::test]
async fn protects_restore_target_through_history_eviction() {
    let repo = Repo::new();
    let target = repo.create().await;
    let records = (0..(HISTORY_LIMIT * 2)).map(|index| CheckpointRecord {
        id: state_id(),
        session_id: if index < SESSION_LIMIT - 1 {
            target.session_id.clone()
        } else {
            (index / SESSION_LIMIT).to_string()
        },
        ..target.clone()
    });
    let history = records.chain([target.clone()]).collect();
    let (retained, evicted) = bounded_history(history, Some(&target.id));
    assert_eq!(retained.len(), HISTORY_LIMIT);
    assert_eq!(
        retained
            .iter()
            .filter(|entry| entry.session_id == target.session_id)
            .count(),
        SESSION_LIMIT
    );
    assert!(retained.contains(&target));
    assert_eq!(evicted.len(), HISTORY_LIMIT + 1);
}

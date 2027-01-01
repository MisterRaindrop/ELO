use std::{path::Path, process::Stdio, sync::Arc};

use elo_protocol::traits::{CommandOutput, CommandRequest, RemoteEntry, RemoteReadResult};
use tempfile::TempDir;
use tokio::io::AsyncWriteExt;

use super::*;

struct Clear;

#[async_trait]
impl crate::worktrees::CleanupGuard for Clear {
    async fn prepare_sessions(&self, _: &str, _: &str, _: bool) -> CoreResult<()> {
        Ok(())
    }

    async fn ensure_unreferenced(&self, _: &str, _: &str) -> CoreResult<()> {
        Ok(())
    }
}

struct LocalRunner;

#[async_trait]
impl RemoteCommandRunnerApi for LocalRunner {
    async fn exec_command(&self, request: CommandRequest) -> CoreResult<CommandOutput> {
        assert_eq!(request.host_id, "test-host");
        let mut child = tokio::process::Command::new(request.executable)
            .args(request.args)
            .envs(request.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&request.stdin.unwrap())
            .await
            .unwrap();
        let output = child.wait_with_output().await.unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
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

fn git(path: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

fn repo(path: &Path, branch: &str) {
    std::fs::create_dir_all(path).unwrap();
    git(path, &["init", "-b", branch]);
    std::fs::write(path.join("tracked"), branch).unwrap();
    git(path, &["add", "tracked"]);
    git(
        path,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "Initial",
        ],
    );
}

fn path(value: &Path) -> String {
    value.to_str().unwrap().into()
}

fn root() -> (TempDir, std::path::PathBuf) {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().canonicalize().unwrap();
    (directory, root)
}

fn discovery(project: &Path) -> DiscoverRepositoriesRequest {
    DiscoverRepositoriesRequest {
        host_id: "test-host".into(),
        root_path: path(project),
        external_folders: vec![],
        ignore_repositories: vec![],
    }
}

#[tokio::test]
async fn discovers_root_nested_and_submodule_repositories_and_saves_config() {
    let (_temp, root) = root();
    let project = root.join("project");
    repo(&project, "main");
    repo(&project.join("api"), "main");
    repo(&project.join("packages/client"), "trunk");
    repo(&project.join("packages/ignored"), "main");
    repo(&project.join("node_modules/vendor"), "main");
    repo(&project.join("services/deep/skipped"), "main");
    let upstream = root.join("upstream");
    repo(&upstream, "main");
    git(
        &project,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            &path(&upstream),
            "modules/vendor-code",
        ],
    );
    git(
        &upstream,
        &[
            "worktree",
            "add",
            "-b",
            "scratch",
            &path(&project.join("unrelated")),
        ],
    );

    let mut request = discovery(&project);
    request.ignore_repositories.push("packages/ignored".into());
    let found = discover_project_repositories(&LocalRunner, &request)
        .await
        .unwrap();
    assert_eq!(
        found
            .iter()
            .map(|repo| repo.relative_path.as_deref().unwrap())
            .collect::<Vec<_>>(),
        [".", "modules/vendor-code", "api", "packages/client"]
    );
    assert!(found[1].submodule);
    assert_eq!(found[3].default_branch.as_deref(), Some("trunk"));
    let registry = WorktreeRegistry::new(Arc::new(LocalRunner));
    let config = MultiRepoProjectConfig {
        project_id: "demo".into(),
        root_path: path(&project),
        repositories: found,
        external_folders: vec![],
        ignore_repositories: request.ignore_repositories.clone(),
    };
    config.save(&registry, "test-host").await.unwrap();
    assert_eq!(
        MultiRepoProjectConfig::load(&registry, &request)
            .await
            .unwrap(),
        config
    );
    assert_eq!(std::fs::read_dir(project.join(".elo")).unwrap().count(), 1);
}

#[tokio::test]
async fn imports_jsonc_paths_relative_to_the_workspace_file() {
    let (_temp, root) = root();
    let file = root.join("example.code-workspace");
    std::fs::write(
        &file,
        r#"{
        // Relative folders are resolved against this file.
        "folders": [
            {"name": "https://example.com/*test*/", "path": "packages/client",},
            /* another checkout */ {"path":"../shared"},
            {"uri":"vscode-remote://ssh-remote+example/workspace"},
        ],
    }"#,
    )
    .unwrap();
    let folders = parse_code_workspace_folders(
        &LocalRunner,
        &CodeWorkspaceRequest {
            host_id: "test-host".into(),
            workspace_file: path(&file),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        folders,
        [
            path(&root.join("packages/client")),
            path(&root.parent().unwrap().join("shared"))
        ]
    );
}

fn checkout(root: &Path) -> MultiRepoWorktreeRequest {
    let project = root.join("project");
    let api = project.join("api");
    let ui = project.join("packages/UI with spaces");
    repo(&api, "main");
    repo(&ui, "trunk");
    git(&api, &["branch", "release"]);
    git(
        &api,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "Change on main",
        ],
    );
    MultiRepoWorktreeRequest {
        host_id: "test-host".into(),
        root_path: path(&project),
        repository_paths: vec![path(&api), path(&ui)],
        target_root: path(&root.join("workspace")),
        branch_name: "feature/sync".into(),
        base_branch: Some("release".into()),
    }
}

#[tokio::test]
async fn removal_requires_a_cleanup_guard() {
    let (_temp, root) = root();
    let request = checkout(&root);
    let registry = WorktreeRegistry::new(Arc::new(LocalRunner));
    create_multi_repo_worktree(&registry, request.clone())
        .await
        .unwrap();
    let mut request = request;
    // LocalRunner rejects any host command with this ID, including the removal plan.
    request.host_id = "must-not-execute".into();
    let error = remove_multi_repo_worktree(&registry, request.clone())
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Unavailable);
    assert!(Path::new(&request.target_root).exists());
}

#[tokio::test]
async fn creates_status_and_removes_all_worktrees_through_rpc() {
    let (_temp, root) = root();
    let request = checkout(&root);
    let module = WorktreesModule(
        WorktreeRegistry::new(Arc::new(LocalRunner)).with_cleanup_guard(Arc::new(Clear)),
    );
    let created = module
        .handle_rpc(RpcRequest {
            id: "test".into(),
            method: "multi-repo:worktree-create".into(),
            params: json!(&request),
            timeout_ms: None,
        })
        .await;
    assert!(created.ok, "{:?}", created.error);
    let result: MultiRepoWorktree = serde_json::from_value(created.result.unwrap()).unwrap();
    let paths: Vec<_> = result
        .worktrees
        .iter()
        .map(|entry| entry.worktree_path.clone())
        .collect();
    assert_eq!(
        paths,
        [
            path(&root.join("workspace/api")),
            path(&root.join("workspace/packages/UI with spaces"))
        ]
    );
    for (worktree, source, base) in [
        (&paths[0], &request.repository_paths[0], "release"),
        (&paths[1], &request.repository_paths[1], "trunk"),
    ] {
        assert_eq!(
            git(Path::new(worktree), &["branch", "--show-current"]),
            request.branch_name
        );
        assert_eq!(
            git(Path::new(worktree), &["rev-parse", "HEAD"]),
            git(Path::new(source), &["rev-parse", base])
        );
    }
    let dirty = Path::new(&paths[1]).join("dirty");
    std::fs::write(&dirty, "new").unwrap();
    git(Path::new(&paths[1]), &["branch", "--set-upstream-to=trunk"]);
    let statuses = multi_repo_status(
        &LocalRunner,
        &MultiRepoStatusRequest {
            host_id: "test-host".into(),
            repository_paths: paths.clone(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        statuses
            .iter()
            .map(|repo| (repo.dirty_count, repo.ahead, repo.behind))
            .collect::<Vec<_>>(),
        [(0, None, None), (1, Some(0), Some(0))]
    );
    assert!(
        remove_multi_repo_worktree(&module.0, request.clone())
            .await
            .is_err()
    );
    assert!(paths.iter().all(|path| Path::new(path).is_dir()));
    std::fs::remove_file(dirty).unwrap();
    assert_eq!(
        remove_multi_repo_worktree(&module.0, request.clone())
            .await
            .unwrap(),
        result
    );
    assert!(!Path::new(&request.target_root).exists());
    assert!(
        remove_multi_repo_worktree(&module.0, request)
            .await
            .unwrap()
            .worktrees
            .is_empty()
    );
}

#[tokio::test]
async fn rolls_back_worktrees_directories_and_new_branches_after_git_add_fails() {
    let (_temp, root) = root();
    let request = checkout(&root);
    let first = Path::new(&request.repository_paths[0]);
    let second = Path::new(&request.repository_paths[1]);
    git(second, &["checkout", "-b", &request.branch_name]);
    let registry = WorktreeRegistry::new(Arc::new(LocalRunner));
    let error = create_multi_repo_worktree(&registry, request.clone())
        .await
        .unwrap_err();
    assert!(error.message.contains("already"), "{error}");
    assert!(!Path::new(&request.target_root).exists());
    assert_eq!(git(first, &["branch", "--list", &request.branch_name]), "");
    assert_eq!(git(first, &["worktree", "list"]).lines().count(), 1);
    assert_eq!(
        git(second, &["branch", "--show-current"]),
        request.branch_name
    );
}

#[tokio::test]
async fn creates_and_removes_root_with_a_nested_submodule_worktree() {
    let (_temp, root) = root();
    let project = root.join("project");
    let upstream = root.join("upstream");
    repo(&project, "main");
    repo(&upstream, "main");
    git(
        &project,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            &path(&upstream),
            "packages/sub",
        ],
    );
    git(
        &project,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "Add submodule",
        ],
    );
    let request = MultiRepoWorktreeRequest {
        host_id: "test-host".into(),
        root_path: path(&project),
        repository_paths: vec![path(&project.join("packages/sub")), path(&project)],
        target_root: path(&root.join("workspace")),
        branch_name: "feature".into(),
        base_branch: None,
    };
    let registry = WorktreeRegistry::new(Arc::new(LocalRunner)).with_cleanup_guard(Arc::new(Clear));
    let result = create_multi_repo_worktree(&registry, request.clone())
        .await
        .unwrap();
    assert_eq!(result.worktrees[0].worktree_path, request.target_root);
    assert_eq!(
        remove_multi_repo_worktree(&registry, request.clone())
            .await
            .unwrap(),
        result
    );
    assert!(!Path::new(&request.target_root).exists());
}

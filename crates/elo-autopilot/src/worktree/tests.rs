#[path = "../../tests/support/mod.rs"]
mod support;

use super::*;
use crate::config::WorkspaceSettings;
use serde_json::json;
use std::sync::OnceLock;
use support::{LocalRunner, git, init_git};

#[tokio::test]
async fn reservation_conflict_preserves_existing_directory_and_removes_run_refs() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let root = temp.path().join("worktrees");
    std::fs::create_dir(&repo).unwrap();
    init_git(&repo).await;
    let runtime = WorktreeRuntime::new(Arc::new(LocalRunner), root.to_str().unwrap());
    let config = WorkspaceConfig::merge(
        &json!({"path": repo, "location": {"kind": "local"}}),
        WorkspaceSettings::default(),
        None,
        WorkspaceSettings::default(),
    )
    .unwrap();
    let marker = Arc::new(OnceLock::new());
    let error = runtime
        .prepare_with_checkpoint(
            &config,
            "reservation-conflict",
            false,
            &Cancellation::default(),
            {
                let marker = marker.clone();
                move |worktree| {
                    let path = Path::new(worktree.root_path.as_deref().unwrap());
                    // A competing operation arrives after the initial existence check.
                    std::fs::create_dir(path).unwrap();
                    let file = path.join("keep");
                    std::fs::write(&file, "other operation").unwrap();
                    marker.set(file).unwrap();
                    Ok(())
                }
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict, "{error}");
    assert!(!error.message.contains("rollback failed"), "{error}");
    assert_eq!(
        std::fs::read_to_string(marker.get().unwrap()).unwrap(),
        "other operation"
    );
    assert_eq!(
        git(
            &repo,
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/heads",
                "refs/moshi/autopilot",
            ]
        )
        .await,
        "refs/heads/main"
    );
}

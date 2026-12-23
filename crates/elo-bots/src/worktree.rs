use std::{collections::BTreeMap, sync::Arc};

use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    traits::{CommandRequest, RemoteCommandRunnerApi},
};
use serde::{Deserialize, Serialize};

use crate::{conflict, id, require_text};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRequest {
    pub host_id: String,
    pub source_cwd: String,
    pub root: String,
    pub execution_id: String,
}

/// Only a successful creation can issue a cleanup handle.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorktree {
    host_id: String,
    pub repo: String,
    pub source_cwd: String,
    pub path: String,
    pub branch: String,
    pub base: String,
    pub cwd: String,
    // Preserve the original ownership identity even if a caller edits the display fields.
    #[serde(skip)]
    owned: Ownership,
}

#[derive(Debug, Clone)]
struct Ownership {
    repo: String,
    path: String,
    branch: String,
    base: String,
}

#[derive(Clone)]
pub struct WorktreeManager {
    runner: Arc<dyn RemoteCommandRunnerApi>,
}

impl WorktreeManager {
    pub fn new(runner: Arc<dyn RemoteCommandRunnerApi>) -> Self {
        Self { runner }
    }

    pub async fn create(&self, request: WorktreeRequest) -> CoreResult<ManagedWorktree> {
        let manager = self.clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let result = manager.create_inner(request).await;
            if let Err(Ok(worktree)) = sender.send(result) {
                if let Err(error) = manager.remove(&worktree).await {
                    tracing::warn!(%error, path = %worktree.path, "Unable to remove an abandoned worktree");
                }
            }
        });
        receiver
            .await
            .map_err(|_| CoreError::internal("Worktree setup task ended unexpectedly"))?
    }

    async fn create_inner(&self, request: WorktreeRequest) -> CoreResult<ManagedWorktree> {
        require_text(&request.execution_id, "Execution ID", 200)?;
        require_text(&request.host_id, "Host ID", 200)?;
        let source = absolute_path(&request.source_cwd)?;
        let root = absolute_path(&request.root)?;
        let host = &request.host_id;
        let repo = absolute_path(
            &self
                .git(host, &source, &["rev-parse", "--show-toplevel"])
                .await?,
        )?;
        let prefix = self
            .git(host, &source, &["rev-parse", "--show-prefix"])
            .await?;
        let subdirectory = prefix.trim_end_matches('/');
        if subdirectory.starts_with('/')
            || subdirectory
                .split('/')
                .any(|part| part == "." || part == "..")
            || subdirectory.contains(['\\', ':', '\0', '\n', '\r'])
        {
            return Err(CoreError::invalid_argument(
                "Git returned an invalid worktree subdirectory",
            ));
        }
        let base = self
            .git(host, &repo, &["rev-parse", "--verify", "HEAD^{commit}"])
            .await?;
        if !matches!(base.len(), 40 | 64) || !base.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Git returned an invalid object ID",
            ));
        }
        let suffix: String = request
            .execution_id
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-')
            .take(24)
            .collect();
        let name = id(&format!("elo-{suffix}"));
        let path = join(&root, &name);
        let branch = format!("moshi/{name}");
        let cwd = if subdirectory.is_empty() {
            path.clone()
        } else {
            join(&path, subdirectory)
        };
        let record = ManagedWorktree {
            host_id: request.host_id,
            repo: repo.clone(),
            source_cwd: source,
            path: path.clone(),
            branch: branch.clone(),
            base: base.clone(),
            cwd,
            owned: Ownership {
                repo,
                path,
                branch,
                base,
            },
        };
        if let Err(mut setup_error) = self.setup(&record).await {
            if let Err(cleanup_error) = self.cleanup(&record, true).await {
                setup_error
                    .message
                    .push_str(&format!("; rollback incomplete: {}", cleanup_error.message));
            }
            return Err(setup_error);
        }
        Ok(record)
    }

    async fn setup(&self, tree: &ManagedWorktree) -> CoreResult<()> {
        let host = &tree.host_id;
        let ownership = &tree.owned;
        self.git(
            host,
            &ownership.repo,
            &[
                "worktree",
                "add",
                "-b",
                &ownership.branch,
                "--",
                &ownership.path,
                &ownership.base,
            ],
        )
        .await?;
        let actual = self.git(host, &tree.cwd, &["symbolic-ref", "HEAD"]).await?;
        if actual != format!("refs/heads/{}", ownership.branch) {
            return Err(conflict(
                "New worktree did not check out the expected branch",
            ));
        }
        Ok(())
    }

    /// Remove a clean worktree and delete its branch only if it still points at its original base.
    pub async fn remove(&self, tree: &ManagedWorktree) -> CoreResult<()> {
        self.cleanup(tree, false).await
    }

    async fn cleanup(&self, tree: &ManagedWorktree, rollback: bool) -> CoreResult<()> {
        let host = &tree.host_id;
        let Ownership {
            repo,
            path,
            branch,
            base,
        } = &tree.owned;
        let mut args = vec!["worktree", "remove"];
        if rollback {
            args.push("--force");
        }
        args.extend(["--", path]);
        let removal = self.git(host, repo, &args).await;
        // 'add' can fail before any worktree exists. Ask Git instead of guessing by stderr.
        if let Err(error) = removal {
            let listing = self
                .git(host, repo, &["worktree", "list", "--porcelain", "-z"])
                .await?;
            if listing
                .split('\0')
                .any(|line| line.strip_prefix("worktree ") == Some(path))
            {
                return Err(error);
            }
        }
        let reference = format!("refs/heads/{branch}");
        let delete = self
            .git(host, repo, &["update-ref", "-d", &reference, base])
            .await;
        if let Err(error) = delete {
            let refs = self
                .git(
                    host,
                    repo,
                    &["for-each-ref", "--format=%(refname)", &reference],
                )
                .await?;
            if refs.lines().any(|line| line == reference) {
                return Err(error);
            }
        }
        Ok(())
    }

    async fn git(&self, host: &str, cwd: &str, args: &[&str]) -> CoreResult<String> {
        let output = self
            .runner
            .exec_command(CommandRequest {
                host_id: host.into(),
                executable: "git".into(),
                args: args.iter().map(|arg| (*arg).into()).collect(),
                cwd: Some(cwd.into()),
                env: BTreeMap::from([("GIT_TERMINAL_PROMPT".into(), "0".into())]),
                stdin: None,
                timeout_ms: Some(60_000),
            })
            .await?;
        if output.timed_out {
            return Err(CoreError::retryable(
                ErrorCode::Timeout,
                "Git command timed out",
            ));
        }
        if output.exit_code != Some(0) {
            let message: String = String::from_utf8_lossy(&output.stderr)
                .chars()
                .take(2000)
                .collect();
            return Err(CoreError::new(
                ErrorCode::IoError,
                format!("git {} failed: {}", args[0], message.trim()),
            ));
        }
        String::from_utf8(output.stdout)
            .map(|line| line.trim_end_matches(['\r', '\n']).to_owned())
            .map_err(|_| CoreError::new(ErrorCode::ProtocolError, "Git returned non-UTF-8 output"))
    }
}

fn absolute_path(value: &str) -> CoreResult<String> {
    require_text(value, "Worktree path", 4096)?;
    let path = value.replace('\\', "/");
    let windows =
        path.as_bytes().get(1..3) == Some(b":/") && path.as_bytes()[0].is_ascii_alphabetic();
    if !(path.starts_with('/') || windows)
        || path.contains(['\n', '\r'])
        || path.split('/').any(|part| part == "." || part == "..")
    {
        return Err(CoreError::invalid_argument(
            "Expected an absolute worktree path without traversal",
        ));
    }
    Ok(if path == "/" || windows && path.len() == 3 {
        path
    } else {
        path.trim_end_matches('/').into()
    })
}

fn join(base: &str, component: &str) -> String {
    format!("{}/{component}", base.trim_end_matches('/'))
}

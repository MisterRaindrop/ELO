use std::collections::{BTreeSet, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{CommandOutput, RemoteCommandRunnerApi};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{Isolation, Location, WorkspaceConfig};
use crate::process::{Cancellation, ensure_success, request};
use crate::verification::Shell;

const GIT_TIMEOUT: Duration = Duration::from_secs(60);
const SETUP_TIMEOUT: Duration = Duration::from_secs(600);
const INCLUDE_FILE_LIMIT: usize = 2_000;

#[derive(Clone, Copy)]
enum WorktreeDirectory {
    Unreserved,
    Reserved,
    Occupied,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunWorktree {
    pub mode: Isolation,
    pub location: Location,
    pub repo_path: String,
    pub work_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub symlinked: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copied_ignored: Option<usize>,
}

#[derive(Clone)]
pub struct WorktreeRuntime {
    runner: Arc<dyn RemoteCommandRunnerApi>,
    local_root: String,
    remote_root: Option<String>,
    preparing: Arc<Mutex<HashSet<String>>>,
}

impl WorktreeRuntime {
    pub fn new(runner: Arc<dyn RemoteCommandRunnerApi>, local_root: impl Into<String>) -> Self {
        Self {
            runner,
            local_root: local_root.into(),
            remote_root: None,
            preparing: Arc::default(),
        }
    }

    pub fn with_remote_root(mut self, root: impl Into<String>) -> Self {
        self.remote_root = Some(root.into());
        self
    }

    pub async fn prepare(
        &self,
        config: &WorkspaceConfig,
        run_id: &str,
        read_only: bool,
        cancellation: &Cancellation,
    ) -> CoreResult<RunWorktree> {
        self.prepare_with_checkpoint(config, run_id, read_only, cancellation, |_| Ok(()))
            .await
    }

    pub(crate) async fn prepare_with_checkpoint(
        &self,
        config: &WorkspaceConfig,
        run_id: &str,
        read_only: bool,
        cancellation: &Cancellation,
        checkpoint: impl FnOnce(&RunWorktree) -> CoreResult<()> + Send + 'static,
    ) -> CoreResult<RunWorktree> {
        // A dropped request cannot interrupt Git between acquiring refs and
        // cleaning them up. The detached task owns the transaction to completion.
        let runtime = self.clone();
        let config = config.clone();
        let run_id = run_id.to_owned();
        let cancellation = cancellation.clone();
        if !self
            .preparing
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(run_id.clone())
        {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Worktree preparation is already in progress",
            ));
        }
        let preparation = Preparation {
            preparing: self.preparing.clone(),
            run_id: run_id.clone(),
        };
        let (send, receive) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let _preparation = preparation;
            let result = runtime
                .prepare_inner(&config, &run_id, read_only, &cancellation, checkpoint)
                .await;
            if let Err(Ok(worktree)) = send.send(result)
                && let Err(error) = runtime.rollback(&worktree).await
            {
                tracing::error!(run_id, %error, "Autopilot worktree rollback failed after caller disconnected");
            }
        });
        receive
            .await
            .map_err(|_| CoreError::internal("Worktree setup task stopped unexpectedly"))?
    }

    async fn prepare_inner(
        &self,
        config: &WorkspaceConfig,
        run_id: &str,
        read_only: bool,
        cancellation: &Cancellation,
        checkpoint: impl FnOnce(&RunWorktree) -> CoreResult<()>,
    ) -> CoreResult<RunWorktree> {
        cancellation.check()?;
        let location = &config.location;
        let mut worktree = RunWorktree {
            mode: config.isolation,
            location: location.clone(),
            repo_path: config.path.clone(),
            work_path: config.path.clone(),
            root_path: None,
            branch: None,
            base_commit: None,
            owner_ref: None,
            symlinked: Vec::new(),
            copied_ignored: None,
        };
        if read_only || config.isolation == Isolation::DirectLock {
            return Ok(worktree);
        }

        let repo = self
            .git_text(location, &config.path, &["rev-parse", "--show-toplevel"])
            .await?;
        let prefix = self
            .git_text(location, &config.path, &["rev-parse", "--show-prefix"])
            .await?;
        let base = if let Some(branch) = config
            .base_branch
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            let reference = format!("{branch}^{{commit}}");
            self.git_text(
                location,
                &repo,
                &["rev-parse", "--verify", "--end-of-options", &reference],
            )
            .await?
        } else {
            self.git_text(location, &repo, &["rev-parse", "--verify", "HEAD^{commit}"])
                .await?
        };
        if !is_git_oid(&base) {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Invalid Git base commit",
            ));
        }
        let root = match (location.is_local(), self.remote_root.as_deref()) {
            (true, _) => self.local_root.clone(),
            (false, Some(root)) => root.into(),
            (false, None) => format!("{repo}/../.moshi-worktrees"),
        };
        let repo_name = repo
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("repo")
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                    ch
                } else {
                    '-'
                }
            })
            .take(60)
            .collect::<String>();
        let hash = hex::encode(Sha256::digest(run_id.as_bytes()));
        let root = self
            .fs_action(location, &repo, "root", &root, "", "")
            .await?;
        let root = join(
            location,
            root.trim(),
            &format!("{repo_name}-{}", &hash[..8]),
        );
        if !prefix.is_empty() {
            safe_relative(prefix.trim_end_matches('/'))?;
        }
        let work_path = if prefix.is_empty() {
            root.clone()
        } else {
            join(location, &root, prefix.trim_end_matches('/'))
        };
        let branch = format!("moshi/ap-{}", &hash[..8]);
        let owner = format!("refs/moshi/autopilot/{hash}");
        let branch_ref = format!("refs/heads/{branch}");
        worktree.repo_path = repo.clone();
        worktree.root_path = Some(root.clone());
        worktree.work_path = work_path;
        worktree.branch = Some(branch.clone());
        worktree.base_commit = Some(base.clone());
        worktree.owner_ref = Some(owner.clone());

        let exists = self
            .fs_action(location, &repo, "exists", &root, "", "")
            .await?;
        if exists.trim() == "yes" {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                format!("Worktree path already exists: {root}"),
            ));
        }
        cancellation.check()?;
        checkpoint(&worktree)?;
        let mut directory = WorktreeDirectory::Unreserved;
        let mut refs_created = false;
        let result: CoreResult<()> = async {
            self.git_input(
                location,
                &repo,
                &["update-ref", "--stdin"],
                format!("create {branch_ref} {base}\ncreate {owner} {base}\n").into_bytes(),
                &[0],
            )
            .await?;
            refs_created = true;
            cancellation.check()?;
            match self
                .fs_action(location, &repo, "reserve", &root, "", "")
                .await
            {
                Ok(_) => directory = WorktreeDirectory::Reserved,
                Err(error) => {
                    if error.code == ErrorCode::Conflict {
                        directory = WorktreeDirectory::Occupied;
                    }
                    return Err(error);
                }
            }
            self.git_text(location, &repo, &["worktree", "add", "--", &root, &branch])
                .await?;
            cancellation.check()?;
            self.fs_action(
                location,
                &root,
                "workdir",
                &root,
                "",
                prefix.trim_end_matches('/'),
            )
            .await?;
            let (symlinked, copied_ignored) = self.setup(config, &worktree, cancellation).await?;
            worktree.symlinked = symlinked;
            worktree.copied_ignored = Some(copied_ignored);
            Ok(())
        }
        .await;
        if let Err(error) = result {
            // Even a transport error may have come after Git updated the refs.
            // An existing owner ref on a rejected create belongs to another
            // attempt. A definite Git conflict never triggers cleanup.
            if refs_created || error.code != ErrorCode::Conflict {
                let mut cleanup = self.rollback_inner(&worktree, directory).await;
                if cleanup.as_ref().is_err_and(|e| {
                    e.retryable
                        || matches!(
                            e.code,
                            ErrorCode::IoError | ErrorCode::Unavailable | ErrorCode::Timeout
                        )
                }) {
                    cleanup = self.rollback_inner(&worktree, directory).await;
                }
                if let Err(rollback) = cleanup {
                    return Err(CoreError::new(
                        error.code,
                        format!(
                            "{} (worktree rollback failed: {})",
                            error.message, rollback.message
                        ),
                    ));
                }
            }
            return Err(error);
        }
        Ok(worktree)
    }

    async fn setup(
        &self,
        config: &WorkspaceConfig,
        worktree: &RunWorktree,
        cancellation: &Cancellation,
    ) -> CoreResult<(Vec<String>, usize)> {
        let location = &config.location;
        let mut symlinked = Vec::new();
        let root = worktree.root_path.as_deref().expect("worktree root");
        for rel_path in &config.symlinks {
            cancellation.check()?;
            let path = safe_relative(rel_path)?;
            if self
                .fs_action(
                    location,
                    root,
                    "link",
                    &config.path,
                    &worktree.work_path,
                    &path,
                )
                .await?
                .trim()
                == "yes"
            {
                symlinked.push(path);
            }
        }
        for rel_path in &config.copy_files {
            cancellation.check()?;
            let path = safe_relative(rel_path)?;
            self.fs_action(
                location,
                root,
                "copy",
                &config.path,
                &worktree.work_path,
                &path,
            )
            .await?;
        }
        let ignored = self.ignored_files(config, &worktree.repo_path).await?;
        let mut copied_ignored = 0;
        for path in ignored {
            cancellation.check()?;
            if self
                .fs_action(location, root, "copy", &worktree.repo_path, root, &path)
                .await?
                .trim()
                == "yes"
            {
                copied_ignored += 1;
            }
        }
        for script in config
            .setup_commands
            .iter()
            .map(|cmd| cmd.trim())
            .filter(|cmd| !cmd.is_empty())
        {
            cancellation.check()?;
            let shell = if location.is_local() {
                Shell::local()
            } else {
                Shell::Posix
            };
            let (program, args) = shell.invocation(script);
            let output = self
                .runner
                .exec_command(request(
                    location,
                    &worktree.work_path,
                    &program,
                    args,
                    SETUP_TIMEOUT,
                ))
                .await?;
            ensure_success(&output, "Worktree setup command")?;
        }
        cancellation.check()?;
        Ok((symlinked, copied_ignored))
    }

    async fn ignored_files(&self, config: &WorkspaceConfig, repo: &str) -> CoreResult<Vec<String>> {
        let location = &config.location;
        let mut candidates = BTreeSet::new();
        let include = join(location, repo, ".worktreeinclude");
        if self
            .fs_action(location, repo, "exists", &include, "", "")
            .await?
            .trim()
            == "yes"
        {
            candidates.extend(nul_paths(
                self.git_bytes(
                    location,
                    repo,
                    &[
                        "ls-files",
                        "--others",
                        "--ignored",
                        "--exclude-from=.worktreeinclude",
                        "-z",
                    ],
                )
                .await?,
            )?);
        }
        let excludes: Vec<_> = config
            .copy_ignored
            .iter()
            .map(|pattern| pattern.trim())
            .filter(|p| !p.is_empty())
            .map(|pattern| format!("--exclude={pattern}"))
            .collect();
        if !excludes.is_empty() {
            let args: Vec<_> = ["ls-files", "--others", "--ignored", "-z"]
                .into_iter()
                .chain(excludes.iter().map(String::as_str))
                .collect();
            candidates.extend(nul_paths(self.git_bytes(location, repo, &args).await?)?);
        }
        if candidates.is_empty() {
            return Ok(Vec::new());
        }
        let input = candidates
            .into_iter()
            .flat_map(|path| path.into_bytes().into_iter().chain([0]))
            .collect();
        let output = self
            .git_input(
                location,
                repo,
                &["check-ignore", "-z", "--stdin"],
                input,
                &[0, 1],
            )
            .await?;
        let files = nul_paths(output.stdout)?;
        if files.len() > INCLUDE_FILE_LIMIT {
            return Err(CoreError::invalid_argument(format!(
                "copyIgnored matched more than {INCLUDE_FILE_LIMIT} files"
            )));
        }
        files.iter().map(|path| safe_relative(path)).collect()
    }

    /// Remove an owned worktree and its branch after preparation fails.
    /// Repeated calls are safe. The ownership ref prevents deleting preexisting branches.
    pub async fn rollback(&self, worktree: &RunWorktree) -> CoreResult<()> {
        self.rollback_inner(worktree, WorktreeDirectory::Unreserved)
            .await
    }

    async fn rollback_inner(
        &self,
        worktree: &RunWorktree,
        directory: WorktreeDirectory,
    ) -> CoreResult<()> {
        let (Some(root), Some(branch), Some(base), Some(owner)) = (
            &worktree.root_path,
            &worktree.branch,
            &worktree.base_commit,
            &worktree.owner_ref,
        ) else {
            return Ok(());
        };
        let Some(hash) = owner.strip_prefix("refs/moshi/autopilot/") else {
            return Err(CoreError::invalid_argument("Invalid Git ownership ref"));
        };
        if hash.len() != 64
            || !hash.bytes().all(|b| b.is_ascii_hexdigit())
            || branch != &format!("moshi/ap-{}", &hash[..8])
            || !is_git_oid(base)
        {
            return Err(CoreError::invalid_argument(
                "Invalid Git worktree ownership record",
            ));
        }
        let location = &worktree.location;
        let repo = &worktree.repo_path;
        if equivalent_path(location, root, repo) {
            return Err(CoreError::forbidden(
                "Refusing to remove the main repository",
            ));
        }
        let branch_ref = format!("refs/heads/{branch}");
        let owner_tip = self.read_ref(location, repo, owner).await?;
        if owner_tip.is_empty() {
            return Ok(());
        }
        if &owner_tip != base {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Worktree ownership ref changed",
            ));
        }
        // A conflict keeps the persisted setup record and both refs for recovery.
        let tip = self.read_ref(location, repo, &branch_ref).await?;
        if !tip.is_empty() && &tip != base {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Run branch moved since creation; worktree preserved",
            ));
        }
        if matches!(directory, WorktreeDirectory::Occupied) {
            // Reservation failed before Git could check out the run branch.
            return self
                .delete_refs(location, repo, Some(&branch_ref), owner, base)
                .await;
        }

        let listing = self
            .git_bytes(location, repo, &["worktree", "list", "--porcelain", "-z"])
            .await?;
        let listing = String::from_utf8(listing).map_err(|_| {
            CoreError::new(ErrorCode::ProtocolError, "Invalid Git worktree listing")
        })?;
        let mut registered = false;
        for entry in listing.split("\0\0") {
            let mut fields = entry.split('\0');
            let path = fields
                .next()
                .and_then(|path| path.strip_prefix("worktree "));
            let ref_name = fields.find_map(|field| field.strip_prefix("branch "));
            if path.is_some_and(|path| equivalent_path(location, path, root)) {
                if ref_name != Some(&branch_ref) {
                    return Err(CoreError::new(
                        ErrorCode::Conflict,
                        "Run worktree HEAD is detached or on another branch; worktree preserved",
                    ));
                }
                registered = true;
            } else if ref_name == Some(&branch_ref) {
                return Err(CoreError::new(
                    ErrorCode::Conflict,
                    "The run branch is checked out in another worktree",
                ));
            }
        }

        if registered {
            self.git_text(
                location,
                repo,
                &["worktree", "remove", "--force", "--force", "--", root],
            )
            .await?;
        } else if matches!(directory, WorktreeDirectory::Reserved) {
            self.fs_action(location, repo, "remove-reserved", root, "", "")
                .await?;
        } else if self
            .fs_action(location, repo, "exists", root, "", "")
            .await?
            .trim()
            == "yes"
        {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Unregistered path occupies the worktree",
            ));
        }

        self.delete_refs(
            location,
            repo,
            (!tip.is_empty()).then_some(branch_ref.as_str()),
            owner,
            base,
        )
        .await
    }

    async fn delete_refs(
        &self,
        location: &Location,
        repo: &str,
        branch_ref: Option<&str>,
        owner: &str,
        base: &str,
    ) -> CoreResult<()> {
        let mut deletes = String::new();
        if let Some(branch_ref) = branch_ref {
            deletes.push_str(&format!("delete {branch_ref} {base}\n"));
        }
        deletes.push_str(&format!("delete {owner} {base}\n"));
        self.git_input(
            location,
            repo,
            &["update-ref", "--stdin"],
            deletes.into_bytes(),
            &[0],
        )
        .await?;
        Ok(())
    }

    pub async fn has_changes(&self, worktree: &RunWorktree) -> CoreResult<bool> {
        Ok(!self
            .git_text(
                &worktree.location,
                &worktree.work_path,
                &["status", "--porcelain", "--untracked-files=all"],
            )
            .await?
            .is_empty())
    }

    async fn read_ref(&self, location: &Location, repo: &str, name: &str) -> CoreResult<String> {
        let out = self
            .git_input(
                location,
                repo,
                &["rev-parse", "--verify", "--quiet", name],
                Vec::new(),
                &[0, 1],
            )
            .await?;
        Ok(decode_text(out.stdout)?.trim().into())
    }

    async fn git_input(
        &self,
        location: &Location,
        cwd: &str,
        args: &[&str],
        input: Vec<u8>,
        allowed: &[i32],
    ) -> CoreResult<CommandOutput> {
        let mut req = request(
            location,
            cwd,
            "git",
            args.iter().map(|arg| (*arg).into()).collect(),
            GIT_TIMEOUT,
        );
        req.stdin = (!input.is_empty()).then_some(input);
        req.env.insert("LC_ALL".into(), "C".into());
        let output = self.runner.exec_command(req).await?;
        if !output.timed_out && output.exit_code.is_some_and(|code| allowed.contains(&code)) {
            return Ok(output);
        }
        if args == ["update-ref", "--stdin"]
            && String::from_utf8_lossy(&output.stderr).contains("reference already exists")
        {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Git worktree ownership or branch already exists",
            ));
        }
        ensure_success(&output, "Git worktree command")?;
        Ok(output)
    }

    async fn git_bytes(
        &self,
        location: &Location,
        cwd: &str,
        args: &[&str],
    ) -> CoreResult<Vec<u8>> {
        self.git_input(location, cwd, args, Vec::new(), &[0])
            .await
            .map(|output| output.stdout)
    }

    async fn git_text(&self, location: &Location, cwd: &str, args: &[&str]) -> CoreResult<String> {
        decode_text(self.git_bytes(location, cwd, args).await?)
            .map(|s| s.trim_end_matches(['\r', '\n']).to_owned())
    }

    async fn fs_action(
        &self,
        location: &Location,
        cwd: &str,
        action: &str,
        source: &str,
        target: &str,
        relative: &str,
    ) -> CoreResult<String> {
        let mut req = if cfg!(windows) && location.is_local() {
            let (exe, args) = Shell::PowerShell.invocation(include_str!("worktree_files.ps1"));
            request(location, cwd, &exe, args, GIT_TIMEOUT)
        } else {
            request(
                location,
                cwd,
                "sh",
                vec!["-ec".into(), include_str!("worktree_files.sh").into()],
                GIT_TIMEOUT,
            )
        };
        req.env.extend([
            ("ELO_AP_ACTION".into(), action.into()),
            ("ELO_AP_SOURCE".into(), source.into()),
            ("ELO_AP_TARGET".into(), target.into()),
            ("ELO_AP_RELATIVE".into(), relative.into()),
        ]);
        let output = self.runner.exec_command(req).await?;
        ensure_success(&output, "Worktree filesystem operation")?;
        let stdout = decode_text(output.stdout)?;
        if action == "reserve" && stdout.trim() == "conflict" {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                format!("Worktree path already exists: {source}"),
            ));
        }
        Ok(stdout)
    }
}

struct Preparation {
    preparing: Arc<Mutex<HashSet<String>>>,
    run_id: String,
}

impl Drop for Preparation {
    fn drop(&mut self) {
        self.preparing
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.run_id);
    }
}

fn decode_text(bytes: Vec<u8>) -> CoreResult<String> {
    String::from_utf8(bytes)
        .map_err(|_| CoreError::new(ErrorCode::ProtocolError, "Invalid UTF-8 from worktree host"))
}

fn nul_paths(bytes: Vec<u8>) -> CoreResult<Vec<String>> {
    Ok(decode_text(bytes)?
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect())
}

fn is_git_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn safe_relative(path: &str) -> CoreResult<String> {
    let normalized = path.replace('\\', "/");
    if normalized.contains(['\0', ':', '\n', '\r'])
        || normalized.split('/').any(|part| {
            part.is_empty()
                || part == "."
                || part == ".."
                || part
                    .trim_end_matches(['.', ' '])
                    .eq_ignore_ascii_case(".git")
                || part.ends_with(['.', ' '])
        })
    {
        return Err(CoreError::invalid_argument(format!(
            "Unsafe worktree path: {path}"
        )));
    }
    Ok(normalized)
}

fn equivalent_path(location: &Location, a: &str, b: &str) -> bool {
    if cfg!(windows) && location.is_local() {
        a.replace('\\', "/")
            .eq_ignore_ascii_case(&b.replace('\\', "/"))
    } else {
        a == b
    }
}

fn join(location: &Location, parent: &str, child: &str) -> String {
    if location.is_local() {
        Path::new(parent).join(child).to_string_lossy().into_owned()
    } else {
        format!("{}/{child}", parent.trim_end_matches('/'))
    }
}

#[cfg(test)]
mod tests;

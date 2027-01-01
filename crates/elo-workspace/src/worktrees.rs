use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{CommandOutput, RemoteCommandRunnerApi};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, MutexGuard};

use crate::{checkpoints::ShadowCheckpointsService, pr_review::PrReviewStateService};
use crate::{command, command_stdout, host_id, protocol_error};

const GIT_TIMEOUT: u64 = 30_000;
const PROBE_DIRECTORY: &str = r#"
import os, stat, sys
try:
    mode = os.lstat(sys.argv[1]).st_mode
except FileNotFoundError:
    print("missing")
else:
    print("directory" if stat.S_ISDIR(mode) else "other")
"#;
static MUTATION: Mutex<()> = Mutex::const_new(());

/// Cleanup, reuse and Bot bindings in this process share this lock. A Bot that
/// binds a worktree directly should hold it while validating and saving the binding.
pub async fn lock_worktree_mutations() -> MutexGuard<'static, ()> {
    MUTATION.lock().await
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeEntry {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub main: bool,
    pub bare: bool,
    pub detached: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub prune_reason: Option<String>,
}

fn worktree_output_error() -> CoreError {
    protocol_error("Incomplete or ambiguous Git worktree registry")
}

fn valid_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn windows_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    value.starts_with("\\\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

fn path_key(value: &str) -> String {
    if windows_path(value) || value.starts_with("//") {
        value
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase()
    } else if value == "/" {
        value.into()
    } else {
        value.trim_end_matches('/').into()
    }
}

fn absolute_path(value: &str) -> bool {
    if value.contains('\0') || value.len() > 32_768 {
        return false;
    }
    let key = path_key(value);
    (value.starts_with('/') || windows_path(value))
        && !key.split('/').any(|part| matches!(part, "." | ".."))
}

fn within(path: &str, root: &str) -> bool {
    let path = path_key(path);
    let root = path_key(root);
    path == root
        || path
            .strip_prefix(&root)
            .is_some_and(|tail| root.ends_with('/') || tail.starts_with('/'))
}

fn parent_directory(path: &str) -> Option<String> {
    let key = if windows_path(path) {
        path.replace('\\', "/")
    } else {
        path.into()
    };
    let (parent, name) = key.trim_end_matches('/').rsplit_once('/')?;
    if name.is_empty()
        || (key.starts_with("//")
            && parent
                .strip_prefix("//")
                .is_none_or(|path| path.split('/').count() < 2))
    {
        return None;
    }
    Some(
        if parent.is_empty() || (parent.ends_with(':') && parent.len() == 2) {
            format!("{parent}/")
        } else {
            parent.into()
        },
    )
}

fn resolve_backlink(admin: &str, backlink: &str) -> Option<String> {
    if absolute_path(backlink) {
        return Some(backlink.into());
    }
    if backlink.is_empty() || backlink.starts_with(['/', '\\']) || backlink.contains([':', '\0']) {
        return None;
    }
    let windows = windows_path(admin) || admin.starts_with("//");
    let relative = if windows {
        backlink.replace('\\', "/")
    } else {
        backlink.into()
    };
    let mut result = if windows {
        admin.replace('\\', "/")
    } else {
        admin.into()
    };
    for part in relative.split('/') {
        match part {
            "" | "." => {}
            ".." => result = parent_directory(&result)?,
            name => {
                if !result.ends_with('/') {
                    result.push('/');
                }
                result.push_str(name);
            }
        }
    }
    Some(result)
}

fn unquote_git(value: &str) -> CoreResult<String> {
    if !value.starts_with('"') {
        return Ok(value.into());
    }
    let encoded = value
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .ok_or_else(worktree_output_error)?;
    let mut decoded = Vec::new();
    let mut bytes = encoded.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'\\' {
            decoded.push(byte);
            continue;
        }
        let escaped = bytes.next().ok_or_else(worktree_output_error)?;
        decoded.push(match escaped {
            b'\\' | b'"' => escaped,
            b'a' => 7,
            b'b' => 8,
            b't' => 9,
            b'n' => 10,
            b'v' => 11,
            b'f' => 12,
            b'r' => 13,
            b'0'..=b'3' => {
                let mut number = escaped - b'0';
                for _ in 0..2 {
                    let digit = bytes
                        .next()
                        .filter(|b| matches!(b, b'0'..=b'7'))
                        .ok_or_else(worktree_output_error)?;
                    number = number * 8 + digit - b'0';
                }
                number
            }
            _ => return Err(worktree_output_error()),
        });
    }
    String::from_utf8(decoded).map_err(|_| worktree_output_error())
}

/// Accepts Git's NUL-delimited format and the quoted line format of older Git.
pub fn parse_worktree_porcelain(output: impl AsRef<[u8]>) -> CoreResult<Vec<WorktreeEntry>> {
    let output = std::str::from_utf8(output.as_ref()).map_err(|_| worktree_output_error())?;
    let nul = output.contains('\0');
    if nul && !output.ends_with("\0\0") {
        return Err(worktree_output_error());
    }
    let mut entries = Vec::new();
    let mut entry: Option<WorktreeEntry> = None;
    let mut seen = HashSet::new();
    let mut paths = HashSet::new();
    let mut flush = |entry: &mut Option<WorktreeEntry>| -> CoreResult<()> {
        if let Some(mut value) = entry.take() {
            value.main = entries.is_empty();
            if !paths.insert(path_key(&value.path))
                || (value.bare
                    && (!value.main
                        || value.head.is_some()
                        || value.branch.is_some()
                        || value.detached))
                || (!value.bare
                    && (value.head.is_none() || (value.branch.is_some() == value.detached)))
            {
                return Err(worktree_output_error());
            }
            entries.push(value);
        }
        Ok(())
    };
    for line in output.split(if nul { '\0' } else { '\n' }) {
        let line = if nul {
            line
        } else {
            line.strip_suffix('\r').unwrap_or(line)
        };
        if line.is_empty() {
            flush(&mut entry)?;
            seen.clear();
            continue;
        }
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        if !seen.insert(key) {
            return Err(worktree_output_error());
        }
        let decode = |s: &str| if nul { Ok(s.into()) } else { unquote_git(s) };
        if key == "worktree" && entry.is_none() {
            let path = decode(value)?;
            if !absolute_path(&path) {
                return Err(worktree_output_error());
            }
            entry = Some(WorktreeEntry {
                path,
                ..Default::default()
            });
            continue;
        }
        let entry = entry.as_mut().ok_or_else(worktree_output_error)?;
        match key {
            "HEAD" if valid_oid(value) => entry.head = Some(value.into()),
            "branch" if valid_branch(value) => entry.branch = Some(value.into()),
            "bare" if value.is_empty() => entry.bare = true,
            "detached" if value.is_empty() => entry.detached = true,
            "locked" => {
                entry.locked = true;
                entry.lock_reason = (!value.is_empty()).then(|| decode(value)).transpose()?;
            }
            "prunable" => {
                entry.prunable = true;
                entry.prune_reason = (!value.is_empty()).then(|| decode(value)).transpose()?;
            }
            // Unknown registry fields could add a safety restriction.
            _ => return Err(worktree_output_error()),
        }
    }
    flush(&mut entry)?;
    if entries.is_empty() {
        return Err(worktree_output_error());
    }
    Ok(entries)
}

fn valid_branch(value: &str) -> bool {
    value.strip_prefix("refs/heads/").is_some_and(|name| {
        !name.is_empty()
            && !name.ends_with('.')
            && !name.contains("..")
            && !name.contains("@{")
            && !name
                .chars()
                .any(|c| c.is_control() || " ~^:?*[\\".contains(c))
            && name
                .split('/')
                .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStatus {
    pub dirty: bool,
    pub upstream: Option<String>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryOverview {
    pub common_dir: String,
    pub directories: BTreeMap<String, String>,
    pub worktrees: Vec<WorktreeEntry>,
    pub status: BTreeMap<String, WorktreeStatus>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewRequest {
    pub host_id: String,
    pub directories: Vec<String>,
    #[serde(default)]
    pub shown_worktrees: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReuseRequest {
    pub host_id: String,
    pub repository: String,
    pub path: String,
    pub branch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupRequest {
    pub host_id: String,
    pub repository: String,
    pub path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckoutState {
    Present,
    StaleMissing,
    StaleEmpty,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupPlan {
    pub entry: WorktreeEntry,
    pub state: CheckoutState,
    pub token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveRequest {
    #[serde(flatten)]
    pub target: CleanupRequest,
    pub token: String,
    #[serde(default)]
    pub end_sessions: bool,
}

/// The integration owns live session and Bot state. Calls run under the mutation lock.
#[async_trait]
pub trait CleanupGuard: Send + Sync {
    async fn prepare_sessions(
        &self,
        host_id: &str,
        path: &str,
        end_sessions: bool,
    ) -> CoreResult<()>;
    async fn ensure_unreferenced(&self, host_id: &str, path: &str) -> CoreResult<()>;
}

#[derive(Clone)]
pub struct WorktreeRegistry {
    pub(crate) runner: Arc<dyn RemoteCommandRunnerApi>,
    pub(crate) guard: Option<Arc<dyn CleanupGuard>>,
    pub(crate) checkpoints: Option<ShadowCheckpointsService>,
    pub(crate) pr_review: Option<PrReviewStateService>,
}

impl WorktreeRegistry {
    pub fn new(runner: Arc<dyn RemoteCommandRunnerApi>) -> Self {
        Self {
            runner,
            guard: None,
            checkpoints: None,
            pr_review: None,
        }
    }

    pub fn with_review_state(mut self, data_directory: &Path) -> Self {
        self.checkpoints = Some(ShadowCheckpointsService::new(
            self.runner.clone(),
            data_directory,
        ));
        self.pr_review = Some(PrReviewStateService::new(data_directory));
        self
    }

    pub fn with_cleanup_guard(mut self, guard: Arc<dyn CleanupGuard>) -> Self {
        self.guard = Some(guard);
        self
    }

    async fn git(&self, host: &str, args: &[&str]) -> CoreResult<CommandOutput> {
        let mut req = command(host, "git", args.iter().copied(), GIT_TIMEOUT);
        req.env.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
        req.env.insert("LC_ALL".into(), "C".into());
        self.runner.exec_command(req).await
    }

    async fn common_dir(&self, host: &str, directory: &str) -> CoreResult<String> {
        self.rev_parse(host, directory, "--git-common-dir").await
    }

    async fn rev_parse(&self, host: &str, directory: &str, field: &str) -> CoreResult<String> {
        let args = [
            "-C",
            directory,
            "rev-parse",
            "--path-format=absolute",
            field,
        ];
        git_path(self.git(host, &args).await?)
    }

    async fn list_common(&self, host: &str, common: &str) -> CoreResult<Vec<WorktreeEntry>> {
        let arg = format!("--git-dir={common}");
        let mut output = self
            .git(host, &[&arg, "worktree", "list", "--porcelain", "-z"])
            .await?;
        if !output.timed_out
            && output.exit_code == Some(129)
            && String::from_utf8_lossy(&output.stderr).contains("unknown switch")
        {
            output = self
                .git(host, &[&arg, "worktree", "list", "--porcelain"])
                .await?;
        } else if !output.timed_out && output.exit_code == Some(0) && !output.stdout.contains(&0) {
            return Err(worktree_output_error());
        }
        parse_worktree_porcelain(command_stdout(
            output,
            "Could not read Git worktree registry",
        )?)
    }

    pub async fn list(&self, host: &str, repository: &str) -> CoreResult<Vec<WorktreeEntry>> {
        validate_target(host, repository)?;
        let common = self.common_dir(host, repository).await?;
        self.list_common(host, &common).await
    }

    pub async fn overview(&self, request: OverviewRequest) -> CoreResult<Vec<RepositoryOverview>> {
        host_id(&request.host_id)?;
        if request.directories.len() > 300 || request.shown_worktrees.len() > 200 {
            return Err(CoreError::invalid_argument("Too many worktree paths"));
        }
        let host = &request.host_id;
        let shown: HashSet<_> = request
            .shown_worktrees
            .iter()
            .map(|path| path_key(path))
            .collect();
        let mut repositories = BTreeMap::new();
        for directory in request.directories.into_iter().collect::<HashSet<_>>() {
            validate_target(host, &directory)?;
            match self
                .git(host, &["-C", &directory, "rev-parse", "--show-toplevel"])
                .await?
            {
                result if result.exit_code == Some(128) && !result.timed_out => continue,
                result => {
                    let top = git_path(result)?;
                    let common = self.common_dir(host, &top).await?;
                    repositories
                        .entry(common)
                        .or_insert_with(BTreeMap::new)
                        .insert(directory, top);
                }
            }
        }
        let mut overviews = Vec::new();
        for (common_dir, directories) in repositories {
            let worktrees = self.list_common(host, &common_dir).await?;
            let tops: HashSet<_> = directories.values().map(|path| path_key(path)).collect();
            let mut status = BTreeMap::new();
            for entry in worktrees
                .iter()
                .filter(|entry| {
                    !entry.bare
                        && !entry.prunable
                        && (entry.main
                            || shown.contains(&path_key(&entry.path))
                            || tops.contains(&path_key(&entry.path)))
                })
                .take(40)
            {
                if let Ok(value) = self.status(host, &entry.path).await {
                    status.insert(entry.path.clone(), value);
                }
            }
            overviews.push(RepositoryOverview {
                common_dir,
                directories,
                worktrees,
                status,
            });
        }
        Ok(overviews)
    }

    async fn status(&self, host: &str, path: &str) -> CoreResult<WorktreeStatus> {
        let output = self
            .git(
                host,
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
            )
            .await?;
        let output = command_stdout(output, "Could not read worktree status")?;
        let mut status = WorktreeStatus {
            dirty: false,
            upstream: None,
            ahead: None,
            behind: None,
        };
        for line in output
            .split(|&byte| byte == 0)
            .filter(|line| !line.is_empty())
        {
            if let Some(value) = line.strip_prefix(b"# branch.upstream ") {
                status.upstream = Some(String::from_utf8_lossy(value).into_owned());
            } else if let Some(value) = line.strip_prefix(b"# branch.ab +") {
                if let Some((ahead, behind)) = String::from_utf8_lossy(value).split_once(" -") {
                    status.ahead = ahead.parse().ok();
                    status.behind = behind.parse().ok();
                }
            } else if !line.starts_with(b"# ") {
                status.dirty = true;
            }
        }
        Ok(status)
    }

    /// A unique, live registry entry with a verified administrative backlink is reusable.
    pub async fn reuse(&self, request: ReuseRequest) -> CoreResult<WorktreeEntry> {
        validate_target(&request.host_id, &request.repository)?;
        validate_target(&request.host_id, &request.path)?;
        let branch = if request.branch.starts_with("refs/heads/") {
            request.branch
        } else {
            format!("refs/heads/{}", request.branch)
        };
        if !valid_branch(&branch) {
            return Err(CoreError::invalid_argument("Invalid worktree branch"));
        }
        let _held = lock_worktree_mutations().await;
        let host = &request.host_id;
        let common = self.common_dir(host, &request.repository).await?;
        let entries = self.list_common(host, &common).await?;
        let mut matches = entries
            .into_iter()
            .filter(|entry| entry.branch.as_deref() == Some(&branch));
        let entry = matches
            .next()
            .ok_or_else(|| conflict("Branch has no registered worktree"))?;
        if matches.next().is_some()
            || entry.main
            || entry.prunable
            || path_key(&entry.path) != path_key(&request.path)
        {
            return Err(conflict("Branch has a conflicting worktree registration"));
        }
        self.verify_link(host, &common, &entry).await?;
        let symbolic = self
            .git(
                host,
                &["-C", &entry.path, "symbolic-ref", "--quiet", "HEAD"],
            )
            .await?;
        if single_line(command_stdout(symbolic, "Could not check worktree branch")?)? != branch {
            return Err(conflict("Worktree branch changed"));
        }
        Ok(entry)
    }

    async fn verify_link(&self, host: &str, common: &str, entry: &WorktreeEntry) -> CoreResult<()> {
        let top = self.rev_parse(host, &entry.path, "--show-toplevel").await?;
        let owner = self.common_dir(host, &entry.path).await?;
        let admin = self
            .rev_parse(host, &entry.path, "--absolute-git-dir")
            .await?;
        let admin_root = format!("{}/worktrees", common.trim_end_matches(['/', '\\']));
        if path_key(&top) != path_key(&entry.path)
            || path_key(&owner) != path_key(common)
            || !within(&admin, &admin_root)
            || path_key(&admin) == path_key(&admin_root)
        {
            return Err(conflict("Worktree no longer belongs to this repository"));
        }
        let backlink = self
            .runner
            .read_file_chunk(host, &format!("{admin}/gitdir"), 0, 32_769)
            .await?;
        if !backlink.eof || backlink.data.len() > 32_768 {
            return Err(conflict("Incomplete worktree administrative backlink"));
        }
        let expected = format!("{}/.git", entry.path.trim_end_matches(['/', '\\']));
        let target = backlink.data.strip_suffix('\n').unwrap_or(&backlink.data);
        let target = target.strip_suffix('\r').unwrap_or(target);
        if resolve_backlink(&admin, target)
            .is_none_or(|target| path_key(&target) != path_key(&expected))
        {
            return Err(conflict("Worktree administrative backlink does not match"));
        }
        Ok(())
    }

    async fn checkout_state(&self, host: &str, entry: &WorktreeEntry) -> CoreResult<CheckoutState> {
        let parent =
            parent_directory(&entry.path).ok_or_else(|| conflict("Protected worktree path"))?;
        let listing = self
            .runner
            .list_directory(host, &parent, false, None, None)
            .await;
        let (entries, truncated) = match listing {
            Ok(listing) => listing,
            Err(error) if error.code == ErrorCode::NotFound => {
                return Ok(CheckoutState::StaleMissing);
            }
            Err(error) => return Err(error),
        };
        let path = path_key(&entry.path);
        let found = entries.iter().find(|child| path_key(&child.path) == path);
        match found {
            Some(child) if !child.is_dir => {
                return Err(conflict("Worktree path is not a directory"));
            }
            None if !truncated => return Ok(CheckoutState::StaleMissing),
            None => {
                let probe = command(
                    host,
                    "python3",
                    ["-I", "-B", "-c", PROBE_DIRECTORY, &entry.path],
                    GIT_TIMEOUT,
                );
                let output = self.runner.exec_command(probe).await?;
                match single_line(command_stdout(output, "Could not probe worktree path")?)?
                    .as_str()
                {
                    "missing" => return Ok(CheckoutState::StaleMissing),
                    "directory" => {}
                    _ => return Err(conflict("Could not establish the worktree directory state")),
                }
            }
            Some(_) => {}
        }
        if !entry.prunable {
            return Ok(CheckoutState::Present);
        }
        let (entries, truncated) = self
            .runner
            .list_directory(host, &entry.path, false, None, Some(1))
            .await?;
        if !truncated && entries.is_empty() {
            Ok(CheckoutState::StaleEmpty)
        } else {
            Err(conflict("Prunable worktree directory still holds files"))
        }
    }

    async fn inspect_cleanup(
        &self,
        request: &CleanupRequest,
        common: &str,
    ) -> CoreResult<CleanupPlan> {
        let host = &request.host_id;
        let entries = self.list_common(host, common).await?;
        let path = path_key(&request.path);
        let target = entries
            .iter()
            .find(|entry| path_key(&entry.path) == path)
            .ok_or_else(|| CoreError::not_found("Worktree is no longer registered"))?;
        if target.main
            || target.bare
            || target.locked
            || entries
                .iter()
                .any(|other| other.path != target.path && within(&other.path, &target.path))
        {
            return Err(conflict("Worktree is protected by the Git registry"));
        }
        let state = self.checkout_state(host, target).await?;
        if state == CheckoutState::Present {
            self.verify_link(host, common, target).await?;
            let status = self
                .git(
                    host,
                    &[
                        "-C",
                        &target.path,
                        "status",
                        "--porcelain=v1",
                        "-z",
                        "--untracked-files=all",
                        "--ignored",
                        "--ignore-submodules=none",
                    ],
                )
                .await?;
            if !command_stdout(status, "Could not verify a clean worktree")?.is_empty() {
                return Err(conflict(
                    "Worktree has tracked, untracked, or ignored changes",
                ));
            }
        }
        let git_dir = format!("--git-dir={common}");
        let head = target.head.as_deref().ok_or_else(worktree_output_error)?;
        let refs = self
            .git(
                host,
                &[
                    &git_dir,
                    "for-each-ref",
                    "--count=1",
                    "--format=%(refname)",
                    "--contains",
                    head,
                    "refs/heads",
                    "refs/remotes",
                    "refs/tags",
                ],
            )
            .await?;
        let refs = command_stdout(
            refs,
            "Could not verify that a ref preserves the worktree commit",
        )?;
        if refs.is_empty() {
            return Err(conflict("Worktree has a commit without a preserving ref"));
        }
        let reference = single_line(refs)?;
        if !["refs/heads/", "refs/remotes/", "refs/tags/"]
            .iter()
            .any(|prefix| {
                reference
                    .strip_prefix(prefix)
                    .is_some_and(|name| !name.is_empty())
            })
        {
            return Err(worktree_output_error());
        }
        let evidence = serde_json::to_vec(&(host, common, target, state))
            .map_err(|_| CoreError::internal("Could not encode cleanup evidence"))?;
        Ok(CleanupPlan {
            entry: target.clone(),
            state,
            token: hex::encode(Sha256::digest(evidence)),
        })
    }

    pub async fn plan_cleanup(&self, request: &CleanupRequest) -> CoreResult<CleanupPlan> {
        validate_target(&request.host_id, &request.repository)?;
        validate_target(&request.host_id, &request.path)?;
        let _held = lock_worktree_mutations().await;
        let common = self
            .common_dir(&request.host_id, &request.repository)
            .await?;
        self.inspect_cleanup(request, &common).await
    }

    pub async fn remove(&self, request: RemoveRequest) -> CoreResult<CleanupPlan> {
        let registry = self.clone();
        // A dropped RPC must not release the mutation lock while Git is still running.
        tokio::spawn(async move { registry.remove_locked(request).await })
            .await
            .map_err(|_| CoreError::internal("Worktree cleanup task failed"))?
    }

    async fn remove_locked(&self, request: RemoveRequest) -> CoreResult<CleanupPlan> {
        let target = &request.target;
        validate_target(&target.host_id, &target.repository)?;
        validate_target(&target.host_id, &target.path)?;
        let guard = self.guard.as_ref().ok_or_else(|| {
            CoreError::new(
                ErrorCode::Unavailable,
                "Live worktree cleanup guard is unavailable",
            )
        })?;
        let _held = lock_worktree_mutations().await;
        let host = &target.host_id;
        let common = self.common_dir(host, &target.repository).await?;
        let first = self.inspect_cleanup(target, &common).await?;
        if first.token != request.token {
            return Err(conflict("Worktree changed after cleanup was planned"));
        }
        guard.ensure_unreferenced(host, &first.entry.path).await?;
        guard
            .prepare_sessions(host, &first.entry.path, request.end_sessions)
            .await?;
        let fresh = self.inspect_cleanup(target, &common).await?;
        if fresh.token != first.token {
            return Err(conflict("Worktree changed while ending sessions"));
        }
        guard.ensure_unreferenced(host, &fresh.entry.path).await?;
        if fresh.state == CheckoutState::StaleEmpty {
            // Git cannot inspect an existing directory with a missing .git
            // pointer. rmdir only succeeds while it is actually empty.
            let rmdir = command(
                host,
                "python3",
                [
                    "-I",
                    "-B",
                    "-c",
                    "import os,sys; p=sys.argv[1]; os._exit(1) if os.path.normcase(os.path.realpath(p)) != os.path.normcase(os.path.normpath(p)) else os.rmdir(p)",
                    &fresh.entry.path,
                ],
                GIT_TIMEOUT,
            );
            let result = self.runner.exec_command(rmdir).await?;
            command_stdout(
                result,
                "Worktree directory could not be removed while empty",
            )?;
        }
        let git_dir = format!("--git-dir={common}");
        let removed = self
            .git(
                host,
                &[&git_dir, "worktree", "remove", "--", &fresh.entry.path],
            )
            .await?;
        command_stdout(removed, "Git refused to remove the worktree")?;
        if self
            .list_common(host, &common)
            .await?
            .iter()
            .any(|entry| path_key(&entry.path) == path_key(&target.path))
        {
            return Err(conflict("Worktree is still registered after removal"));
        }
        Ok(fresh)
    }
}

fn validate_target(host: &str, path: &str) -> CoreResult<()> {
    host_id(host)?;
    if !absolute_path(path) {
        return Err(CoreError::invalid_argument(
            "Expected an absolute worktree path",
        ));
    }
    Ok(())
}

fn single_line(bytes: Vec<u8>) -> CoreResult<String> {
    let output = String::from_utf8(bytes).map_err(|_| worktree_output_error())?;
    let line = output.strip_suffix('\n').unwrap_or(&output);
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.is_empty() || line.contains(['\n', '\r', '\0']) {
        return Err(worktree_output_error());
    }
    Ok(line.into())
}

fn git_path(output: CommandOutput) -> CoreResult<String> {
    let path = single_line(command_stdout(
        output,
        "Could not resolve Git repository path",
    )?)?;
    if !absolute_path(&path) {
        return Err(worktree_output_error());
    }
    Ok(path)
}

fn conflict(message: &str) -> CoreError {
    CoreError::new(ErrorCode::Conflict, message)
}

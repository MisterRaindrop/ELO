//! All user input is a single argv element. File arguments are literal
//! pathspecs, never revision expressions, globs or options.
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::timeout;

use super::{Files, TEXT_MAX, denied, invalid, string};
use crate::io_error;

struct Output {
    text: String,
    truncated: bool,
    success: bool,
}

struct Git<'a>(&'a Path);

impl Git<'_> {
    async fn run(&self, args: &[&str]) -> CoreResult<Output> {
        let mut cmd = Command::new("git");
        cmd.kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .arg("-C")
            .arg(self.0)
            .args([
                "--no-pager",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "color.ui=false",
                "-c",
                "diff.ignoreSubmodules=all",
            ])
            .args(args);
        for (name, _) in std::env::vars_os() {
            if name.as_encoded_bytes().starts_with(b"GIT_")
                && !matches!(
                    name.to_str(),
                    Some(
                        "GIT_AUTHOR_NAME"
                            | "GIT_AUTHOR_EMAIL"
                            | "GIT_COMMITTER_NAME"
                            | "GIT_COMMITTER_EMAIL"
                            | "GIT_TERMINAL_PROMPT"
                            | "GIT_OPTIONAL_LOCKS"
                            | "GIT_NO_LAZY_FETCH"
                    )
                )
            {
                cmd.env_remove(name);
            }
        }
        let mut child = cmd.spawn().map_err(io_error)?;
        let mut data = Vec::new();
        let mut stdout = child.stdout.take().unwrap().take(TEXT_MAX as u64 + 1);
        stdout.read_to_end(&mut data).await.map_err(io_error)?;
        let truncated = data.len() > TEXT_MAX;
        if truncated {
            data.truncate(TEXT_MAX);
            let _ = child.start_kill();
        }
        let status = child.wait().await.map_err(io_error)?;
        Ok(Output {
            text: String::from_utf8_lossy(&data).into_owned(),
            truncated,
            success: status.success() || (args.contains(&"--no-index") && status.code() == Some(1)),
        })
    }

    async fn checked(&self, args: &[&str]) -> CoreResult<String> {
        let out = self.run(args).await?;
        if !out.success || out.truncated {
            return Err(git_error());
        }
        Ok(out.text)
    }

    async fn revision(&self, value: &str) -> CoreResult<String> {
        validate_ref(value)?;
        let sha = self
            .checked(&[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{value}^{{commit}}"),
            ])
            .await?;
        Ok(sha.trim().to_owned())
    }

    async fn branch(&self) -> CoreResult<String> {
        let result = self
            .run(&["symbolic-ref", "--quiet", "--short", "HEAD"])
            .await?;
        Ok(if result.success {
            result.text.trim().to_owned()
        } else {
            String::new()
        })
    }

    async fn inspect(&self, dir: &Path, input: &Value) -> CoreResult<Value> {
        let status = self
            .checked(&[
                "status",
                "--porcelain=v1",
                "-b",
                "-z",
                "--untracked-files=all",
            ])
            .await?;
        let mut records = status.split_terminator('\0');
        let header = records.next().unwrap_or_default();
        let mut changes = Vec::new();
        let mut truncated = false;
        while let Some(line) = records.next() {
            if changes.len() == 4096 {
                truncated = true;
                break;
            }
            let Some(path) = line.get(3..) else {
                return Err(git_error());
            };
            let mut item = json!({"path":path,"indexStatus":&line[..1],"worktreeStatus":&line[1..2],"status":&line[..2]});
            if line[..2].contains(['R', 'C']) {
                item["originalPath"] = json!(records.next());
            }
            changes.push(item);
        }
        let branch = self.branch().await?;
        let head = self.run(&["rev-parse", "--verify", "HEAD"]).await?;
        let hash = head.success.then(|| head.text.trim());
        let branches = self
            .checked(&["branch", "--list", "--format=%(refname:short)"])
            .await?;
        let offset = input["historyOffset"].as_u64().unwrap_or(0).min(100_000);
        let mut commits = Vec::new();
        if hash.is_some() {
            let revision = self
                .revision(input["historyRef"].as_str().unwrap_or("HEAD"))
                .await?;
            let log = self
                .checked(&[
                    "log",
                    "--no-show-signature",
                    "-z",
                    "-n",
                    "51",
                    &format!("--skip={offset}"),
                    "--format=%H%x00%h%x00%P%x00%an%x00%aI%x00%D%x00%s",
                    &revision,
                    "--",
                ])
                .await?;
            let fields = log.split_terminator('\0').collect::<Vec<_>>();
            for row in fields.as_chunks::<7>().0 {
                commits.push(json!({"hash":row[0],"shortHash":row[1],"parentHashes":row[2].split_whitespace().collect::<Vec<_>>(),
                    "authorName":row[3],"authoredAt":row[4],"refs":row[5].split(", ").filter(|r| !r.is_empty()).collect::<Vec<_>>(),"subject":row[6]}));
            }
        }
        let more = commits.len() > 50;
        commits.truncate(50);
        Ok(
            json!({"directory":dir,"repositoryPath":self.0, "branch":branch,"detached":branch.is_empty(),
            "headHash":hash,"status":header,"truncated":truncated,"changes":changes,"clean":changes.is_empty(),
            "branches":branches.lines().collect::<Vec<_>>(),"commits":commits,"hasMoreCommits":more}),
        )
    }

    fn paths<'a>(&self, input: &'a Value, diff: bool) -> CoreResult<Vec<&'a str>> {
        let mut values = Vec::new();
        if let Some(paths) = input.get("paths") {
            let paths = paths
                .as_array()
                .filter(|v| v.len() <= 256)
                .ok_or_else(invalid)?;
            for item in paths {
                values.push(item.as_str().ok_or_else(invalid)?);
            }
        } else if input.get("filePath").is_some() {
            values.push(string(input, "filePath")?);
        } else if diff
            && (input["repositoryPath"].is_string() || input["directory"].is_string())
            && input.get("path").is_some()
        {
            values.push(string(input, "path")?);
        }
        if diff && input.get("originalPath").is_some() {
            values.push(string(input, "originalPath")?);
        }
        for raw in &mut values {
            let path = Path::new(*raw);
            if path.is_absolute() {
                *raw = path
                    .strip_prefix(self.0)
                    .map_err(|_| denied())?
                    .to_str()
                    .ok_or_else(invalid)?;
            }
            if raw.is_empty() || raw.len() > 4096 || raw.contains('\0') {
                return Err(invalid());
            }
            let mut path = self.0.to_owned();
            for component in Path::new(raw).components() {
                let Component::Normal(name) = component else {
                    return Err(denied());
                };
                if name == ".git" {
                    return Err(denied());
                }
                path.push(name);
                if path.is_symlink() {
                    return Err(denied());
                }
            }
            if path.is_dir() {
                return Err(invalid());
            }
        }
        Ok(values)
    }

    async fn patch(&self, input: &Value, commit: bool) -> CoreResult<Value> {
        let revision = input["revision"]
            .as_str()
            .or(input["sha"].as_str())
            .or(input["ref"].as_str());
        let scope = input["scope"]
            .as_str()
            .unwrap_or(if input["staged"] == true {
                "staged"
            } else {
                "unstaged"
            });
        let paths = if commit {
            Vec::new()
        } else {
            self.paths(input, true)?
        };
        let mut files = Vec::new();
        let sha;
        let mut args = if let Some(revision) = revision {
            sha = self.revision(revision).await?;
            if commit {
                let names = self
                    .checked(&[
                        "show",
                        "--format=",
                        "--name-status",
                        "-z",
                        "--no-renames",
                        &sha,
                        "--",
                    ])
                    .await?;
                let fields = names.split_terminator('\0').collect::<Vec<_>>();
                for pair in fields.as_chunks::<2>().0 {
                    files.push(json!({"status":pair[0],"path":pair[1]}));
                }
                vec![
                    "show",
                    "--stat",
                    "--patch",
                    "--no-show-signature",
                    "--no-ext-diff",
                    "--no-textconv",
                    &sha,
                    "--",
                ]
            } else {
                vec![
                    "show",
                    "--format=",
                    "--patch",
                    "--no-ext-diff",
                    "--no-textconv",
                    &sha,
                    "--",
                ]
            }
        } else {
            if commit {
                return Err(invalid());
            }
            let mut args = vec!["diff", "--no-ext-diff", "--no-textconv"];
            match scope {
                "staged" => args.extend(["--cached", "--"]),
                "unstaged" => args.push("--"),
                "untracked" if paths.len() == 1 => args.extend(["--no-index", "--", "/dev/null"]),
                _ => return Err(invalid()),
            }
            args
        };
        args.extend(paths);
        let result = self.run(&args).await?;
        if !result.success && !result.truncated {
            return Err(git_error());
        }
        Ok(json!({"content":result.text,"truncated":result.truncated,"scope":scope,"files":files}))
    }

    async fn modify(&self, name: &str, input: &Value) -> CoreResult<Value> {
        if name == "remote-git:checkout" {
            let branch = string(input, "branch")?;
            validate_ref(branch)?;
            self.checked(&["check-ref-format", &format!("refs/heads/{branch}")])
                .await?;
            if flag(input, "create", false)? {
                self.checked(&["checkout", "-b", branch, "--"]).await?;
            } else {
                self.checked(&["show-ref", "--verify", &format!("refs/heads/{branch}")])
                    .await?;
                self.checked(&["checkout", branch, "--"]).await?;
            }
            return Ok(json!({"ok":true,"branch":self.branch().await?}));
        }
        let paths = self.paths(input, false)?;
        if paths.is_empty() && name != "remote-git:commit" {
            return Err(invalid());
        }
        let mut args = match name {
            "remote-git:stage" => {
                if flag(input, "staged", !flag(input, "unstage", false)?)? {
                    vec!["add", "--"]
                } else {
                    vec!["reset", "HEAD", "--"]
                }
            }
            "remote-git:discard" => {
                if flag(input, "untracked", false)? {
                    // git clean also accepts directory pathspecs. Only clean a
                    // single, verified untracked file from the iOS action.
                    if paths.len() != 1
                        || !self.0.join(paths[0]).is_file()
                        || self
                            .checked(&[
                                "ls-files",
                                "--others",
                                "--exclude-standard",
                                "-z",
                                "--",
                                paths[0],
                            ])
                            .await?
                            != format!("{}\0", paths[0])
                    {
                        return Err(invalid());
                    }
                    vec!["clean", "-f", "--"]
                } else {
                    vec!["checkout", "--"]
                }
            }
            "remote-git:commit" => {
                let message = string(input, "message")?;
                if message.len() > 16 * 1024 || message.trim().is_empty() {
                    return Err(invalid());
                }
                if flag(input, "stageAll", false)? {
                    if !paths.is_empty() {
                        return Err(invalid());
                    }
                    self.checked(&["add", "-A"]).await?;
                } else if !paths.is_empty() {
                    let mut stage = vec!["add", "--"];
                    stage.extend(paths);
                    self.checked(&stage).await?;
                }
                self.checked(&["commit", "-m", message]).await?;
                let log = self
                    .checked(&["log", "-1", "--no-show-signature", "--format=%H%x00%s"])
                    .await?;
                let (hash, summary) = log.trim_end().split_once('\0').ok_or_else(git_error)?;
                return Ok(
                    json!({"ok":true,"branch":self.branch().await?,"hash":hash,"summary":summary}),
                );
            }
            _ => return Err(invalid()),
        };
        args.extend(paths);
        self.checked(&args).await?;
        Ok(json!({"ok":true}))
    }
}

fn git_error() -> CoreError {
    CoreError::new(ErrorCode::Conflict, "Git operation failed")
}

fn flag(input: &Value, key: &str, default: bool) -> CoreResult<bool> {
    input
        .get(key)
        .map_or(Ok(default), |v| v.as_bool().ok_or_else(invalid))
}

fn validate_ref(raw: &str) -> CoreResult<()> {
    if raw.is_empty()
        || raw.len() > 512
        || raw.starts_with('-')
        || raw.contains(['\0', ':', '\n', '\r'])
    {
        return Err(invalid());
    }
    Ok(())
}

impl Files {
    pub(super) async fn git(&self, name: &str, input: Value) -> CoreResult<Value> {
        let raw = ["repositoryPath", "directory", "path"]
            .into_iter()
            .find(|k| input.get(*k).is_some())
            .ok_or_else(invalid)?;
        let files = self.clone();
        let requested = string(&input, raw)?.to_owned();
        let dir = super::blocking(move || files.resolve(&requested, false)).await?;
        if !dir.is_dir() {
            return Err(invalid());
        }
        timeout(
            Duration::from_secs(20),
            self.in_repository(name, &input, &dir),
        )
        .await
        .map_err(|_| CoreError::new(ErrorCode::Timeout, "Git timed out"))?
    }

    async fn repository(&self, dir: &Path) -> CoreResult<Option<PathBuf>> {
        let dirs = Git(dir)
            .run(&[
                "rev-parse",
                "--show-toplevel",
                "--absolute-git-dir",
                "--git-common-dir",
            ])
            .await?;
        if !dirs.success || dirs.truncated {
            return Ok(None);
        }
        let mut lines = dirs.text.lines();
        let repo = self.resolve(lines.next().ok_or_else(denied)?, false)?;
        // Disallow crossing a configured root via implicit repo discovery,
        // a .git indirection, a worktree or an external common directory.
        for _ in 0..2 {
            let path = dir
                .join(lines.next().ok_or_else(denied)?)
                .canonicalize()
                .map_err(|_| denied())?;
            self.root(&path)?;
        }
        if lines.next().is_some() || !dir.starts_with(&repo) {
            return Err(denied());
        }
        Ok(Some(repo))
    }

    /// Share the file API's root checks, Git environment and mutation lock.
    pub async fn worktree(
        &self,
        dir: &Path,
        branch: &str,
        base: &str,
    ) -> CoreResult<(PathBuf, Value)> {
        timeout(Duration::from_secs(30), async {
            let _lock = self.git_writes.lock().await;
            let repo = self
                .repository(dir)
                .await?
                .ok_or_else(|| CoreError::not_found("not a Git repository"))?;
            let git = Git(&repo);
            git.checked(&["check-ref-format", "--branch", branch])
                .await?;
            // Resolve once and pass a commit ID, never an option or a moving ref.
            let revision = git.revision(base).await?;
            let parent = repo.join(".elo-worktrees");
            match std::fs::create_dir(&parent) {
                Ok(()) => (),
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(err) => return Err(io_error(err)),
            }
            self.open(&parent, true)?;
            let path = parent.join(branch.replace('/', "-"));
            match path.symlink_metadata() {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
                _ => {
                    return Err(CoreError::new(
                        ErrorCode::Conflict,
                        "worktree path already exists",
                    ));
                }
            }
            self.root(&path)?;
            git.checked(&[
                "worktree",
                "add",
                "-b",
                branch,
                path.to_str().ok_or_else(invalid)?,
                &revision,
            ])
            .await?;
            self.open(&path, true)?;
            let worktree = json!({"path":path,"branch":branch,"base":base,"repo":repo});
            Ok((path, worktree))
        })
        .await
        .map_err(|_| CoreError::new(ErrorCode::Timeout, "Git worktree timed out"))?
    }

    async fn in_repository(&self, name: &str, input: &Value, dir: &Path) -> CoreResult<Value> {
        let Some(repo) = self.repository(dir).await? else {
            return if name == "remote-git:inspect" {
                Ok(
                    json!({"directory":dir,"repositoryPath":null,"changes":[],"branches":[],"commits":[]}),
                )
            } else {
                Err(CoreError::not_found("not a Git repository"))
            };
        };
        let git = Git(&repo);
        match name {
            "remote-git:inspect" => git.inspect(dir, input).await,
            "remote-git:branches" => {
                let current = git.branch().await?;
                let branches = git
                    .checked(&["branch", "--list", "--format=%(refname:short)"])
                    .await?
                    .lines()
                    .map(|b| json!({"name":b,"isRemote":false,"isCurrent":b==current}))
                    .collect::<Vec<_>>();
                Ok(json!({"current":current,"branches":branches}))
            }
            "remote-git-diff:read" | "remote-git-commit:read" => {
                git.patch(input, name == "remote-git-commit:read").await
            }
            _ => {
                let _lock = self.git_writes.lock().await;
                git.modify(name, input).await
            }
        }
    }
}

use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};

use serde::Serialize;

use crate::{Error, Result, files, prefix};

use super::{Entry, entry_from_file, entry_path, safe_id, serialize_entry};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitOutcome {
    pub committed: bool,
    pub commit: Option<String>,
    pub pushed: bool,
    pub push_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCommit {
    pub commit: String,
    pub at: i64,
    pub message: String,
}

pub struct KnowledgeRepo {
    dir: PathBuf,
    snapshot: Option<(String, Vec<Entry>)>,
}

impl KnowledgeRepo {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            snapshot: None,
        }
    }

    pub fn ensure(&self) -> Result<()> {
        fs::create_dir_all(&self.dir)?;
        if !self.dir.join(".git").exists() {
            self.git(&["init", "--quiet", "--initial-branch=main"])?;
        }
        if self.head()?.is_none() {
            for (name, text) in [
                (
                    "README.md",
                    "# ELO Knowledge Base\n\nSee [INDEX.md](INDEX.md) for approved lessons, skills, and work reports.\n",
                ),
                (".gitignore", ".DS_Store\n"),
                ("INDEX.md", "# Knowledge Base Index\n"),
            ] {
                let path = files::inside(&self.dir, name)?;
                if !path.exists() {
                    files::write_text(&path, text)?;
                }
            }
            self.commit_paths(
                &["README.md", ".gitignore", "INDEX.md"],
                "Initialize the Knowledge Base",
                None,
            )?;
        }
        Ok(())
    }

    pub fn list(&mut self) -> Result<&[Entry]> {
        if !self.dir.join(".git").exists() {
            return Ok(&[]);
        }
        let Some(head) = self.head()? else {
            return Ok(&[]);
        };
        if self
            .snapshot
            .as_ref()
            .is_none_or(|(cached, _)| *cached != head)
        {
            let mut entries = self.read_entries(&head)?;
            entries.sort_by(|a, b| b.updated.cmp(&a.updated).then(a.id.cmp(&b.id)));
            self.snapshot = Some((head, entries));
        }
        Ok(&self.snapshot.as_ref().expect("loaded snapshot").1)
    }

    fn read_entries(&self, head: &str) -> Result<Vec<Entry>> {
        let tree = self.git(&[
            "ls-tree",
            "-rlz",
            head,
            "--",
            "experience",
            "skills",
            "reports",
        ])?;
        let mut blobs = tree.split('\0').filter_map(entry_blob).peekable();
        if blobs.peek().is_none() {
            return Ok(Vec::new());
        }
        let mut child = self
            .command()
            .args(["cat-file", "--batch=%(objecttype) %(objectsize)"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        // Request and consume one bounded blob at a time so neither pipe can fill up
        // while its peer waits. Close both pipes before waiting, including on errors.
        let result = (|| {
            let mut requests = child.stdin.take().expect("piped stdin");
            let mut response = BufReader::new(child.stdout.take().expect("piped stdout"));
            let mut header = String::new();
            let mut bytes = Vec::new();
            let mut entries = Vec::new();
            for (path, oid, size) in blobs {
                writeln!(requests, "{oid}")?;
                header.clear();
                response.read_line(&mut header)?;
                if header
                    .trim_end()
                    .strip_prefix("blob ")
                    .and_then(|n| n.parse().ok())
                    != Some(size)
                {
                    return Err(Error::Unavailable("Unexpected git blob header".into()));
                }
                bytes.resize(size + 1, 0);
                response.read_exact(&mut bytes)?;
                if bytes[size] != b'\n' {
                    return Err(Error::Unavailable("Unexpected git blob terminator".into()));
                }
                if let Some(mut entry) =
                    entry_from_file(path, &String::from_utf8_lossy(&bytes[..size]))
                {
                    if entry.created == 0 {
                        let literal = format!(":(literal){path}");
                        let stamp =
                            self.git(&["log", "-1", "--format=%ct", head, "--", &literal])?;
                        entry.created = stamp.trim().parse::<i64>().unwrap_or(0) * 1000;
                        entry.updated = entry.created;
                    }
                    entries.push(entry);
                }
            }
            Ok(entries)
        })();
        let status = child.wait()?;
        if !status.success() {
            return Err(Error::Unavailable(format!(
                "Knowledge repository git operation failed ({status})"
            )));
        }
        result
    }

    pub fn get(&mut self, id: &str) -> Result<Option<Entry>> {
        if !safe_id(id) {
            return Ok(None);
        }
        let normalized = id.strip_suffix(".md").unwrap_or(id);
        let normalized = normalized.strip_suffix("/SKILL").unwrap_or(normalized);
        Ok(self
            .list()?
            .iter()
            .find(|entry| entry.id == normalized)
            .cloned())
    }

    pub fn write(
        &mut self,
        mut entry: Entry,
        new_id: bool,
        expected_updated_at: Option<i64>,
        pending: Option<&str>,
    ) -> Result<(Entry, CommitOutcome)> {
        self.ensure()?;
        if !safe_id(&entry.id) {
            return Err(Error::Invalid("Invalid knowledge entry ID".into()));
        }
        if let Some(receipt) = pending
            && let Some(previous) = self.committed_pending(receipt)?
        {
            return Ok(previous);
        }
        let mut entries = self.list()?.to_vec();
        if let Some(expected) = expected_updated_at
            && !entries
                .iter()
                .any(|old| old.id == entry.id && old.updated == expected)
        {
            return Err(Error::Conflict(
                "The target entry changed. Create a new draft.".into(),
            ));
        }
        if new_id && entries.iter().any(|old| old.id == entry.id) {
            entry.id = (2..1000)
                .map(|index| format!("{}-{index}", entry.id))
                .find(|id| entries.iter().all(|old| old.id != *id))
                .ok_or_else(|| Error::Conflict("No available entry name".into()))?;
        }
        if entry.id.starts_with("skills/") && (new_id || entry.name.is_none()) {
            entry.name = Some(entry.id["skills/".len()..].into());
        }
        entry.path = entry_path(&entry.id);
        let file = files::inside(&self.dir, &entry.path)?;
        let index = files::inside(&self.dir, "INDEX.md")?;
        files::write_text(&file, &serialize_entry(&entry)?)?;
        entries.retain(|old| old.id != entry.id);
        entries.push(entry.clone());
        entries.sort_by(|a, b| b.updated.cmp(&a.updated).then(a.id.cmp(&b.id)));
        let mut index_text = String::from("# Knowledge Base Index\n");
        for (kind, heading) in [
            ("experience", "Lessons"),
            ("skill", "Skills"),
            ("report", "Work reports"),
        ] {
            index_text.push_str(&format!("\n## {heading}\n\n"));
            for row in entries.iter().filter(|row| row.kind.as_str() == kind) {
                let title = row.title.replace(['\r', '\n'], " ").replace(']', "\\]");
                index_text.push_str(&format!("- [{title}](<{}>)\n", row.path));
            }
        }
        files::write_text(&index, &index_text)?;
        let message = if entry.kind.as_str() == "report" {
            format!("Generate {}", entry.title)
        } else {
            format!(
                "{} {}: {}",
                if new_id { "Add" } else { "Update" },
                if entry.kind.as_str() == "skill" {
                    "skill"
                } else {
                    "lesson"
                },
                entry.title
            )
        };
        let trailer =
            pending.map(|id| format!("Moshi-Pending: {id} {}", serde_json::json!(entry.id)));
        let outcome =
            self.commit_paths(&[&entry.path, "INDEX.md"], &message, trailer.as_deref())?;
        Ok((entry, outcome))
    }

    pub fn committed_pending(&self, id: &str) -> Result<Option<(Entry, CommitOutcome)>> {
        if !super::is_pending_id(id) || !self.dir.join(".git").exists() || self.head()?.is_none() {
            return Ok(None);
        }
        let query = format!("--grep=Moshi-Pending: {id} ");
        let logs = self.git(&[
            "log",
            "--fixed-strings",
            &query,
            "--format=%H%x00%(trailers:key=Moshi-Pending,valueonly,unfold)",
            "HEAD",
            "--",
        ])?;
        for line in logs.lines() {
            let Some((commit, trailer)) = line.split_once('\0') else {
                continue;
            };
            let Some((pending, entry)) = trailer.split_once(' ') else {
                continue;
            };
            if pending != id {
                continue;
            }
            let entry_id: String = serde_json::from_str(entry)?;
            if !safe_id(&entry_id) {
                return Err(Error::Invalid("Invalid pending receipt".into()));
            }
            let path = entry_path(&entry_id);
            let text = self.git(&["cat-file", "blob", &format!("{commit}:{path}")])?;
            if let Some(entry) = entry_from_file(&path, &text) {
                return Ok(Some((
                    entry,
                    CommitOutcome {
                        committed: true,
                        commit: Some(commit.into()),
                        ..CommitOutcome::default()
                    },
                )));
            }
        }
        Ok(None)
    }

    pub fn recent_commits(&self, limit: usize) -> Result<Vec<RepoCommit>> {
        if !self.dir.join(".git").exists() || self.head()?.is_none() {
            return Ok(Vec::new());
        }
        let flag = format!("--max-count={}", limit.clamp(1, 200));
        Ok(self
            .git(&["log", &flag, "--format=%H%x1f%ct%x1f%s", "--"])?
            .lines()
            .filter_map(|line| {
                let mut fields = line.splitn(3, '\x1f');
                Some(RepoCommit {
                    commit: fields.next()?.into(),
                    at: fields.next()?.parse::<i64>().ok()?.saturating_mul(1000),
                    message: fields.next()?.into(),
                })
            })
            .collect())
    }

    pub fn push(&self, remote: &str) -> CommitOutcome {
        let mut outcome = CommitOutcome::default();
        if remote.trim().is_empty() {
            return outcome;
        }
        if !valid_remote(remote) {
            outcome.push_error = Some("Invalid knowledge repository remote".into());
            return outcome;
        }
        match self.git(&["push", "--", remote, "HEAD:refs/heads/main"]) {
            Ok(_) => outcome.pushed = true,
            Err(_) => outcome.push_error = Some("Knowledge repository push failed".into()),
        }
        outcome
    }

    fn head(&self) -> Result<Option<String>> {
        let output = self
            .command()
            .args(["rev-parse", "--verify", "--quiet", "HEAD"])
            .output()?;
        if output.status.success() {
            Ok(Some(
                String::from_utf8_lossy(&output.stdout).trim().to_owned(),
            ))
        } else if output.status.code() == Some(1) && output.stderr.is_empty() {
            Ok(None)
        } else {
            Err(git_error(&output))
        }
    }

    fn commit_paths(
        &self,
        paths: &[&str],
        message: &str,
        trailer: Option<&str>,
    ) -> Result<CommitOutcome> {
        let literals: Vec<_> = paths
            .iter()
            .map(|path| format!(":(literal){path}"))
            .collect();
        let mut args = vec!["add", "--all", "--"];
        args.extend(literals.iter().map(String::as_str));
        self.git(&args)?;
        let mut args = vec!["diff", "--cached", "--name-only", "--"];
        args.extend(literals.iter().map(String::as_str));
        if self.git(&args)?.trim().is_empty() && trailer.is_none() {
            return Ok(CommitOutcome::default());
        }
        let one_line = message.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut args = vec![
            "commit",
            "--quiet",
            "--no-verify",
            "--only",
            "-m",
            prefix(&one_line, 200),
        ];
        if let Some(trailer) = trailer {
            args.extend(["--allow-empty", "-m", trailer]);
        }
        args.push("--");
        args.extend(literals.iter().map(String::as_str));
        self.git(&args)?;
        Ok(CommitOutcome {
            committed: true,
            commit: self.head()?,
            ..CommitOutcome::default()
        })
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new("git");
        cmd.current_dir(&self.dir)
            .stdin(Stdio::null())
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args([
                "-c",
                "user.name=ELO Knowledge Base",
                "-c",
                "user.email=knowledge@moshi.local",
                "-c",
                "commit.gpgSign=false",
                "-c",
                "core.quotePath=false",
                "-c",
                "core.hooksPath=.git/elo-disabled-hooks",
                "-c",
                "protocol.ext.allow=never",
            ]);
        cmd
    }

    fn git(&self, args: &[&str]) -> Result<String> {
        let output = self.command().args(args).output()?;
        if !output.status.success() {
            return Err(git_error(&output));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

fn entry_blob(record: &str) -> Option<(&str, &str, usize)> {
    let (info, path) = record.split_once('\t')?;
    let mut fields = info.split_whitespace();
    if !fields.next()?.starts_with("100") || fields.next()? != "blob" {
        return None;
    }
    let oid = fields.next()?;
    let size: usize = fields.next()?.parse().ok()?;
    if size > 2 * 1024 * 1024 || fields.next().is_some() {
        return None;
    }
    let suffix = if path.starts_with("skills/") {
        "/SKILL.md"
    } else {
        ".md"
    };
    safe_id(path.strip_suffix(suffix)?).then_some((path, oid, size))
}

fn valid_remote(remote: &str) -> bool {
    !remote.chars().any(char::is_control)
        && (["https://", "http://", "ssh://", "git://"]
            .iter()
            .any(|prefix| remote.starts_with(prefix))
            || Path::new(remote).is_absolute()
            || crate::re!(r"^[^\s@/:]+@[^\s/:]+:.+$").is_match(remote))
}

fn git_error(output: &Output) -> Error {
    Error::Unavailable(format!(
        "Knowledge repository git operation failed ({})",
        output.status
    ))
}

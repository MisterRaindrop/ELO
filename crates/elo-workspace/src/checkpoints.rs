//! Working-tree checkpoints backed by Git and shared desktop/mobile metadata.
use std::{path::Path, sync::Arc};

use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    traits::RemoteCommandRunnerApi,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::LazyLock;
use time::OffsetDateTime;

use crate::{
    JsonStateFile, command, rpc_params, rpc_value, state_id, worktrees::lock_worktree_mutations,
};

const DIFF_BYTES: usize = 128 * 1024;
const SESSION_LIMIT: usize = 50;
const HISTORY_LIMIT: usize = 500;
const SAFETY_LABEL: &str = "回滚前自动备份";
const GIT_TIMEOUT: u64 = 120_000;

const GIT_OPTIONS: &[&str] = &[
    "-c",
    "core.splitIndex=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.sparseCheckout=false",
    "-c",
    "submodule.recurse=false",
];

// Scripts run with the same Git configuration and temporary index on local and SSH hosts.
const GIT_PREAMBLE: &str = r#"
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_NAMESPACE
unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export LC_ALL=C GIT_OPTIONAL_LOCKS=0
umask 077
"#;
// Keep the host protocol in sync with mobile-checkpoints.ts.
const WORKSPACE: &str = r#"
candidate=$1
legacy=$2
shift 2
"$@" rev-parse --show-toplevel
admin=$("$@" rev-parse --absolute-git-dir)
file="$admin/moshi-workspace-id"
fail() { echo "Cannot verify checkpoint workspace identity" >&2; exit 1; }
[ ! -L "$file" ] || fail
if [ -n "$candidate" ] && [ ! -e "$file" ]; then
  tmp=$(mktemp "$file.XXXXXXXX")
  trap 'rm -f "$tmp"' EXIT
  printf '%s\n' "$candidate" > "$tmp"
  # The first writer wins. mv covers filesystems without hard links.
  ln "$tmp" "$file" 2>/dev/null || [ -e "$file" ] || mv -n "$tmp" "$file"
  rm -f "$tmp"
  trap - EXIT
fi
id=
if [ -e "$file" ]; then
  [ -f "$file" ] || fail
  id=$(cat "$file")
  [[ "$id" =~ ^[0-9a-f-]{36}$ ]] || fail
elif [ -n "$candidate" ]; then
  fail
fi
mtime=main
marker="$admin/commondir"
# Only linked worktrees have commondir, written once when Git creates them.
if [ "$legacy" = yes ] && [ -e "$marker" ]; then
  mtime=$(stat -c %Y "$marker" 2>/dev/null || stat -f %m "$marker") || fail
  [[ "$mtime" =~ ^[0-9]+$ ]] || fail
fi
printf '%s\n%s\n' "$id" "$mtime"
"#;
const TEMP_INDEX: &str = r#"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/moshi-checkpoint.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
"#;
const CAPTURE: &str = r#"
# Include newly staged paths even when they match an ignore rule.
"$@" ls-files --cached --deduplicate -z >"$tmp/tracked"
export GIT_INDEX_FILE="$tmp/index"
if head=$("$@" rev-parse --verify -q HEAD); then
  "$@" read-tree --no-sparse-checkout "$head"
else
  head=$("$@" hash-object -w -t tree --stdin </dev/null)
  "$@" read-tree --empty
fi
"$@" update-index --add --remove --replace -z --stdin <"$tmp/tracked"
"$@" add -A
tree=$("$@" write-tree)
printf '%s\n' "$tree"
"$@" symbolic-ref --quiet --short HEAD || printf '\n'
"$@" diff --shortstat --no-renames --no-ext-diff --no-textconv "$head" "$tree" --
"#;

const PIN: &str = r#"
store=$1; ref=$2; tree=$3; format=$4; shift 4
if [ ! -f "$store/HEAD" ]; then
  "$@" init -q --bare --template= --object-format="$format" "$store"
fi
if [ "$("$@" --git-dir="$store" rev-parse -q --verify "$ref")" != "$tree" ]; then
  # Pack only objects absent from the independent store. Gitlinks name
  # objects in other repositories and are outside this tree's object graph.
  { printf '%s\n' "$tree"; "$@" ls-tree -rt "$tree" | awk '$2 != "commit" {print $3}'; } |
    "$@" --git-dir="$store" cat-file --batch-check='%(objectname) %(objecttype)' |
    awk '$2 == "missing" {print $1}' |
    "$@" pack-objects --quiet --stdout |
    "$@" --git-dir="$store" unpack-objects -q
  "$@" --git-dir="$store" update-ref --no-deref "$ref" "$tree" ""
fi
# Migrate legacy refs after the independent copy is pinned.
if [ "$("$@" rev-parse -q --verify "$ref")" = "$tree" ]; then
  "$@" update-ref --no-deref -d "$ref" "$tree"
fi
"#;

const ALTERNATE: &str = r#"
export GIT_ALTERNATE_OBJECT_DIRECTORIES=$1
shift
"#;
const RESTORE: &str = r#"
current=$1; target=$2; shift 2
export GIT_INDEX_FILE="$tmp/index"
"$@" read-tree --no-sparse-checkout "$current"
"$@" update-index --refresh
"$@" diff --name-only --no-renames --diff-filter=A -z "$current" "$target" -- >"$tmp/additions"
protected_path() { printf '%s\n' 'Restore would overwrite a file outside the current checkpoint.' >&2; exit 1; }
while IFS= read -r -d '' path; do
  parent=$path
  while [[ $parent == */* ]]; do
    parent=${parent%/*}
    if [[ -L $parent || ( -e $parent && ! -d $parent ) ]]; then
      # A tracked file or symlink may be replaced with a directory.
      "$@" --literal-pathspecs ls-files --error-unmatch -- "$parent" >/dev/null 2>&1 || protected_path
      continue 2
    fi
  done
  if [[ -L $path || ( -e $path && ! -d $path ) ]]; then
    protected_path
  elif [[ -d $path ]]; then
    "$@" ls-files --others --directory -z >"$tmp/untracked"
    while IFS= read -r -d '' other; do
      other=${other%/}
      # Compare filesystem identity to handle case and Unicode aliases.
      while [[ $other == */* ]]; do
        if [[ $path -ef $other ]]; then protected_path; fi
        other=${other%/*}
      done
      if [[ $path -ef $other ]]; then protected_path; fi
    done <"$tmp/untracked"
  fi
done <"$tmp/additions"
"$@" read-tree --no-sparse-checkout --no-recurse-submodules -m -u "$current" "$target"
"#;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub id: String,
    pub session_id: String,
    pub host_id: String,
    pub directory: String,
    pub repository_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
    pub label: String,
    pub created_at: i64,
    pub tree_hash: String,
    pub branch: String,
    pub summary: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointCreateInput {
    pub host_id: String,
    pub directory: String,
    pub session_id: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointListInput {
    pub session_id: String,
    pub host_id: Option<String>,
    pub directory: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointIdInput {
    pub checkpoint_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffResult {
    pub checkpoint: CheckpointRecord,
    pub files_changed: u64,
    pub insertions: u64,
    pub deletions: u64,
    pub diff: String,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreResult {
    pub restored: CheckpointRecord,
    pub safety_backup: CheckpointRecord,
}

struct TreeSnapshot {
    hash: String,
    branch: String,
    summary: String,
}

#[derive(Clone)]
pub struct ShadowCheckpointsService {
    runner: Arc<dyn RemoteCommandRunnerApi>,
    history: JsonStateFile,
}

impl ShadowCheckpointsService {
    pub fn new(runner: Arc<dyn RemoteCommandRunnerApi>, data_directory: &Path) -> Self {
        Self {
            runner,
            history: JsonStateFile::new(data_directory, "checkpoints.json"),
        }
    }

    pub async fn create(&self, input: CheckpointCreateInput) -> CoreResult<CheckpointRecord> {
        validate_text(&input.host_id, "host ID", 256)?;
        validate_text(&input.session_id, "session ID", 256)?;
        validate_directory(&input.directory)?;
        if !input.label.is_empty() {
            validate_text(&input.label, "checkpoint label", 1024)?;
        }
        let _worktrees = lock_worktree_mutations().await;
        let _history = self.lock_history().await?;
        let history = self.load()?;
        let (root, workspace_id) = self
            .workspace(&input.host_id, &input.directory, None)
            .await?;
        let tree = self.capture(&input.host_id, &root).await?;
        if let Some(latest) = history.iter().find(|entry| {
            entry.session_id == input.session_id
                && entry.host_id == input.host_id
                && entry.directory == input.directory
        }) && latest.tree_hash == tree.hash
            && latest.workspace_id == workspace_id
        {
            self.pin(latest).await?;
            return Ok(latest.clone());
        }
        self.save(history, input, root, workspace_id, tree, None)
            .await
    }

    pub fn list(&self, input: CheckpointListInput) -> CoreResult<Vec<CheckpointRecord>> {
        validate_text(&input.session_id, "session ID", 256)?;
        if let Some(host) = &input.host_id {
            validate_text(host, "host ID", 256)?;
        }
        if let Some(directory) = &input.directory {
            validate_directory(directory)?;
        }
        Ok(self
            .load()?
            .into_iter()
            .filter(|entry| {
                entry.session_id == input.session_id
                    && input
                        .host_id
                        .as_ref()
                        .is_none_or(|host| host == &entry.host_id)
                    && input
                        .directory
                        .as_ref()
                        .is_none_or(|dir| dir == &entry.directory)
            })
            .collect())
    }

    pub async fn diff(&self, input: CheckpointIdInput) -> CoreResult<CheckpointDiffResult> {
        let _worktrees = lock_worktree_mutations().await;
        let _history = self.lock_history().await?;
        let checkpoint = lookup(&self.load()?, &input)?.clone();
        let (host, root) = (&checkpoint.host_id, &checkpoint.repository_root);
        self.verify_repository(&checkpoint).await?;
        let store = self.pin(&checkpoint).await?;
        let current = self.capture(host, root).await?;
        let alternate = alternate_objects(&store);
        let arguments = [
            alternate.as_str(),
            "diff",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            &checkpoint.tree_hash,
            &current.hash,
            "--",
        ];
        let mut stat_args = arguments.to_vec();
        stat_args.insert(2, "--shortstat");
        let stat = self
            .run(host, root, &format!("{ALTERNATE}\"$@\""), &stat_args, 1)
            .await?;
        let (files_changed, insertions, deletions) = diff_stats(&String::from_utf8_lossy(&stat));
        // Drain the producer after the cap so that Git can finish and report errors.
        let script = format!(
            "{ALTERNATE}\n\"$@\" | {{ head -c {}; cat >/dev/null; }}",
            DIFF_BYTES + 1
        );
        let patch = self.run(host, root, &script, &arguments, 1).await?;
        let mut truncated = patch.len() > DIFF_BYTES;
        let bytes = &patch[..patch.len().min(DIFF_BYTES)];
        let complete = match std::str::from_utf8(bytes) {
            Err(error) if truncated && error.error_len().is_none() => &bytes[..error.valid_up_to()],
            _ => bytes,
        };
        let mut diff = String::from_utf8_lossy(complete).into_owned();
        if diff.len() > DIFF_BYTES {
            diff.truncate(diff.floor_char_boundary(DIFF_BYTES));
            truncated = true;
        }
        Ok(CheckpointDiffResult {
            checkpoint,
            files_changed,
            insertions,
            deletions,
            truncated,
            diff,
        })
    }

    pub async fn restore(&self, input: CheckpointIdInput) -> CoreResult<CheckpointRestoreResult> {
        let _worktrees = lock_worktree_mutations().await;
        let _history = self.lock_history().await?;
        let history = self.load()?;
        let restored = lookup(&history, &input)?.clone();
        let (host, root) = (&restored.host_id, &restored.repository_root);
        let workspace_id = self.verify_repository(&restored).await?;
        let store = self.pin(&restored).await?;
        let current = self.capture(host, root).await?;
        let safety_backup = self
            .save(
                history,
                CheckpointCreateInput {
                    host_id: host.clone(),
                    directory: restored.directory.clone(),
                    session_id: restored.session_id.clone(),
                    label: SAFETY_LABEL.into(),
                },
                root.clone(),
                workspace_id,
                current,
                Some(&restored.id),
            )
            .await?;
        if safety_backup.tree_hash != restored.tree_hash {
            self.run(
                host,
                root,
                &format!("{ALTERNATE}{TEMP_INDEX}{RESTORE}"),
                &[
                    &alternate_objects(&store),
                    &safety_backup.tree_hash,
                    &restored.tree_hash,
                ],
                3,
            )
            .await?;
        }
        Ok(CheckpointRestoreResult {
            restored,
            safety_backup,
        })
    }

    pub(crate) async fn dispatch(&self, method: String, input: Value) -> CoreResult<Value> {
        let service = self.clone();
        // Keep the history lock and finish ref/metadata updates after an RPC disconnect.
        tokio::spawn(async move {
            match method.as_str() {
                "checkpoints.create" => {
                    Ok(json!({"checkpoint": service.create(rpc_params(input)?).await?}))
                }
                "checkpoints.list" => Ok(json!({"checkpoints": service.list(rpc_params(input)?)?})),
                "checkpoints.diff" => rpc_value(service.diff(rpc_params(input)?).await?),
                "checkpoints.restore" => rpc_value(service.restore(rpc_params(input)?).await?),
                _ => Err(CoreError::not_found("Unknown checkpoint RPC method")),
            }
        })
        .await
        .map_err(|error| CoreError::internal(error.to_string()))?
    }

    async fn lock_history(&self) -> CoreResult<std::fs::File> {
        let history = self.history.clone();
        tokio::task::spawn_blocking(move || history.lock())
            .await
            .map_err(|error| CoreError::internal(error.to_string()))?
    }

    fn load(&self) -> CoreResult<Vec<CheckpointRecord>> {
        let entries: Vec<CheckpointRecord> = self.history.load()?;
        for entry in &entries {
            if entry.id.len() != 36
                || !entry.id.bytes().all(|b| b == b'-' || is_hex(b))
                || !valid_tree(&entry.tree_hash)
                || validate_directory(&entry.directory).is_err()
                || validate_directory(&entry.repository_root).is_err()
            {
                return Err(CoreError::new(
                    ErrorCode::IoError,
                    "Invalid checkpoint history",
                ));
            }
        }
        Ok(bounded_history(entries, None).0)
    }

    async fn save(
        &self,
        mut history: Vec<CheckpointRecord>,
        input: CheckpointCreateInput,
        root: String,
        workspace_id: Option<String>,
        tree: TreeSnapshot,
        protected: Option<&str>,
    ) -> CoreResult<CheckpointRecord> {
        let record = CheckpointRecord {
            id: state_id(),
            session_id: input.session_id,
            host_id: input.host_id,
            directory: input.directory,
            repository_root: root,
            workspace_id,
            extra: Default::default(),
            label: input.label,
            created_at: (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64,
            tree_hash: tree.hash,
            branch: tree.branch,
            summary: tree.summary,
        };
        let store = self.pin(&record).await?;
        history.insert(0, record.clone());
        let (retained, evicted) = bounded_history(history, protected);
        if let Err(error) = self.history.save(&retained) {
            self.unpin(&record, &store).await;
            return Err(error);
        }
        for old in evicted {
            // An offline host or removed checkout does not block pruning metadata.
            if let Ok(store) = self.store_path(&old.host_id, &old.repository_root).await {
                self.unpin(&old, &store).await;
            }
        }
        Ok(record)
    }

    async fn capture(&self, host: &str, root: &str) -> CoreResult<TreeSnapshot> {
        let bytes = self
            .run(host, root, &format!("{TEMP_INDEX}{CAPTURE}"), &[], 0)
            .await?;
        let output = String::from_utf8_lossy(&bytes);
        let mut fields = output.split('\n');
        let hash = fields
            .next()
            .filter(|hash| valid_tree(hash))
            .ok_or_else(|| crate::protocol_error("Git returned an invalid checkpoint tree"))?;
        let branch = fields.next().unwrap_or_default();
        let (count, _, _) = diff_stats(fields.next().unwrap_or_default());
        let summary = if count == 1 {
            "1 file modified".into()
        } else {
            format!("{count} files modified")
        };
        Ok(TreeSnapshot {
            hash: hash.into(),
            branch: branch.into(),
            summary,
        })
    }

    async fn workspace(
        &self,
        host: &str,
        directory: &str,
        record: Option<&CheckpointRecord>,
    ) -> CoreResult<(String, Option<String>)> {
        let candidate = if record.is_none() {
            state_id()
        } else {
            String::new()
        };
        let legacy = record.is_some_and(|r| r.workspace_id.is_none());
        let bytes = self
            .run(
                host,
                directory,
                WORKSPACE,
                &[&candidate, if legacy { "yes" } else { "no" }],
                2,
            )
            .await?;
        let invalid = || crate::protocol_error("Invalid checkpoint workspace identity");
        let output = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
        let mut lines = output.lines();
        let root = lines.next().ok_or_else(invalid)?;
        validate_directory(root)?;
        let workspace_id = lines.next().ok_or_else(invalid)?;
        let modified = lines.next().ok_or_else(invalid)?;
        if lines.next().is_some() || (record.is_none() && workspace_id.is_empty()) {
            return Err(invalid());
        }
        let workspace_id = (!workspace_id.is_empty()).then(|| workspace_id.to_owned());
        if let Some(record) = record {
            if record.workspace_id.is_some() && record.workspace_id != workspace_id {
                return Err(CoreError::new(
                    ErrorCode::Conflict,
                    "Checkpoint workspace identity is missing or different",
                ));
            }
            if legacy
                && modified != "main"
                && modified.parse::<i64>().map_err(|_| invalid())?
                    > record.created_at.div_euclid(1000)
            {
                return Err(CoreError::new(
                    ErrorCode::Conflict,
                    "The workspace was created after this checkpoint",
                ));
            }
        }
        Ok((root.into(), workspace_id))
    }

    async fn verify_repository(&self, record: &CheckpointRecord) -> CoreResult<Option<String>> {
        let (root, workspace_id) = self
            .workspace(&record.host_id, &record.repository_root, Some(record))
            .await?;
        if root != record.repository_root {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Checkpoint repository is no longer at its original path",
            ));
        }
        Ok(workspace_id)
    }

    async fn git_path(&self, host: &str, directory: &str, field: &str) -> CoreResult<String> {
        let bytes = self
            .run(
                host,
                directory,
                "\"$@\"",
                &["rev-parse", "--path-format=absolute", field],
                0,
            )
            .await?;
        let path =
            std::str::from_utf8(&bytes).map_err(|_| crate::protocol_error("Invalid Git path"))?;
        let path = path.strip_suffix('\n').unwrap_or(path);
        validate_directory(path)?;
        Ok(path.into())
    }

    async fn store_path(&self, host: &str, root: &str) -> CoreResult<String> {
        let common = self.git_path(host, root, "--git-common-dir").await?;
        Ok(format!("{common}/moshi-checkpoints"))
    }

    async fn pin(&self, record: &CheckpointRecord) -> CoreResult<String> {
        let (host, root) = (&record.host_id, &record.repository_root);
        let store = self.store_path(host, root).await?;
        let format = if record.tree_hash.len() == 64 {
            "sha256"
        } else {
            "sha1"
        };
        self.run(
            host,
            root,
            PIN,
            &[&store, &checkpoint_ref(record), &record.tree_hash, format],
            4,
        )
        .await?;
        Ok(store)
    }

    async fn unpin(&self, record: &CheckpointRecord, store: &str) {
        let (host, root) = (&record.host_id, &record.repository_root);
        let args = [
            "update-ref",
            "--no-deref",
            "-d",
            &checkpoint_ref(record),
            &record.tree_hash,
        ];
        let _ = self.run(host, root, "\"$@\"", &args, 0).await;
        let git_dir = format!("--git-dir={store}");
        let mut private_args = vec![git_dir.as_str()];
        private_args.extend(args);
        let _ = self.run(host, root, "\"$@\"", &private_args, 0).await;
        let _ = self
            .run(host, root, "\"$@\"", &[&git_dir, "gc", "--auto"], 0)
            .await;
    }

    async fn run(
        &self,
        host: &str,
        directory: &str,
        script: &str,
        args: &[&str],
        before_git: usize,
    ) -> CoreResult<Vec<u8>> {
        let script = format!("{GIT_PREAMBLE}{script}");
        let args = ["-c", &script, "moshi-checkpoint"]
            .into_iter()
            .chain(args[..before_git].iter().copied())
            .chain(["git"])
            .chain(GIT_OPTIONS.iter().copied())
            .chain(args[before_git..].iter().copied());
        let mut request = command(host, "bash", args, GIT_TIMEOUT);
        request.cwd = Some(directory.into());
        let output = self.runner.exec_command(request).await?;
        if output.timed_out || output.exit_code != Some(0) {
            let stderr = String::from_utf8_lossy(&output.stderr[..output.stderr.len().min(2048)]);
            let message = format!("Git checkpoint failed. {}", stderr.trim());
            return crate::command_stdout(output, &message);
        }
        Ok(output.stdout)
    }
}

fn validate_text(value: &str, name: &str, limit: usize) -> CoreResult<()> {
    if value.trim().is_empty() || value.contains('\0') || value.len() > limit {
        return Err(CoreError::invalid_argument(format!("Invalid {name}")));
    }
    Ok(())
}

fn validate_directory(value: &str) -> CoreResult<()> {
    validate_text(value, "checkpoint directory", 4096)?;
    if !value.starts_with('/') || value.contains(['\r', '\n']) {
        return Err(CoreError::invalid_argument("Invalid checkpoint directory"));
    }
    Ok(())
}

fn is_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

fn valid_tree(hash: &str) -> bool {
    matches!(hash.len(), 40 | 64) && hash.bytes().all(is_hex)
}

fn checkpoint_ref(record: &CheckpointRecord) -> String {
    format!("refs/moshi/checkpoints/{}", record.id)
}

fn alternate_objects(store: &str) -> String {
    // Git accepts a C-quoted path, which also protects literal colons from list splitting.
    format!(
        "\"{}/objects\"",
        store.replace('\\', "\\\\").replace('"', "\\\"")
    )
}

fn lookup<'a>(
    history: &'a [CheckpointRecord],
    input: &CheckpointIdInput,
) -> CoreResult<&'a CheckpointRecord> {
    validate_text(&input.checkpoint_id, "checkpoint ID", 256)?;
    history
        .iter()
        .find(|entry| entry.id == input.checkpoint_id)
        .ok_or_else(|| CoreError::not_found("Checkpoint not found"))
}

fn bounded_history(
    entries: Vec<CheckpointRecord>,
    protected: Option<&str>,
) -> (Vec<CheckpointRecord>, Vec<CheckpointRecord>) {
    let mut sessions = std::collections::HashMap::new();
    let mut remaining = HISTORY_LIMIT;
    if let Some(entry) = entries
        .iter()
        .find(|entry| Some(entry.id.as_str()) == protected)
    {
        sessions.insert(entry.session_id.clone(), 1);
        remaining -= 1;
    }
    entries.into_iter().partition(|entry| {
        if Some(entry.id.as_str()) == protected {
            return true;
        }
        let count = sessions.entry(entry.session_id.clone()).or_default();
        if remaining == 0 || *count == SESSION_LIMIT {
            return false;
        }
        *count += 1;
        remaining -= 1;
        true
    })
}

fn diff_stats(stat: &str) -> (u64, u64, u64) {
    static STATS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^\s*(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?",
        )
        .expect("Git shortstat pattern")
    });
    let fields = STATS.captures(stat.trim_end().lines().last().unwrap_or_default());
    let number = |index| {
        fields
            .as_ref()
            .and_then(|fields| fields.get(index))
            .and_then(|field| field.as_str().parse().ok())
            .unwrap_or(0)
    };
    (number(1), number(2), number(3))
}

#[cfg(all(test, unix))]
mod tests;

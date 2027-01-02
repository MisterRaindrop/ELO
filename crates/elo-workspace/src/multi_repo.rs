use async_trait::async_trait;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::{CoreModule, RemoteCommandRunnerApi};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::worktrees::{WorktreeRegistry, lock_worktree_mutations};
use crate::{command_stdout, host_id, protocol_error, python_command};

pub const MULTI_REPO_RPC_METHODS: &[&str] = &[
    "multi-repo:discover",
    "multi-repo:import-code-workspace",
    "multi-repo:save-config",
    "multi-repo:load-config",
    "multi-repo:worktree-create",
    "multi-repo:worktree-remove",
    "multi-repo:status",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredRepo {
    pub path: String,
    pub relative_path: Option<String>,
    pub default_branch: Option<String>,
    pub submodule: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoProjectConfig {
    pub project_id: String,
    pub root_path: String,
    pub repositories: Vec<DiscoveredRepo>,
    #[serde(default)]
    pub external_folders: Vec<String>,
    #[serde(default)]
    pub ignore_repositories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverRepositoriesRequest {
    pub host_id: String,
    pub root_path: String,
    #[serde(default)]
    pub external_folders: Vec<String>,
    #[serde(default)]
    pub ignore_repositories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeWorkspaceRequest {
    pub host_id: String,
    pub workspace_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoWorktreeRequest {
    pub host_id: String,
    pub root_path: String,
    pub repository_paths: Vec<String>,
    pub target_root: String,
    pub branch_name: String,
    #[serde(default)]
    pub base_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoWorktreeEntry {
    pub repository_path: String,
    pub worktree_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoWorktree {
    pub branch_name: String,
    pub target_root: String,
    pub worktrees: Vec<MultiRepoWorktreeEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoStatusRequest {
    pub host_id: String,
    pub repository_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoStatus {
    pub path: String,
    pub branch: Option<String>,
    pub dirty_count: usize,
    /// Null when the branch has no upstream or HEAD is detached.
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProjectRequest {
    pub host_id: String,
    pub config: MultiRepoProjectConfig,
}

async fn run<T: DeserializeOwned>(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    operation: &str,
    input: impl Serialize,
    mutation: bool,
) -> CoreResult<T> {
    host_id(host)?;
    let input = serde_json::to_value(input)
        .map_err(|_| CoreError::internal("Could not encode multi-repo parameters"))?;
    // Each Git command has its own deadline. A host-level deadline could kill
    // the transaction during rollback, so mutations run to completion.
    let request = python_command(
        host,
        HOST_SCRIPT,
        json!({"operation": operation, "input": input}),
        if mutation { 0 } else { 60_000 },
    )?;
    let bytes = command_stdout(
        runner.exec_command(request).await?,
        "Multi-repo host command failed",
    )?;
    let result: Result<T, CoreError> = serde_json::from_slice(&bytes)
        .map_err(|_| protocol_error("Invalid multi-repo host response"))?;
    result
}

pub async fn discover_project_repositories(
    runner: &dyn RemoteCommandRunnerApi,
    request: &DiscoverRepositoriesRequest,
) -> CoreResult<Vec<DiscoveredRepo>> {
    run(runner, &request.host_id, "discover", request, false).await
}

pub async fn parse_code_workspace_folders(
    runner: &dyn RemoteCommandRunnerApi,
    request: &CodeWorkspaceRequest,
) -> CoreResult<Vec<String>> {
    run(runner, &request.host_id, "import", request, false).await
}

impl MultiRepoProjectConfig {
    /// Persists project metadata on the project host under `.elo/multi-repo.json`.
    pub async fn save(&self, registry: &WorktreeRegistry, host: &str) -> CoreResult<()> {
        run(registry.runner.as_ref(), host, "save", self, true).await
    }

    pub async fn load(
        registry: &WorktreeRegistry,
        request: &DiscoverRepositoriesRequest,
    ) -> CoreResult<Self> {
        run(
            registry.runner.as_ref(),
            &request.host_id,
            "load",
            request,
            false,
        )
        .await
    }
}

pub async fn create_multi_repo_worktree(
    registry: &WorktreeRegistry,
    request: MultiRepoWorktreeRequest,
) -> CoreResult<MultiRepoWorktree> {
    mutate(registry.clone(), request, false).await
}

pub async fn remove_multi_repo_worktree(
    registry: &WorktreeRegistry,
    request: MultiRepoWorktreeRequest,
) -> CoreResult<MultiRepoWorktree> {
    mutate(registry.clone(), request, true).await
}

async fn mutate(
    registry: WorktreeRegistry,
    request: MultiRepoWorktreeRequest,
    remove: bool,
) -> CoreResult<MultiRepoWorktree> {
    // Keep the mutation lock alive even if the client cancels the RPC.
    tokio::spawn(async move {
        let _held = lock_worktree_mutations().await;
        let host = &request.host_id;
        let runner = registry.runner.as_ref();
        if remove {
            let guard = registry.guard.as_ref().ok_or_else(|| {
                CoreError::new(
                    ErrorCode::Unavailable,
                    "Live worktree cleanup guard is unavailable",
                )
            })?;
            let plan: MultiRepoWorktree = run(runner, host, "planRemove", &request, false).await?;
            for entry in plan.worktrees {
                guard
                    .ensure_unreferenced(host, &entry.worktree_path)
                    .await?;
                guard
                    .prepare_sessions(host, &entry.worktree_path, false)
                    .await?;
                guard
                    .ensure_unreferenced(host, &entry.worktree_path)
                    .await?;
            }
        }
        run(
            runner,
            host,
            if remove { "remove" } else { "create" },
            &request,
            true,
        )
        .await
    })
    .await
    .map_err(|_| CoreError::internal("Multi-repo mutation task failed"))?
}

pub async fn multi_repo_status(
    runner: &dyn RemoteCommandRunnerApi,
    request: &MultiRepoStatusRequest,
) -> CoreResult<Vec<MultiRepoStatus>> {
    run(runner, &request.host_id, "status", request, false).await
}

pub struct WorktreesModule(pub WorktreeRegistry);

fn params<T: DeserializeOwned>(input: Value) -> CoreResult<T> {
    serde_json::from_value(input)
        .map_err(|_| CoreError::invalid_argument("Invalid multi-repo RPC parameters"))
}

fn encoded(value: impl Serialize) -> CoreResult<Value> {
    serde_json::to_value(value)
        .map_err(|_| CoreError::internal("Could not encode multi-repo response"))
}

impl WorktreesModule {
    pub async fn checkpoint_rpc(&self, method: &str, input: Value) -> CoreResult<Value> {
        let service = self.0.checkpoints.as_ref().ok_or_else(|| {
            CoreError::new(ErrorCode::Unavailable, "Checkpoint storage is unavailable")
        })?;
        service.dispatch(method.to_owned(), input).await
    }

    async fn pr_review_rpc(&self, method: String, input: Value) -> CoreResult<Value> {
        let service = self.0.pr_review.clone().ok_or_else(|| {
            CoreError::new(ErrorCode::Unavailable, "PR review storage is unavailable")
        })?;
        tokio::task::spawn_blocking(move || service.dispatch(&method, input))
            .await
            .map_err(|error| CoreError::internal(error.to_string()))?
    }

    async fn dispatch_multi_repo(&self, method: &str, input: Value) -> CoreResult<Value> {
        let runner = self.0.runner.as_ref();
        match method {
            "multi-repo:discover" => {
                encoded(discover_project_repositories(runner, &params(input)?).await?)
            }
            "multi-repo:import-code-workspace" => {
                encoded(parse_code_workspace_folders(runner, &params(input)?).await?)
            }
            "multi-repo:save-config" => {
                let request: SaveProjectRequest = params(input)?;
                encoded(request.config.save(&self.0, &request.host_id).await?)
            }
            "multi-repo:load-config" => {
                encoded(MultiRepoProjectConfig::load(&self.0, &params(input)?).await?)
            }
            "multi-repo:worktree-create" => {
                encoded(create_multi_repo_worktree(&self.0, params(input)?).await?)
            }
            "multi-repo:worktree-remove" => {
                encoded(remove_multi_repo_worktree(&self.0, params(input)?).await?)
            }
            "multi-repo:status" => encoded(multi_repo_status(runner, &params(input)?).await?),
            _ => Err(CoreError::new(
                ErrorCode::NotFound,
                "Unknown multi-repo RPC method",
            )),
        }
    }
}

#[async_trait]
impl CoreModule for WorktreesModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Worktrees
    }

    async fn handle_rpc(&self, request: RpcRequest) -> RpcResponse {
        let result = if request.method.starts_with("checkpoints.") {
            self.checkpoint_rpc(&request.method, request.params).await
        } else if request.method.starts_with("pr-review.") {
            self.pr_review_rpc(request.method, request.params).await
        } else if request.method.starts_with("multi-repo:") {
            self.dispatch_multi_repo(&request.method, request.params)
                .await
        } else {
            return crate::workspace_modules::WorktreesModule(self.0.clone())
                .handle_rpc(request)
                .await;
        };
        match result {
            Ok(result) => RpcResponse {
                id: request.id,
                ok: true,
                result: Some(result),
                error: None,
            },
            Err(error) => RpcResponse {
                id: request.id,
                ok: false,
                result: None,
                error: Some(error),
            },
        }
    }
}

// Git and path operations run on the repository host. Keeping the create and
// rollback steps in one host command also avoids a round trip per repository.
const HOST_SCRIPT: &str = r#"
import hashlib, json, os, re, subprocess, sys, tempfile
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import url2pathname

LIMIT = 128
SKIP = {'.git', 'node_modules', 'target', 'vendor'}
GIT_ENV = {
    k: v for k, v in os.environ.items()
    if k not in {'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
                 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
                 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'}
}
GIT_ENV.update(LC_ALL='C', GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0')

class Failure(Exception):
    def __init__(self, message, code='INVALID_ARGUMENT'):
        super().__init__(message)
        self.code = code

def git(directory, *args, allowed=(0,)):
    try:
        proc = subprocess.run(
            ['git', '-C', str(directory), *args], env=GIT_ENV,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
        )
    except subprocess.TimeoutExpired:
        raise Failure(f'Git timed out in {directory}', 'TIMEOUT')
    if proc.returncode not in allowed:
        detail = proc.stderr.decode('utf-8', 'replace').strip()[:600]
        raise Failure(f'Git {args[0]} failed in {directory}: {detail}', 'CONFLICT')
    return proc

def output(directory, *args, allowed=(0,)):
    text = git(directory, *args, allowed=allowed).stdout.decode('utf-8')
    return text[:-1] if text.endswith('\n') else text

def within(path, root):
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False

def path_value(value, base=None):
    if not isinstance(value, str) or not value or len(value) > 32768 or '\0' in value:
        raise Failure('Invalid workspace path')
    path = Path(value)
    if not path.is_absolute():
        if base is None:
            raise Failure('Workspace paths must be absolute')
        path = base / path
    return path

def directory(value, base=None):
    path = path_value(value, base).resolve()
    if not path.is_dir():
        raise Failure(f'Directory does not exist: {path}', 'NOT_FOUND')
    return path

def bounded(values):
    if not isinstance(values, list) or len(values) > LIMIT:
        raise Failure(f'Expected up to {LIMIT} entries')
    return values

def repo_identity(path, explicit=False):
    marker = path / '.git'
    if marker.is_symlink() or not (marker.is_dir() or marker.is_file()):
        return None
    top = output(path, 'rev-parse', '--show-toplevel', allowed=(0, 128))
    if not top or Path(top).resolve() != path:
        return None
    common = Path(output(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')).resolve()
    if not explicit:
        git_dir = Path(output(path, 'rev-parse', '--absolute-git-dir')).resolve()
        if git_dir != common:
            return None
    return common

def branch_exists(path, name):
    return git(path, 'show-ref', '--verify', '--quiet', 'refs/heads/' + name, allowed=(0, 1)).returncode == 0

def default_ref(path):
    origin = output(path, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD', allowed=(0, 1))
    if origin.startswith('refs/remotes/origin/'):
        name = origin[len('refs/remotes/origin/'):]
        return name, 'refs/heads/' + name if branch_exists(path, name) else origin
    configured = output(path, 'config', '--get', 'init.defaultBranch', allowed=(0, 1))
    current = output(path, 'symbolic-ref', '--short', '-q', 'HEAD', allowed=(0, 1))
    for name in dict.fromkeys((configured, 'main', 'master', current)):
        if name and branch_exists(path, name):
            return name, 'refs/heads/' + name
    return current or None, 'HEAD'

def discover(data):
    root = directory(data['rootPath'])
    ignore = {path_value(value, root).resolve() for value in bounded(data['ignoreRepositories'])}
    repos, identities = {}, set()

    def ignored(path):
        return path.name in SKIP or any(within(path, entry) for entry in ignore)

    def add(path, submodule=False, explicit=False):
        if ignored(path) or path in repos or len(repos) >= LIMIT:
            return path in repos
        common = repo_identity(path, explicit)
        if common is None or common in identities:
            return False
        identities.add(common)
        repos[path] = dict(path=str(path), relativePath=path.relative_to(root).as_posix()
                          if within(path, root) else None,
                          defaultBranch=default_ref(path)[0], submodule=submodule)
        modules = path / '.gitmodules'
        if modules.is_file() and not modules.is_symlink():
            entries = output(path, 'config', '--no-includes', '-z', '-f', str(modules),
                             '--get-regexp', r'^submodule\..*\.path$', allowed=(0, 1))
            for entry in entries.split('\0'):
                if '\n' not in entry:
                    continue
                candidate = path_value(entry.split('\n', 1)[1], path)
                child = candidate.resolve()
                if child != path and within(child, path) and not candidate.is_symlink():
                    add(child, submodule=True)
        return True

    def scan(path, depth, explicit=False):
        if len(repos) >= LIMIT or ignored(path):
            return
        add(path, explicit=explicit)
        if path != root and (path / '.git').exists():
            return
        if depth:
            for child in sorted(path.iterdir()):
                if len(repos) >= LIMIT:
                    break
                if child.is_dir() and not child.is_symlink():
                    scan(child, depth - 1)

    scan(root, 2, explicit=True)
    for folder in bounded(data['externalFolders']):
        scan(directory(folder, root), 2, explicit=True)
    return list(repos.values())

# Consume whole strings before comments, then consume whole strings before
# trailing commas. This preserves URLs, escaped quotes and comment-like text.
JSONC = re.compile(r'"(?:[^"\\]|\\.)*"|//[^\r\n]*|/\*.*?\*/', re.S)
TRAILING = re.compile(r'"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])', re.S)

def import_workspace(data):
    file = path_value(data['workspaceFile']).resolve()
    with file.open('rb') as handle:
        content = handle.read(1024 * 1024 + 1)
    if len(content) > 1024 * 1024:
        raise Failure('VS Code workspace file is too large')
    content = JSONC.sub(lambda match: match[0] if match[0].startswith('"') else ' ', content.decode('utf-8-sig'))
    value = json.loads(TRAILING.sub(lambda match: match[0] if match[0].startswith('"') else '', content))
    if not isinstance(value, dict):
        raise Failure('Expected a VS Code workspace object')
    paths = []
    for entry in bounded(value.get('folders')):
        if not isinstance(entry, dict):
            raise Failure('Invalid VS Code workspace folder')
        if 'path' in entry:
            paths.append(str(path_value(entry['path'], file.parent).resolve()))
        elif isinstance(entry.get('uri'), str):
            uri = urlsplit(entry['uri'])
            if uri.scheme == 'file' and uri.netloc in ('', 'localhost'):
                paths.append(str(path_value(url2pathname(uri.path)).resolve()))
        else:
            raise Failure('Workspace folder requires a path or URI')
    return list(dict.fromkeys(paths))

def config_file(data, save):
    root = directory(data['rootPath'])
    metadata = root / '.elo'
    file = metadata / 'multi-repo.json'
    if metadata.is_symlink() or file.is_symlink():
        raise Failure('Multi-repo metadata cannot be a symbolic link')
    if not save:
        if not file.is_file():
            raise Failure('Multi-repo configuration is missing', 'NOT_FOUND')
        return json.loads(file.read_text(encoding='utf-8'))
    if not data['projectId'].strip() or len(data['projectId']) > 512:
        raise Failure('Invalid project ID')
    for field in ('repositories', 'externalFolders', 'ignoreRepositories'):
        bounded(data[field])
    for repo in data['repositories']:
        path_value(repo['path'])
    for folder in data['externalFolders'] + data['ignoreRepositories']:
        path_value(folder, root)
    metadata.mkdir(mode=0o700, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=metadata, prefix='.multi-repo-')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            json.dump(data, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, file)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

def verify_branch(root, branch):
    if not isinstance(branch, str) or not branch or branch.startswith('-') or branch == 'HEAD':
        raise Failure('Invalid branch name')
    if git(root, 'check-ref-format', 'refs/heads/' + branch, allowed=(0, 1)).returncode:
        raise Failure('Invalid branch name')

def worktree_layout(data):
    root = directory(data['rootPath'])
    target = path_value(data['targetRoot'])
    if target.is_symlink():
        raise Failure('Worktree root cannot be a symbolic link')
    target = target.resolve()
    verify_branch(root, data['branchName'])
    repos = bounded(data['repositoryPaths'])
    if not repos:
        raise Failure('Select at least one repository')
    entries, common_dirs, destinations = [], set(), set()
    for source in repos:
        repo = directory(source)
        common = repo_identity(repo, explicit=True)
        if common is None or common in common_dirs:
            raise Failure(f'Expected a unique Git repository: {repo}')
        if within(repo, target) or within(common, target):
            raise Failure('Worktree root overlaps a source repository')
        if within(repo, root):
            path = target / repo.relative_to(root)
        else:
            suffix = hashlib.sha256(os.fsencode(repo)).hexdigest()[:12]
            path = target / '.external' / f'{repo.name[:80]}-{suffix}'
        if path in destinations:
            raise Failure(f'Duplicate worktree destination: {path}')
        common_dirs.add(common)
        destinations.add(path)
        entries.append((repo, common, path))
    entries.sort(key=lambda entry: (len(entry[2].parts), entry[2]))
    return target, entries

def verify_destination(target, path):
    if path.resolve() != path or not within(path, target):
        raise Failure(f'Unsafe worktree destination: {path}')

def remove_empty(paths):
    for path in sorted(paths, key=lambda path: len(path.parts), reverse=True):
        if path.is_dir() and not path.is_symlink() and not any(path.iterdir()):
            path.rmdir()

def parents_to_root(path, root):
    return [parent for parent in path.parents if within(parent, root)]

def snapshot(target, entries, branch):
    return dict(branchName=branch, targetRoot=str(target), worktrees=[
        dict(repositoryPath=str(repo), worktreePath=str(path)) for repo, _, path in entries
    ])

def registered_worktree(repo, path):
    records = output(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    for record in records:
        fields = record.split('\0')
        if fields[0] == 'worktree ' + str(path):
            return fields
    return []

def create(data):
    target, entries = worktree_layout(data)
    branch, base = data['branchName'], data.get('baseBranch')
    if base is not None:
        verify_branch(entries[0][0], base)
    if target.exists():
        raise Failure('Worktree root already exists', 'CONFLICT')
    created, made_dirs = [], set()
    try:
        missing = [parent for parent in target.parents if not parent.exists()]
        for parent in reversed(missing):
            parent.mkdir()
            made_dirs.add(parent)
        target.mkdir()
        made_dirs.add(target)
        for repo, _, path in entries:
            verify_destination(target, path)
            missing = [parent for parent in path.parents if not parent.exists()]
            for parent in reversed(missing):
                parent.mkdir()
                made_dirs.add(parent)
            existing = branch_exists(repo, branch)
            if existing:
                start = None
            else:
                ref = default_ref(repo)[1]
                if base:
                    local, remote = 'refs/heads/' + base, 'refs/remotes/origin/' + base
                    for candidate in (local, remote):
                        if git(repo, 'show-ref', '--verify', '--quiet', candidate, allowed=(0, 1)).returncode == 0:
                            ref = candidate
                            break
                start = output(repo, 'rev-parse', '--verify', ref + '^{commit}')
            # Record the attempt before Git runs so a timed-out add is checked too.
            created.append((repo, path, start))
            args = [str(path), branch] if existing else ['-b', branch, str(path), start]
            git(repo, '-c', 'core.hooksPath=' + os.devnull, 'worktree', 'add', '--no-guess-remote', *args)
    except (Failure, OSError) as error:
        rollback_errors = []
        for repo, path, start in reversed(created):
            try:
                if registered_worktree(repo, path):
                    git(repo, 'worktree', 'remove', '--force', '--', str(path))
                elif path.is_dir() and not path.is_symlink() and not any(path.iterdir()):
                    path.rmdir()
                if start is not None and branch_exists(repo, branch):
                    git(repo, 'update-ref', '-d', 'refs/heads/' + branch, start)
            except (Failure, OSError) as rollback_error:
                rollback_errors.append(str(rollback_error))
        remove_empty(made_dirs)
        if rollback_errors:
            raise Failure(f'{error}; rollback failed: {"; ".join(rollback_errors)}', 'IO_ERROR')
        raise
    return snapshot(target, entries, branch)

def remove(data, plan_only=False):
    target, entries = worktree_layout(data)
    branch = data['branchName']
    present = []
    for repo, common, path in entries:
        verify_destination(target, path)
        fields = registered_worktree(repo, path)
        if not fields and not (path / '.git').exists():
            continue
        if not fields or 'branch refs/heads/' + branch not in fields or any(
            field.startswith(('locked', 'prunable')) for field in fields
        ) or repo_identity(path, explicit=True) != common:
            raise Failure(f'Worktree no longer matches the requested layout: {path}', 'CONFLICT')
        children = [child.relative_to(path).as_posix() for _, _, child in entries
                    if child != path and within(child, path)]
        # Child worktrees are checked independently and removed first.
        excludes = [':(exclude,literal)' + child for child in children]
        if git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all',
               '--ignored', '--ignore-submodules=none', '--', *excludes).stdout:
            raise Failure(f'Worktree contains local changes: {path}', 'CONFLICT')
        present.append((repo, common, path))
    if not plan_only:
        for repo, _, path in reversed(present):
            git(repo, 'worktree', 'remove', '--', str(path))
            keep = {item[2] for item in entries}
            for _, _, parent in present:
                if parent != path and within(path, parent):
                    subpath = path.relative_to(parent).as_posix()
                    index = git(parent, 'ls-files', '--stage', '-z', '--', ':(literal)' + subpath).stdout
                    if any(record.startswith(b'160000 ') and record.endswith(b'\t' + os.fsencode(subpath))
                           for record in index.split(b'\0')):
                        path.mkdir()
                        keep.update(parents_to_root(path, target))
            remove_empty([p for p in parents_to_root(path, target) if p not in keep])
    return snapshot(target, present, branch)

def status(data):
    result = []
    for value in bounded(data['repositoryPaths']):
        path = directory(value)
        if repo_identity(path, explicit=True) is None:
            raise Failure(f'Expected a Git repository: {path}')
        branch = output(path, 'symbolic-ref', '--short', '-q', 'HEAD', allowed=(0, 1))
        records = iter(git(path, 'status', '--porcelain=v1', '-z',
                           '--untracked-files=all', '--ignore-submodules=none').stdout.split(b'\0'))
        count = 0
        for record in records:
            if record:
                count += 1
                if b'R' in record[:2] or b'C' in record[:2]:
                    next(records, None)
        upstream = output(path, 'rev-parse', '--verify', '-q', '@{upstream}', allowed=(0, 1, 128))
        ahead, behind = (map(int, output(path, 'rev-list', '--left-right', '--count', 'HEAD...' + upstream).split())
                         if upstream else (None, None))
        result.append(dict(path=str(path), branch=branch or None, dirtyCount=count, ahead=ahead, behind=behind))
    return result

request = json.load(sys.stdin)
try:
    op, data = request['operation'], request['input']
    result = {
        'discover': discover, 'import': import_workspace, 'create': create, 'remove': remove,
        'status': status, 'planRemove': lambda data: remove(data, plan_only=True),
        'save': lambda data: config_file(data, True), 'load': lambda data: config_file(data, False),
    }[op](data)
    print(json.dumps({'Ok': result}))
except Failure as error:
    print(json.dumps({'Err': dict(code=error.code, message=str(error))}))
except ValueError as error:
    print(json.dumps({'Err': dict(code='INVALID_ARGUMENT', message=str(error))}))
except OSError as error:
    print(json.dumps({'Err': dict(code='IO_ERROR', message=str(error))}))
"#;

#[cfg(test)]
#[path = "multi_repo_tests.rs"]
mod tests;

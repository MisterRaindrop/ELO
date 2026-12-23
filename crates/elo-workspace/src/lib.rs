//! Workspace services shared by the Rust core's local and SSH routes.

pub mod checkpoints;
pub mod cli_update;
pub mod multi_repo;
#[path = "module.rs"]
mod workspace_modules;

pub mod module {
    pub use crate::multi_repo::WorktreesModule;
    pub use crate::workspace_modules::{CliUpdateModule, SearchModule, UsageStatsModule};
}
pub mod pr_review;
pub mod search;
pub mod usage_stats;
pub mod worktrees;

pub use module::{CliUpdateModule, SearchModule, UsageStatsModule, WorktreesModule};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{CommandOutput, CommandRequest};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    fs::{self, File, OpenOptions},
    hash::{BuildHasher, RandomState},
    io::{self, Write},
    path::{Path, PathBuf},
};

pub const CRATE_NAME: &str = "elo-workspace";

fn state_id() -> String {
    let entropy = RandomState::new();
    let mut bytes = [0; 16];
    bytes[..8].copy_from_slice(&entropy.hash_one(0u8).to_be_bytes());
    bytes[8..].copy_from_slice(&entropy.hash_one(1u8).to_be_bytes());
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let id = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &id[..8],
        &id[8..12],
        &id[12..16],
        &id[16..20],
        &id[20..]
    )
}

#[derive(Clone)]
struct JsonStateFile(PathBuf);

impl JsonStateFile {
    fn new(directory: &Path, name: &str) -> Self {
        Self(directory.join(name))
    }

    // Lock a stable sibling because each publication replaces the data file's inode.
    fn lock(&self) -> CoreResult<File> {
        fs::create_dir_all(self.0.parent().expect("state directory")).map_err(state_io)?;
        let lock = private_file()
            .create(true)
            .truncate(false)
            .open(self.0.with_extension("json.lock"))
            .map_err(state_io)?;
        lock.lock().map_err(state_io)?;
        Ok(lock)
    }

    fn load<T: DeserializeOwned + Default>(&self) -> CoreResult<T> {
        match fs::read(&self.0) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
                CoreError::new(
                    ErrorCode::IoError,
                    format!("Invalid {}: {error}", self.0.display()),
                )
            }),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(T::default()),
            Err(error) => Err(state_io(error)),
        }
    }

    fn save<T: Serialize + ?Sized>(&self, value: &T) -> CoreResult<()> {
        let temporary = self.0.with_extension(format!("{}.tmp", state_id()));
        let mut file = private_file()
            .create_new(true)
            .open(&temporary)
            .map_err(state_io)?;
        let result = (|| {
            serde_json::to_writer(&mut file, value).map_err(io::Error::other)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temporary, &self.0)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        } else {
            // Publication already succeeded. A directory sync failure cannot roll it back.
            #[cfg(unix)]
            if let Err(error) = File::open(self.0.parent().expect("state directory"))
                .and_then(|parent| parent.sync_all())
            {
                tracing::warn!(%error, "Could not sync workspace state directory");
            }
        }
        result.map_err(state_io)
    }
}

fn private_file() -> OpenOptions {
    let mut options = File::options();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

fn state_io(error: io::Error) -> CoreError {
    CoreError::new(ErrorCode::IoError, format!("Workspace state: {error}"))
}

fn rpc_params<T: DeserializeOwned>(value: serde_json::Value) -> CoreResult<T> {
    serde_json::from_value(value).map_err(|error| {
        CoreError::invalid_argument(format!("Invalid workspace RPC parameters: {error}"))
    })
}

fn rpc_value(value: impl Serialize) -> CoreResult<serde_json::Value> {
    serde_json::to_value(value).map_err(|error| CoreError::internal(error.to_string()))
}

fn command(
    host_id: &str,
    executable: &str,
    args: impl IntoIterator<Item = impl Into<String>>,
    timeout_ms: u64,
) -> CommandRequest {
    CommandRequest {
        host_id: host_id.into(),
        executable: executable.into(),
        args: args.into_iter().map(Into::into).collect(),
        cwd: None,
        env: Default::default(),
        stdin: None,
        timeout_ms: Some(timeout_ms),
    }
}

// Carry the packaged script over stdin so the command stays below SSH and
// Windows argument limits. Each script still receives its original JSON request.
pub const PYTHON_STDIN_BOOTSTRAP: &str = "import io,json,sys; p=json.load(sys.stdin.buffer); sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps(p['request']).encode())); exec(compile(p['script'],'<elo-workspace>','exec'))";

fn python_command(
    host_id: &str,
    script: &str,
    request: serde_json::Value,
    timeout_ms: u64,
) -> CoreResult<CommandRequest> {
    let mut command = command(
        host_id,
        "python3",
        ["-I", "-B", "-c", PYTHON_STDIN_BOOTSTRAP],
        timeout_ms,
    );
    command.stdin = Some(
        serde_json::to_vec(&serde_json::json!({"script": script, "request": request}))
            .map_err(|_| CoreError::internal("Could not encode the host command request"))?,
    );
    Ok(command)
}

fn command_stdout(output: CommandOutput, operation: &str) -> CoreResult<Vec<u8>> {
    if output.timed_out {
        return Err(CoreError::retryable(ErrorCode::Timeout, operation));
    }
    if output.exit_code != Some(0) {
        return Err(CoreError::new(ErrorCode::IoError, operation));
    }
    Ok(output.stdout)
}

fn host_id(value: &str) -> CoreResult<()> {
    if value.is_empty() || value.len() > 512 || value.chars().any(char::is_control) {
        return Err(CoreError::invalid_argument("Invalid host ID"));
    }
    Ok(())
}

fn protocol_error(message: &str) -> CoreError {
    CoreError::new(ErrorCode::ProtocolError, message)
}

/// Reads one JSONL record without letting an oversized tool result grow the buffer.
fn read_bounded_line(
    reader: &mut impl std::io::BufRead,
    line: &mut Vec<u8>,
    limit: usize,
) -> std::io::Result<Option<bool>> {
    line.clear();
    let mut seen = false;
    let mut oversized = false;
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(seen.then_some(!oversized));
        }
        seen = true;
        let newline = chunk.iter().position(|&byte| byte == b'\n');
        let count = newline.map_or(chunk.len(), |position| position + 1);
        if !oversized && line.len() + count <= limit {
            line.extend_from_slice(&chunk[..count]);
        } else {
            oversized = true;
            line.clear();
        }
        reader.consume(count);
        if newline.is_some() {
            return Ok(Some(!oversized));
        }
    }
}

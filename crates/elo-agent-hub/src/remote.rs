use async_trait::async_trait;
use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    snapshot::HostRecord,
    traits::{
        CommandOutput, CommandRequest, HostStoreApi, RemoteCommandRunnerApi, RemoteEntry,
        RemoteReadResult,
    },
};

use crate::files::{self, TEXT_LIMIT};

/// Recheck the registered SSH identity before each command in a multi-step edit.
pub(crate) struct PinnedRunner<'a> {
    pub runner: &'a dyn RemoteCommandRunnerApi,
    pub hosts: &'a dyn HostStoreApi,
    pub host: &'a HostRecord,
}

impl PinnedRunner<'_> {
    async fn check(&self, host_id: &str) -> CoreResult<()> {
        use crate::remote_share_store::host_target_key;

        if host_id != self.host.id {
            return Err(CoreError::forbidden(
                "Remote Agent Hub host does not match the selected host",
            ));
        }
        let current = self
            .hosts
            .get_host(host_id)
            .await?
            .ok_or_else(|| CoreError::not_found("SSH host no longer exists"))?;
        if host_target_key(&current)? != host_target_key(self.host)? {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "SSH identity changed during the remote edit",
            ));
        }
        Ok(())
    }
}

#[async_trait]
impl RemoteCommandRunnerApi for PinnedRunner<'_> {
    async fn exec_command(&self, request: CommandRequest) -> CoreResult<CommandOutput> {
        self.check(&request.host_id).await?;
        self.runner.exec_command(request).await
    }

    async fn list_directory(
        &self,
        host_id: &str,
        path: &str,
        recursive: bool,
        since_mtime_ms: Option<i64>,
        limit: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        self.check(host_id).await?;
        self.runner
            .list_directory(host_id, path, recursive, since_mtime_ms, limit)
            .await
    }

    async fn read_file_chunk(
        &self,
        host_id: &str,
        path: &str,
        offset: u64,
        max_bytes: usize,
    ) -> CoreResult<RemoteReadResult> {
        self.check(host_id).await?;
        self.runner
            .read_file_chunk(host_id, path, offset, max_bytes)
            .await
    }
}

pub(crate) async fn script(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    purpose: &str,
    source: &str,
    args: &[&str],
    stdin: Option<Vec<u8>>,
) -> CoreResult<String> {
    let args = ["-c", source, purpose]
        .into_iter()
        .chain(args.iter().copied())
        .map(str::to_owned)
        .collect();
    let result = runner
        .exec_command(CommandRequest {
            host_id: host.to_owned(),
            executable: "sh".into(),
            args,
            cwd: None,
            env: Default::default(),
            stdin,
            timeout_ms: Some(30_000),
        })
        .await?;
    if result.timed_out {
        return Err(CoreError::retryable(
            ErrorCode::Timeout,
            format!("{purpose} timed out"),
        ));
    }
    if result.exit_code != Some(0) {
        tracing::debug!(host, purpose, exit = ?result.exit_code, "Agent Hub remote command failed");
        return Err(CoreError::new(
            ErrorCode::IoError,
            format!("{purpose} failed on the remote host"),
        ));
    }
    if result.stdout.len() > 16 * 1024 * 1024 {
        return Err(files::malformed("remote response size"));
    }
    String::from_utf8(result.stdout).map_err(|_| files::malformed("remote UTF-8 response"))
}

pub(crate) fn frame<'a>(
    raw: &'a str,
    start: &str,
    end: &str,
    fields: usize,
) -> CoreResult<Vec<&'a str>> {
    let lines: Vec<_> = raw.split('\n').collect();
    let at = lines
        .iter()
        .rposition(|line| *line == start)
        .ok_or_else(|| files::malformed("remote response marker"))?;
    if lines.get(at + fields + 1) != Some(&end) {
        return Err(files::malformed("remote response frame"));
    }
    Ok(lines[at + 1..at + fields + 1].to_vec())
}

pub(crate) fn remote_path(path: &str) -> CoreResult<&str> {
    if !path.starts_with('/') || path.contains(['\0', '\r', '\n']) {
        return Err(files::malformed("absolute remote path"));
    }
    Ok(path)
}

pub(crate) fn join(home: &str, relative: &str) -> String {
    format!("{}/{relative}", home.trim_end_matches('/'))
}

pub(crate) fn valid_digest(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn encode(data: &[u8]) -> Vec<u8> {
    let mut output = Vec::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let a = chunk[0];
        let b = *chunk.get(1).unwrap_or(&0);
        let c = *chunk.get(2).unwrap_or(&0);
        output.extend([
            BASE64[(a >> 2) as usize],
            BASE64[((a & 3) << 4 | b >> 4) as usize],
            if chunk.len() > 1 {
                BASE64[((b & 15) << 2 | c >> 6) as usize]
            } else {
                b'='
            },
            if chunk.len() > 2 {
                BASE64[(c & 63) as usize]
            } else {
                b'='
            },
        ]);
    }
    output
}

pub(crate) fn decode(data: &str) -> CoreResult<Vec<u8>> {
    let invalid = || files::malformed("remote base64 data");
    if !data.len().is_multiple_of(4) {
        return Err(invalid());
    }
    let index = |b| match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    let mut output = Vec::with_capacity(data.len() / 4 * 3);
    let mut groups = data.as_bytes().chunks_exact(4).peekable();
    while let Some(group) = groups.next() {
        let a = index(group[0]).ok_or_else(invalid)?;
        let b = index(group[1]).ok_or_else(invalid)?;
        output.push(a << 2 | b >> 4);
        if group[2] == b'=' {
            if group[3] != b'=' || groups.peek().is_some() || b & 15 != 0 {
                return Err(invalid());
            }
            break;
        }
        let c = index(group[2]).ok_or_else(invalid)?;
        output.push(b << 4 | c >> 2);
        if group[3] == b'=' {
            if groups.peek().is_some() || c & 3 != 0 {
                return Err(invalid());
            }
            break;
        }
        let d = index(group[3]).ok_or_else(invalid)?;
        output.push(c << 6 | d);
    }
    Ok(output)
}

pub(crate) fn decode_text(data: &str) -> CoreResult<String> {
    String::from_utf8(decode(data)?).map_err(|_| files::malformed("remote UTF-8 data"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileKind {
    Config,
    Instructions,
}

impl FileKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Config => "config",
            Self::Instructions => "instructions",
        }
    }
}

pub(crate) struct FileStatus {
    pub relative: String,
    pub detected: bool,
    pub exists: bool,
    pub detail: Option<CoreError>,
    pub repo: Option<String>,
    pub file: Option<RemoteFile>,
}

pub(crate) struct RemoteFile {
    pub target: String,
    pub hash: String,
    pub text: Option<String>,
}

const FILE_PROBE: &str = concat!(
    include_str!("scripts/file-common.sh"),
    include_str!("scripts/file-probe.sh")
);
const FILE_COMMIT: &str = concat!(
    include_str!("scripts/file-common.sh"),
    include_str!("scripts/file-commit.sh")
);

fn parse_file(line: &str, requested: &str, client: &str) -> CoreResult<FileStatus> {
    let fields: Vec<_> = line.split('\t').collect();
    let [
        target,
        hash,
        data,
        exists @ ("0" | "1"),
        detected @ ("0" | "1"),
        relative,
    ] = fields.as_slice()
    else {
        return Err(files::malformed("remote file response"));
    };
    let relative = decode_text(relative)?;
    if relative != requested && !(client == "opencode" && relative == format!("{requested}c")) {
        return Err(files::malformed("remote file response path"));
    }
    let mut status = FileStatus {
        relative,
        detected: *detected == "1",
        exists: *exists == "1",
        detail: None,
        repo: None,
        file: None,
    };
    if *hash == "blocked" {
        let repo = decode_text(data)?;
        remote_path(&repo)?;
        status.repo = Some(repo);
    } else if *hash == "error" {
        status.detail = Some(CoreError::new(
            ErrorCode::IoError,
            "Cannot safely read the remote file",
        ));
    } else {
        let target = decode_text(target)?;
        remote_path(&target)?;
        let text = match (*hash, status.exists) {
            ("missing", false) if data.is_empty() => None,
            (hash, true) if valid_digest(hash) => {
                let bytes = decode(data)?;
                if bytes.len() > TEXT_LIMIT {
                    return Err(files::malformed("remote file size"));
                }
                if files::sha256(&bytes) != hash {
                    status.detail = Some(files::changed("Remote file"));
                    return Ok(status);
                }
                Some(String::from_utf8(bytes).map_err(|_| files::malformed("remote UTF-8 file"))?)
            }
            _ => return Err(files::malformed("remote file checksum")),
        };
        status.file = Some(RemoteFile {
            target,
            hash: (*hash).to_owned(),
            text,
        });
    }
    Ok(status)
}

pub(crate) async fn probe_files(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    kind: FileKind,
    selection: &[(&str, &str)],
) -> CoreResult<(String, Vec<FileStatus>)> {
    let args = std::iter::once(kind.as_str())
        .chain(selection.iter().flat_map(|&(path, client)| [path, client]))
        .collect::<Vec<_>>();
    let stdout = script(
        runner,
        host,
        "moshi-agent-file-probe",
        FILE_PROBE,
        &args,
        None,
    )
    .await?;
    let fields = frame(
        &stdout,
        "MOSHI_AGENT_FILE_V1",
        "MOSHI_AGENT_FILE_END",
        selection.len() + 1,
    )?;
    let home = decode_text(fields[0])?;
    remote_path(&home)?;
    let files = fields[1..]
        .iter()
        .zip(selection)
        .map(|(line, &(path, client))| parse_file(line, path, client))
        .collect::<CoreResult<_>>()?;
    Ok((home, files))
}

pub(crate) async fn commit_file(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    kind: FileKind,
    home: &str,
    relative: &str,
    before: &RemoteFile,
    next: &str,
) -> CoreResult<()> {
    if next.len() > TEXT_LIMIT {
        return Err(files::malformed("remote file size"));
    }
    let args = [
        relative,
        &before.target,
        &before.hash,
        &files::sha256(next),
        home,
        kind.as_str(),
        if matches!(kind, FileKind::Config)
            && before
                .text
                .as_deref()
                .is_some_and(files::private_mcp_config)
        {
            "private"
        } else {
            "backup"
        },
    ];
    let stdout = script(
        runner,
        host,
        "moshi-agent-file-commit",
        FILE_COMMIT,
        &args,
        Some(encode(next.as_bytes())),
    )
    .await?;
    match stdout.lines().last().unwrap_or_default() {
        "MOSHI_AGENT_FILE_OK" => Ok(()),
        "MOSHI_AGENT_FILE_CONFLICT" => Err(files::changed("Remote file")),
        "MOSHI_AGENT_FILE_UNSAFE_BACKUP" => {
            Err(CoreError::forbidden("Remote backup must be a regular file"))
        }
        marker if marker.starts_with("MOSHI_AGENT_FILE_BLOCKED ") => Err(CoreError::forbidden(
            "Remote instruction target is inside a Git repository",
        )),
        _ => Err(files::malformed("remote file commit response")),
    }
}

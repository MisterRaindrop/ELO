//! Versioned global instructions and Markdown managed-block installation.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    traits::RemoteCommandRunnerApi,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    config_editor::AgentClient,
    files::{self, TEXT_LIMIT},
    remote::{self, FileKind, FileStatus},
    shim,
};

const STORE_LIMIT: usize = 256 * 1024;
const MALFORMED: &str = "Invalid Moshi managed instruction block";
static RESERVED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^<!--\s*moshi:managed:(begin\b|end\b).*-->$").unwrap());
static BEGIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^<!--\s*moshi:managed:begin[ \t]+version=1[ \t]+profile=([A-Za-z0-9._-]+)[ \t]+rev=(sha256:[0-9a-fA-F]{64})[ \t]+-->$").unwrap()
});
static END: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^<!--\s*moshi:managed:end[ \t]+-->$").unwrap());
static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([^\r\n]*)(\r\n|\r|\n|$)").unwrap());
static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^ {0,3}(`{3,}|~{3,})(.*)$").unwrap());

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Placement {
    Top,
    #[default]
    Bottom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstructionsConfig {
    pub schema_version: u8,
    pub placement: Placement,
    pub common: String,
    #[serde(default)]
    pub by_client: BTreeMap<String, String>,
    #[serde(default)]
    pub by_host: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub by_host_client: BTreeMap<String, BTreeMap<String, String>>,
}

impl Default for InstructionsConfig {
    fn default() -> Self {
        Self {
            schema_version: 1,
            placement: Placement::Bottom,
            common: String::new(),
            by_client: BTreeMap::new(),
            by_host: BTreeMap::new(),
            by_host_client: BTreeMap::new(),
        }
    }
}

impl InstructionsConfig {
    fn checked(mut self) -> CoreResult<Self> {
        if self.schema_version != 1 {
            return Err(files::malformed("global instructions schema"));
        }
        self.by_client = self
            .by_client
            .into_iter()
            .filter_map(|(key, value)| {
                let key = key.trim();
                matches!(key, "claude" | "codex" | "agy").then(|| (key.to_owned(), value))
            })
            .collect();
        self.by_host = self
            .by_host
            .into_iter()
            .filter_map(|(key, value)| {
                let key = key.trim();
                (!key.is_empty() && !key.chars().any(char::is_control))
                    .then(|| (key.to_owned(), value))
            })
            .collect();
        self.by_host_client = self
            .by_host_client
            .into_iter()
            .filter_map(|(host_key, clients)| {
                let host_key = host_key.trim();
                if host_key.is_empty() || host_key.chars().any(char::is_control) {
                    return None;
                }
                let cleaned: BTreeMap<String, String> = clients
                    .into_iter()
                    .filter_map(|(client_key, value)| {
                        let client_key = client_key.trim();
                        matches!(client_key, "claude" | "codex" | "agy")
                            .then(|| (client_key.to_owned(), value))
                    })
                    .collect();
                (!cleaned.is_empty()).then(|| (host_key.to_owned(), cleaned))
            })
            .collect();
        if std::iter::once(&self.common)
            .chain(self.by_client.values())
            .chain(self.by_host.values())
            .chain(
                self.by_host_client
                    .values()
                    .flat_map(|clients| clients.values()),
            )
            .any(|value| contains_reserved_marker(value))
        {
            return Err(CoreError::invalid_argument(
                "Global instructions contain a reserved Moshi managed block marker",
            ));
        }
        Ok(self)
    }

    pub fn compose(&self, client: AgentClient, host: &str) -> String {
        [
            Some(&self.common),
            self.by_client.get(client.id()),
            self.by_host.get(host),
            self.by_host_client
                .get(host)
                .and_then(|clients| clients.get(client.id())),
        ]
        .into_iter()
        .flatten()
        .map(|text| normalize(text).trim().to_owned())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
    }
}

pub struct InstructionStore {
    data: PathBuf,
}

impl InstructionStore {
    pub fn new(data_directory: impl Into<PathBuf>) -> Self {
        Self {
            data: data_directory.into(),
        }
    }

    fn path(&self, create: bool) -> CoreResult<PathBuf> {
        if create {
            fs::create_dir_all(&self.data).map_err(files::io_error)?;
        }
        let root = files::physical_path(&self.data)?;
        files::checked_path(&root, Path::new("agent-hub/instructions.json"), create)
    }

    pub fn get(&self) -> CoreResult<InstructionsConfig> {
        let path = self.path(false)?;
        match files::snapshot(&path, STORE_LIMIT)? {
            None => Ok(InstructionsConfig::default()),
            Some(file) => serde_json::from_slice::<InstructionsConfig>(&file.bytes)
                .map_err(|_| files::malformed("global instructions JSON"))?
                .checked(),
        }
    }

    pub fn save(&self, config: InstructionsConfig) -> CoreResult<InstructionsConfig> {
        let config = config.checked()?;
        let mut contents = serde_json::to_vec(&config)
            .map_err(|_| files::malformed("global instructions JSON"))?;
        contents.push(b'\n');
        if contents.len() > STORE_LIMIT {
            return Err(files::malformed(
                "global instructions size (maximum 256 KiB)",
            ));
        }
        let path = self.path(true)?;
        files::sync_lock(&path, || {
            files::write_private(&path, &contents, 0o600, STORE_LIMIT)
        })?;
        Ok(config)
    }
}

pub fn contains_reserved_marker(text: &str) -> bool {
    text.trim_start_matches('\u{feff}')
        .split(['\r', '\n'])
        .any(|line| RESERVED.is_match(line.trim()))
}

fn normalize(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn instruction_revision(body: &str) -> String {
    format!(
        "sha256:{}",
        files::sha256(
            normalize(body.strip_prefix('\u{feff}').unwrap_or(body)).trim_end_matches('\n')
        )
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstructionState {
    Installed,
    UpdateAvailable,
    Drift,
    OtherProfile,
    MalformedFence,
    GitRepoBlocked,
    NotInstalled,
    EmptySource,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstructionInspection {
    pub state: InstructionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_rev: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_rev: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip)]
    pub existing_managed: Option<String>,
}

impl InstructionInspection {
    fn new(state: InstructionState) -> Self {
        Self {
            state,
            current_rev: None,
            expected_rev: None,
            detected_profile: None,
            detail: None,
            existing_managed: None,
        }
    }

    fn failure(state: InstructionState, message: impl Into<String>) -> Self {
        Self {
            detail: Some(message.into()),
            ..Self::new(state)
        }
    }
}

#[derive(Clone, Copy)]
pub struct InstructionOptions<'a> {
    pub profile: &'a str,
    pub body: &'a str,
    pub placement: Placement,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum InstructionEdit {
    Apply,
    Remove,
}

struct Fence<'a> {
    start: usize,
    end: usize,
    profile: &'a str,
    revision: String,
    body: &'a str,
}
struct Parsed<'a> {
    bom: usize,
    eol: &'static str,
    fence: Option<Fence<'a>>,
}

fn ending(text: &str) -> Option<&'static str> {
    ["\r\n", "\n", "\r"]
        .into_iter()
        .find(|ending| text.ends_with(ending))
}

fn without_ending(text: &str) -> &str {
    ending(text).map_or(text, |eol| &text[..text.len() - eol.len()])
}

fn parse(text: &str) -> CoreResult<Parsed<'_>> {
    let invalid = || CoreError::invalid_argument(MALFORMED);
    let bom = usize::from(text.starts_with('\u{feff}')) * 3;
    let mut begin = None;
    let mut fence = None;
    let mut code = None;
    let (mut crlf, mut other) = (0, 0);
    for line in LINE.captures_iter(&text[bom..]) {
        let whole = line.get(0).unwrap();
        if whole.is_empty() {
            continue;
        }
        let content = line.get(1).unwrap().as_str();
        match &line[2] {
            "\r\n" => crlf += 1,
            "" => {}
            _ => other += 1,
        }
        let delimiter = CODE.captures(content);
        if let Some((ch, width)) = code {
            if delimiter.is_some_and(|found| {
                found[1].starts_with(ch)
                    && found[1].len() >= width
                    && found[2].trim_matches([' ', '\t']).is_empty()
            }) {
                code = None;
            }
            continue;
        }
        if let Some(found) = delimiter {
            let ch = found[1].as_bytes()[0] as char;
            if ch == '~' || !found[2].contains('`') {
                code = Some((ch, found[1].len()));
                continue;
            }
        }
        let marker = content.trim();
        match RESERVED
            .captures(marker)
            .and_then(|value| value.get(1))
            .map(|kind| kind.as_str())
        {
            Some("begin") => {
                if begin.is_some() {
                    return Err(invalid());
                }
                let header = BEGIN.captures(marker).ok_or_else(invalid)?;
                let profile = header.get(1).unwrap().as_str();
                shim::validate_profile(profile).map_err(|_| invalid())?;
                begin = Some((
                    whole.start() + bom,
                    whole.end() + bom,
                    profile,
                    header[2].to_ascii_lowercase(),
                ));
            }
            Some("end") => {
                let Some((start, body_start, profile, revision)) = begin.as_ref() else {
                    return Err(invalid());
                };
                if fence.is_some() || !END.is_match(marker) {
                    return Err(invalid());
                }
                fence = Some(Fence {
                    start: *start,
                    end: whole.end() + bom,
                    profile,
                    revision: revision.clone(),
                    body: without_ending(&text[*body_start..whole.start() + bom]),
                });
            }
            _ => {}
        }
    }
    if begin.is_some() && fence.is_none() {
        return Err(invalid());
    }
    Ok(Parsed {
        bom,
        eol: if crlf > other { "\r\n" } else { "\n" },
        fence,
    })
}

fn inspect(
    text: &str,
    parsed: &Parsed<'_>,
    options: InstructionOptions<'_>,
) -> InstructionInspection {
    use InstructionState::*;
    let expected_rev = instruction_revision(options.body);
    let empty = options.body.trim().is_empty();
    let Some(fence) = &parsed.fence else {
        return InstructionInspection {
            expected_rev: Some(expected_rev),
            ..InstructionInspection::new(if empty { EmptySource } else { NotInstalled })
        };
    };
    let current_rev = instruction_revision(fence.body);
    let correctly_placed = match options.placement {
        Placement::Top => fence.start == parsed.bom,
        Placement::Bottom => fence.end == text.len(),
    };
    let state = if fence.profile != options.profile {
        OtherProfile
    } else if fence.revision != current_rev {
        Drift
    } else if !empty && correctly_placed && fence.revision == expected_rev {
        Installed
    } else {
        UpdateAvailable
    };
    InstructionInspection {
        state,
        current_rev: Some(current_rev),
        expected_rev: Some(expected_rev),
        detected_profile: (state == OtherProfile).then(|| fence.profile.to_owned()),
        existing_managed: Some(fence.body.to_owned()),
        detail: None,
    }
}

pub fn inspect_instruction(
    raw: Option<&str>,
    options: InstructionOptions<'_>,
) -> InstructionInspection {
    let text = raw.unwrap_or("");
    match parse(text) {
        Ok(parsed) => inspect(text, &parsed, options),
        Err(error) => {
            InstructionInspection::failure(InstructionState::MalformedFence, error.message)
        }
    }
}

/// Returns changed text, or None when the operation is already satisfied.
pub fn edit_instruction(
    raw: Option<&str>,
    options: InstructionOptions<'_>,
    edit: InstructionEdit,
    force: bool,
) -> CoreResult<Option<String>> {
    shim::validate_profile(options.profile)?;
    if edit == InstructionEdit::Apply && contains_reserved_marker(options.body) {
        return Err(CoreError::invalid_argument(
            "Instruction text contains a reserved Moshi managed block marker",
        ));
    }
    let text = raw.unwrap_or("");
    let parsed = parse(text)?;
    let inspection = inspect(text, &parsed, options);
    match (inspection.state, edit, force) {
        (InstructionState::Drift, _, false) => {
            return Err(CoreError::new(ErrorCode::Conflict, "drift"));
        }
        (InstructionState::OtherProfile, _, false) => {
            return Err(CoreError::new(ErrorCode::Conflict, "other_profile"));
        }
        (InstructionState::Installed, InstructionEdit::Apply, _) => return Ok(None),
        _ => {}
    }
    let outside = if let Some(fence) = &parsed.fence {
        let prefix = &text[..fence.start];
        let prefix = if fence.end == text.len() && ending(text).is_none() {
            without_ending(prefix)
        } else {
            prefix
        };
        format!("{prefix}{}", &text[fence.end..])
    } else {
        text.to_owned()
    };
    if edit == InstructionEdit::Remove || options.body.trim().is_empty() {
        return Ok((outside != text).then_some(outside));
    }
    let bom = &text[..parsed.bom];
    let user = &outside[parsed.bom..];
    let eol = parsed.eol;
    let body = normalize(options.body)
        .trim_end_matches('\n')
        .replace('\n', eol);
    let revision = inspection
        .expected_rev
        .ok_or_else(|| CoreError::internal("Missing instruction revision"))?;
    let block = format!(
        "<!-- moshi:managed:begin version=1 profile={} rev={revision} -->{eol}{body}{eol}<!-- moshi:managed:end -->",
        options.profile
    );
    let next = match options.placement {
        Placement::Top => format!("{bom}{block}{eol}{user}"),
        Placement::Bottom if user.is_empty() || ending(user).is_some() => {
            format!("{bom}{user}{block}{eol}")
        }
        Placement::Bottom => format!("{bom}{user}{eol}{block}"),
    };
    if inspect_instruction(Some(&next), options).state != InstructionState::Installed {
        return Err(CoreError::invalid_argument(
            "The managed block cannot be inserted inside an unclosed Markdown code fence",
        ));
    }
    Ok((next != text).then_some(next))
}

fn repo_for(path: &Path) -> CoreResult<Option<&Path>> {
    for dir in path.parent().into_iter().flat_map(Path::ancestors) {
        if files::metadata(&dir.join(".git"))?.is_some() {
            return Ok(Some(dir));
        }
    }
    Ok(None)
}

fn git_error(repo: &str) -> String {
    format!("Global instruction target is inside Git repository {repo}")
}

pub fn inspect_instruction_file(
    path: &Path,
    options: InstructionOptions<'_>,
) -> (bool, InstructionInspection, Option<String>) {
    let read = || -> CoreResult<_> {
        let target = files::instruction_path(path)?;
        if let Some(repo) = repo_for(&target)? {
            return Ok((
                files::metadata(&target)?.is_some(),
                InstructionInspection::failure(
                    InstructionState::GitRepoBlocked,
                    git_error(&repo.to_string_lossy()),
                ),
                None,
            ));
        }
        let file = files::snapshot(&target, TEXT_LIMIT)?;
        let text = files::optional_text(&file)?;
        Ok((
            file.is_some(),
            inspect_instruction(text, options),
            text.map(str::to_owned),
        ))
    };
    read().unwrap_or_else(|error| {
        (
            false,
            InstructionInspection::failure(InstructionState::MalformedFence, error.message),
            None,
        )
    })
}

pub fn edit_instruction_file(
    path: &Path,
    options: InstructionOptions<'_>,
    edit: InstructionEdit,
    force: bool,
) -> CoreResult<bool> {
    let target = files::instruction_path(path)?;
    files::sync_lock(&target, || {
        for _ in 0..3 {
            let check = || {
                if files::instruction_path(path)? != target {
                    return Err(files::changed("Instruction path"));
                }
                if let Some(repo) = repo_for(&target)? {
                    return Err(CoreError::forbidden(git_error(&repo.to_string_lossy())));
                }
                Ok(())
            };
            check()?;
            let before = files::snapshot(&target, TEXT_LIMIT)?;
            let Some(next) =
                edit_instruction(files::optional_text(&before)?, options, edit, force)?
            else {
                return Ok(false);
            };
            fs::create_dir_all(
                target
                    .parent()
                    .ok_or_else(|| files::malformed("instruction path"))?,
            )
            .map_err(files::io_error)?;
            check()?;
            match files::replace(
                &target,
                before.as_ref(),
                next.as_bytes(),
                0o600,
                true,
                true,
                TEXT_LIMIT,
            ) {
                Err(error) if error.retryable => continue,
                result => return result.map(|()| true),
            }
        }
        Err(files::changed("Instruction file"))
    })
}

pub(crate) fn instruction_relative(client: AgentClient) -> CoreResult<&'static str> {
    match client {
        AgentClient::Claude => Ok(".claude/CLAUDE.md"),
        AgentClient::Codex => Ok(".codex/AGENTS.md"),
        AgentClient::Agy => Ok(".gemini/config/GEMINI.md"),
        _ => Err(CoreError::invalid_argument(
            "Unknown global instruction client",
        )),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstructionTarget {
    pub target_id: String,
    pub host_id: String,
    pub client: AgentClient,
    pub is_default_account: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub account_label: String,
    pub file_path: String,
    pub file_exists: bool,
    #[serde(flatten)]
    pub inspection: InstructionInspection,
}

impl InstructionTarget {
    pub fn preview(&self, text: Option<&str>, options: InstructionOptions<'_>) -> Value {
        let mut response = json!({"ok":false,"target":self,"composedBody":options.body});
        if let Some(body) = &self.inspection.existing_managed {
            response["existingManaged"] = json!(body);
        }
        if let Some(detail) = &self.inspection.detail {
            response["message"] = json!(detail);
        } else {
            match edit_instruction(text, options, InstructionEdit::Apply, true) {
                Ok(next) => {
                    response["ok"] = json!(true);
                    response["resultingPreview"] = json!(next.as_deref().or(text).unwrap_or(""));
                }
                Err(error) => response["message"] = json!(error.message),
            }
        }
        response
    }
}

fn remote_inspection(file: &FileStatus, options: InstructionOptions<'_>) -> InstructionInspection {
    if let Some(repo) = &file.repo {
        InstructionInspection::failure(InstructionState::GitRepoBlocked, git_error(repo))
    } else if let Some(error) = &file.detail {
        InstructionInspection::failure(InstructionState::MalformedFence, &error.message)
    } else {
        inspect_instruction(file.file.as_ref().and_then(|f| f.text.as_deref()), options)
    }
}

pub async fn inspect_remote_instructions(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    label: &str,
    profile: &str,
    config: &InstructionsConfig,
    clients: &[AgentClient],
) -> CoreResult<Vec<(InstructionTarget, Option<String>)>> {
    let selection = clients
        .iter()
        .map(|client| Ok((instruction_relative(*client)?, client.id())))
        .collect::<CoreResult<Vec<_>>>()?;
    let (home, statuses) =
        remote::probe_files(runner, host, FileKind::Instructions, &selection).await?;
    Ok(clients
        .iter()
        .zip(statuses)
        .map(|(&client, file)| {
            let body = config.compose(client, host);
            let inspection = remote_inspection(
                &file,
                InstructionOptions {
                    profile,
                    body: &body,
                    placement: config.placement,
                },
            );
            let target = InstructionTarget {
                target_id: format!("remote:{host}:{}", client.id()),
                host_id: host.into(),
                client,
                is_default_account: true,
                account_id: None,
                account_label: label.into(),
                file_path: remote::join(&home, &file.relative),
                file_exists: file.exists,
                inspection,
            };
            (target, file.file.and_then(|f| f.text))
        })
        .collect())
}

pub async fn edit_remote_instruction(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    client: AgentClient,
    options: InstructionOptions<'_>,
    edit: InstructionEdit,
    force: bool,
) -> CoreResult<bool> {
    let relative = instruction_relative(client)?;
    for _ in 0..4 {
        let (home, mut statuses) = remote::probe_files(
            runner,
            host,
            FileKind::Instructions,
            &[(relative, client.id())],
        )
        .await?;
        let status = statuses
            .pop()
            .ok_or_else(|| files::malformed("remote instruction status"))?;
        if let Some(repo) = status.repo {
            return Err(CoreError::forbidden(git_error(&repo)));
        }
        if let Some(error) = status.detail {
            if error.retryable {
                continue;
            }
            return Err(error);
        }
        let before = status
            .file
            .ok_or_else(|| files::malformed("remote instruction file"))?;
        let Some(next) = edit_instruction(before.text.as_deref(), options, edit, force)? else {
            return Ok(false);
        };
        match remote::commit_file(
            runner,
            host,
            FileKind::Instructions,
            &home,
            relative,
            &before,
            &next,
        )
        .await
        {
            Err(error) if error.retryable => continue,
            result => return result.map(|()| true),
        }
    }
    Err(files::changed("Remote instruction file"))
}

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::sync::{Arc, LazyLock, Mutex};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::RemoteCommandRunnerApi;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{host_id, python_command};

const SUPERVISOR: &str = include_str!("cli_update_supervisor.py");
static INSTALLATIONS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

struct InstallationLock(Vec<String>);

impl InstallationLock {
    fn acquire(keys: Vec<String>) -> Result<Self, Diagnostic> {
        let mut active = INSTALLATIONS
            .lock()
            .map_err(|_| Diagnostic::CommandFailed)?;
        if keys.iter().any(|key| active.contains(key)) {
            return Err(Diagnostic::Busy);
        }
        active.extend(keys.iter().cloned());
        Ok(Self(keys))
    }
}

impl Drop for InstallationLock {
    fn drop(&mut self) {
        if let Ok(mut active) = INSTALLATIONS.lock() {
            for key in &self.0 {
                active.remove(key);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Cli {
    Claude,
    Codex,
    Opencode,
    Opencode2,
    Gemini,
    Cursor,
    Kimi,
    QwenCode,
    Copilot,
    Grok,
    Codebuddy,
}

impl Cli {
    pub const ALL: [Self; 11] = [
        Self::Claude,
        Self::Codex,
        Self::Opencode,
        Self::Opencode2,
        Self::Gemini,
        Self::Cursor,
        Self::Kimi,
        Self::QwenCode,
        Self::Copilot,
        Self::Grok,
        Self::Codebuddy,
    ];

    pub fn executable(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Opencode => "opencode",
            Self::Opencode2 => "opencode2",
            Self::Gemini => "gemini",
            Self::Cursor => "cursor-agent",
            Self::Kimi => "kimi",
            Self::QwenCode => "qwen",
            Self::Copilot => "copilot",
            Self::Grok => "grok",
            Self::Codebuddy => "codebuddy",
        }
    }

    fn npm_package(self, installed: &str) -> Option<&'static str> {
        Some(match self {
            Self::Claude => "@anthropic-ai/claude-code",
            Self::Codex => "@openai/codex",
            Self::Opencode if at_least(installed, "2.0.0") => "@opencode/cli",
            Self::Opencode => "opencode-ai",
            Self::Opencode2 => "@opencode/cli",
            Self::Gemini => "@google/gemini-cli",
            Self::Cursor => return None,
            Self::Kimi => "@moonshot-ai/kimi-code",
            Self::QwenCode => "@qwen-code/qwen-code",
            Self::Copilot => "@github/copilot",
            Self::Grok => "@xai-official/grok",
            Self::Codebuddy => "@tencent-ai/codebuddy-code",
        })
    }

    pub fn release_source(self, installed: &str) -> ReleaseSource {
        match self {
            Self::Claude => ReleaseSource::Claude,
            Self::Codex => ReleaseSource::Github {
                repo: "openai/codex",
                tag_prefix: "rust-v",
            },
            Self::Cursor => ReleaseSource::AcpRegistry { id: "cursor" },
            _ => ReleaseSource::Npm {
                package: self.npm_package(installed).expect("npm-backed CLI"),
            },
        }
    }

    fn update_args(self) -> &'static [&'static str] {
        match self {
            Self::Opencode | Self::Opencode2 => &["upgrade"],
            Self::Kimi => &["update", "--yes"],
            _ => &["update"],
        }
    }

    fn install_family(self) -> &'static str {
        match self {
            Self::Opencode2 => "opencode",
            _ => self.executable(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum ReleaseSource {
    Claude,
    Github {
        repo: &'static str,
        tag_prefix: &'static str,
    },
    AcpRegistry {
        id: &'static str,
    },
    Npm {
        package: &'static str,
    },
}

static VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^[vV]?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
).expect("version regex")
});
static CANDIDATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[vV]?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?")
        .expect("candidate regex")
});
static ANSI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("ANSI regex"));
static CURSOR_HASH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)-(?:[0-9]{2}-[0-9]{2}-[0-9]{2}-)?[0-9a-f]{7,40}$")
        .expect("Cursor version regex")
});

struct Version<'a> {
    core: [&'a str; 3],
    prerelease: Vec<&'a str>,
}

fn numeric(value: &str) -> bool {
    value.bytes().all(|byte| byte.is_ascii_digit())
}

fn padded(value: &str) -> bool {
    value.len() > 1 && value.starts_with('0')
}

fn version_parts(value: &str, allow_padded: bool) -> Option<Version<'_>> {
    let captures = VERSION.captures(value.trim())?;
    let core = [1, 2, 3].map(|index| captures.get(index).expect("core field").as_str());
    let prerelease: Vec<_> = captures
        .get(4)
        .map(|m| m.as_str().split('.').collect())
        .unwrap_or_default();
    if (!allow_padded && core.iter().any(|value| padded(value)))
        || prerelease
            .iter()
            .any(|value| numeric(value) && padded(value))
    {
        return None;
    }
    Some(Version { core, prerelease })
}

fn normalize_version(cli: Cli, value: &str) -> Option<String> {
    let value = value.trim();
    let value = value.strip_prefix(['v', 'V']).unwrap_or(value);
    let value = if cli == Cli::Cursor {
        CURSOR_HASH.replace(value, "")
    } else {
        value.into()
    };
    version_parts(&value, cli == Cli::Cursor)?;
    Some(value.into_owned())
}

pub fn parse_cli_version(cli: Cli, output: &str) -> Option<String> {
    let plain = ANSI.replace_all(output, "");
    for item in CANDIDATE.find_iter(&plain) {
        let left = plain[..item.start()].chars().next_back();
        let mut right = plain[item.end()..].chars();
        let word = |ch: char| ch.is_alphanumeric() || ch == '_';
        if left.is_some_and(|ch| word(ch) || matches!(ch, '.' | '-'))
            || right.next().is_some_and(|ch| {
                word(ch) || matches!(ch, '+' | '-') || (ch == '.' && right.next().is_some_and(word))
            })
        {
            continue;
        }
        if let Some(version) = normalize_version(cli, item.as_str()) {
            return Some(version);
        }
    }
    None
}

fn compare_number(left: &str, right: &str) -> Ordering {
    let left = left.trim_start_matches('0');
    let right = right.trim_start_matches('0');
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

pub fn compare_versions(left: &str, right: &str) -> Option<Ordering> {
    let a = version_parts(left, true)?;
    let b = version_parts(right, true)?;
    for (left, right) in a.core.into_iter().zip(b.core) {
        let order = compare_number(left, right);
        if order != Ordering::Equal {
            return Some(order);
        }
    }
    match (a.prerelease.is_empty(), b.prerelease.is_empty()) {
        (true, false) => return Some(Ordering::Greater),
        (false, true) => return Some(Ordering::Less),
        _ => {}
    }
    for (left, right) in a.prerelease.iter().zip(&b.prerelease) {
        let order = match (numeric(left), numeric(right)) {
            (true, true) => compare_number(left, right),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => left.cmp(right),
        };
        if order != Ordering::Equal {
            return Some(order);
        }
    }
    Some(a.prerelease.len().cmp(&b.prerelease.len()))
}

fn at_least(left: &str, right: &str) -> bool {
    compare_versions(left, right).is_some_and(|order| order != Ordering::Less)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    Unix,
    Windows,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Installation {
    pub platform: Platform,
    pub program_path: String,
    pub real_path: String,
    pub installed_version: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum InstallChannel {
    Native,
    Npm,
    Homebrew,
    Winget,
    Unknown,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePlan {
    pub cli: Cli,
    pub install_id: String,
    pub installed_version: String,
    pub latest_version: Option<String>,
    pub update_available: Option<bool>,
    pub channel: InstallChannel,
    pub runnable: bool,
    pub command: Vec<String>,
    pub deferred_restart: bool,
    pub updates_outside_launcher: bool,
    pub release_source: ReleaseSource,
}

static BREW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(.+?/(Cellar|Caskroom)/([a-z0-9][a-z0-9_@.+-]*))(?:/|$)")
        .expect("Homebrew path regex")
});
static NPM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)/node_modules/((?:@[a-z0-9_.-]+/)?[a-z0-9_+-][a-z0-9_.+-]*)(?:/|$)")
        .expect("npm path regex")
});
static CLAUDE_NATIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"/\.local/(?:share/claude/versions/[^/]+(?:/claude)?|bin/claude)$|^/(?:usr/local|(?:Users|home)/[^/]+)/bin/claude$"
).expect("Claude path regex")
});

fn normalized_path(path: &str, platform: Platform) -> String {
    if platform == Platform::Windows {
        path.replace('\\', "/").to_lowercase()
    } else {
        path.into()
    }
}

fn package_path(path: &str) -> (Option<regex::Captures<'_>>, Option<regex::Captures<'_>>) {
    let brew = BREW.captures(path);
    let npm = NPM.captures_iter(path).last();
    (brew, npm)
}

pub fn canonical_install_target(installation: &Installation) -> String {
    let path = normalized_path(&installation.real_path, installation.platform);
    let (brew, npm) = package_path(&path);
    if let Some(brew) = brew {
        return brew[1].into();
    }
    if let Some(npm) = npm {
        return path[..npm.get(1).expect("package path").end()].into();
    }
    if let Some((root, _)) = path.split_once("/.local/share/claude/versions/") {
        return format!("{root}/.local/share/claude");
    }
    path
}

fn digest(value: &str) -> String {
    hex::encode(Sha256::digest(value))
}

/// Multiple route IDs can point at one SSH machine. Only installation identities
/// and updater families enter the keys. The supervisor acquires them on the host.
pub fn installation_lock_keys(cli: Cli, installation: &Installation) -> Vec<String> {
    let target = canonical_install_target(installation);
    let path = normalized_path(&installation.real_path, installation.platform);
    let (brew, npm) = package_path(&path);
    let mut names = BTreeSet::from([
        digest(&format!("path:{target}")),
        digest(&format!("cli:{}", cli.install_family())),
    ]);
    if brew.is_some() {
        names.insert(digest("manager:brew"));
    }
    if npm.is_some() {
        names.insert(digest("manager:npm"));
    }
    names.into_iter().collect()
}

pub fn plan_update(
    cli: Cli,
    installation: &Installation,
    latest: Option<&str>,
) -> CoreResult<UpdatePlan> {
    let installed = normalize_version(cli, &installation.installed_version)
        .ok_or_else(|| CoreError::invalid_argument("Invalid installed version"))?;
    let latest = latest
        .map(|value| {
            normalize_version(cli, value)
                .ok_or_else(|| CoreError::invalid_argument("Invalid latest release version"))
        })
        .transpose()?;
    let path = normalized_path(&installation.real_path, installation.platform);
    let (brew, npm) = package_path(&path);
    let mut channel = if brew.is_some() {
        InstallChannel::Homebrew
    } else if npm.is_some() {
        InstallChannel::Npm
    } else {
        InstallChannel::Native
    };
    let brew_command = || {
        let mut command = vec!["brew".into(), "upgrade".into()];
        if let Some(info) = brew.as_ref() {
            if info[2].eq_ignore_ascii_case("Caskroom") {
                command.push("--cask".into());
            }
            command.push(info[3].into());
        }
        command
    };
    let npm_command = || {
        vec![
            "npm".into(),
            "install".into(),
            "-g".into(),
            format!(
                "{}@latest",
                cli.npm_package(&installed).expect("npm-backed CLI")
            ),
        ]
    };
    let manual_cli = || {
        std::iter::once(cli.executable().into())
            .chain(cli.update_args().iter().map(|arg| (*arg).into()))
            .collect::<Vec<String>>()
    };
    let installed_cli = || {
        std::iter::once(installation.program_path.clone())
            .chain(cli.update_args().iter().map(|arg| (*arg).into()))
            .collect::<Vec<String>>()
    };
    let package_matches = npm
        .as_ref()
        .is_some_and(|pkg| Some(&pkg[1]) == cli.npm_package(&installed));
    let (mut runnable, mut command) = match cli {
        Cli::Claude if brew.is_some() => (false, brew_command()),
        Cli::Claude if path.contains("/winget/") => {
            channel = InstallChannel::Winget;
            (
                false,
                vec![
                    "winget".into(),
                    "upgrade".into(),
                    "Anthropic.ClaudeCode".into(),
                ],
            )
        }
        Cli::Claude if package_matches => (false, npm_command()),
        Cli::Claude if CLAUDE_NATIVE.is_match(&path) => (true, installed_cli()),
        Cli::Claude => {
            channel = InstallChannel::Unknown;
            (false, manual_cli())
        }
        Cli::Codex
            if path.starts_with("/nix/store/")
                || path.starts_with("/opt/local/")
                || path.starts_with("/snap/")
                || (npm.is_some() && !package_matches) =>
        {
            channel = InstallChannel::Unknown;
            (
                false,
                if at_least(&installed, "0.126.0") {
                    manual_cli()
                } else {
                    npm_command()
                },
            )
        }
        Cli::Codex if !at_least(&installed, "0.126.0") => (
            false,
            if brew.is_some() {
                brew_command()
            } else {
                npm_command()
            },
        ),
        Cli::Opencode if brew.is_some() && !at_least(&installed, "2.0.0") => {
            (false, brew_command())
        }
        Cli::Gemini if brew.as_ref().is_some_and(|pkg| &pkg[3] == "gemini-cli") => {
            (false, brew_command())
        }
        Cli::Gemini => {
            if !package_matches {
                channel = InstallChannel::Unknown;
            }
            (false, npm_command())
        }
        Cli::Kimi | Cli::QwenCode if brew.is_some() => (false, brew_command()),
        Cli::Kimi if !at_least(&installed, "2.0.0") => (false, npm_command()),
        Cli::QwenCode if !at_least(&installed, "0.20.0") => (false, npm_command()),
        _ => (true, installed_cli()),
    };
    if installation.platform == Platform::Windows && runnable {
        runnable = false;
        command = manual_cli();
    }
    let install_id = digest(&format!(
        "{:?}\0{}\0{}\0{}",
        installation.platform,
        installation.program_path,
        installation.real_path,
        canonical_install_target(installation)
    ));
    Ok(UpdatePlan {
        cli,
        install_id,
        installed_version: installed.clone(),
        update_available: latest.as_ref().map(|value| !at_least(&installed, value)),
        latest_version: latest,
        channel,
        runnable,
        command,
        deferred_restart: runnable && cli == Cli::Kimi,
        updates_outside_launcher: matches!(cli, Cli::Copilot | Cli::QwenCode),
        release_source: cli.release_source(&installed),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Diagnostic {
    NotFound,
    ManualOnly,
    InstallChanged,
    Busy,
    TimeoutIdle,
    TimeoutMax,
    TimeoutAfterExit,
    Disconnected,
    PermissionDenied,
    Network,
    StillOutdated,
    CommandFailed,
}

impl Diagnostic {
    pub fn summary(self) -> &'static str {
        match self {
            Self::NotFound => "The CLI installation could not be found.",
            Self::ManualOnly => "This installation requires a manual update.",
            Self::InstallChanged => "The CLI installation changed. Check for updates again.",
            Self::Busy => "An updater is already using this installation.",
            Self::TimeoutIdle => "The updater stopped producing output.",
            Self::TimeoutMax => "The updater exceeded its time limit.",
            Self::TimeoutAfterExit => "Updater processes remained after the main process exited.",
            Self::Disconnected => "The update host became unavailable.",
            Self::PermissionDenied => "The updater could not access a required file or command.",
            Self::Network => "The updater could not reach a required network service.",
            Self::StillOutdated => "The installed version is still behind the requested release.",
            Self::CommandFailed => "The updater did not complete successfully.",
        }
    }
}

/// Diagnostics expose fixed categories only. Updater output can contain opaque
/// credentials without any recognizable prefix, so it never becomes display text.
pub fn redact_failure(output: &[u8]) -> Diagnostic {
    let text = String::from_utf8_lossy(output).to_ascii_lowercase();
    if [
        "eacces",
        "eperm",
        "permission denied",
        "operation not permitted",
    ]
    .iter()
    .any(|word| text.contains(word))
    {
        Diagnostic::PermissionDenied
    } else if [
        "enotfound",
        "eai_again",
        "econnreset",
        "econnrefused",
        "etimedout",
        "enetunreach",
        "could not resolve",
        "network is unreachable",
        "failed to fetch",
        "certificate verify failed",
    ]
    .iter()
    .any(|word| text.contains(word))
    {
        Diagnostic::Network
    } else {
        Diagnostic::CommandFailed
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRequest {
    pub host_id: String,
    pub cli: Cli,
    pub latest_version: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRequest {
    pub host_id: String,
    pub cli: Cli,
    pub latest_version: String,
    pub install_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    pub ok: bool,
    pub installed_version: Option<String>,
    pub deferred_restart: bool,
    pub diagnostic: Option<Diagnostic>,
    pub summary: Option<&'static str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    v: u8,
    ok: bool,
    diagnostic: Option<Diagnostic>,
    installation: Option<Installation>,
}

#[derive(Clone)]
pub struct CliUpdater {
    runner: Arc<dyn RemoteCommandRunnerApi>,
}

impl CliUpdater {
    pub fn new(runner: Arc<dyn RemoteCommandRunnerApi>) -> Self {
        Self { runner }
    }

    async fn supervise(
        &self,
        host: &str,
        input: Value,
        timeout_ms: u64,
    ) -> Result<Receipt, Diagnostic> {
        let req = python_command(host, SUPERVISOR, input, timeout_ms)
            .map_err(|_| Diagnostic::CommandFailed)?;
        let output = self
            .runner
            .exec_command(req)
            .await
            .map_err(|error| match error.code {
                ErrorCode::Timeout => Diagnostic::TimeoutMax,
                ErrorCode::Unavailable | ErrorCode::Cancelled => Diagnostic::Disconnected,
                _ => Diagnostic::CommandFailed,
            })?;
        if output.timed_out {
            return Err(Diagnostic::TimeoutMax);
        }
        if output.exit_code != Some(0) {
            return Err(redact_failure(&output.stderr));
        }
        let line = output
            .stdout
            .split(|&byte| byte == b'\n')
            .rev()
            .find(|line| !line.iter().all(u8::is_ascii_whitespace))
            .ok_or(Diagnostic::CommandFailed)?;
        let receipt: Receipt =
            serde_json::from_slice(line).map_err(|_| Diagnostic::CommandFailed)?;
        if receipt.v != 1 {
            return Err(Diagnostic::CommandFailed);
        }
        if !receipt.ok {
            return Err(receipt.diagnostic.unwrap_or(Diagnostic::CommandFailed));
        }
        Ok(receipt)
    }

    async fn probe(&self, host: &str, cli: Cli) -> Result<Installation, Diagnostic> {
        let result = self
            .supervise(
                host,
                json!({
                    "op": "probe", "program": cli.executable(),
                }),
                20_000,
            )
            .await?;
        result.installation.ok_or(Diagnostic::CommandFailed)
    }

    pub async fn check(&self, request: CheckRequest) -> CoreResult<UpdatePlan> {
        host_id(&request.host_id)?;
        let installation =
            self.probe(&request.host_id, request.cli)
                .await
                .map_err(|diagnostic| {
                    CoreError::new(
                        if diagnostic == Diagnostic::NotFound {
                            ErrorCode::NotFound
                        } else {
                            ErrorCode::Unavailable
                        },
                        diagnostic.summary(),
                    )
                })?;
        plan_update(
            request.cli,
            &installation,
            request.latest_version.as_deref(),
        )
    }

    pub async fn update(&self, request: UpdateRequest) -> CoreResult<UpdateResult> {
        host_id(&request.host_id)?;

        if normalize_version(request.cli, &request.latest_version).is_none() {
            return Err(CoreError::invalid_argument(
                "Invalid latest release version",
            ));
        }
        let updater = self.clone();
        // Keep the controller's lock until the runner finishes, even if the RPC
        // caller disconnects. The host lock also covers separate controllers.
        let result = tokio::spawn(async move { updater.update_inner(request).await })
            .await
            .map_err(|_| CoreError::internal("CLI update task failed"))?;
        Ok(match result {
            Ok((version, deferred_restart)) => UpdateResult {
                ok: true,
                installed_version: Some(version),
                deferred_restart,
                diagnostic: None,
                summary: None,
            },
            Err(diagnostic) => UpdateResult {
                ok: false,
                installed_version: None,
                deferred_restart: false,
                diagnostic: Some(diagnostic),
                summary: Some(diagnostic.summary()),
            },
        })
    }

    async fn update_inner(&self, request: UpdateRequest) -> Result<(String, bool), Diagnostic> {
        let cli = request.cli;
        let host = &request.host_id;
        let installation = self.probe(host, cli).await?;
        let plan = plan_update(cli, &installation, Some(&request.latest_version))
            .map_err(|_| Diagnostic::InstallChanged)?;
        if request.install_id != plan.install_id {
            return Err(Diagnostic::InstallChanged);
        }
        if plan.update_available == Some(false) {
            return Ok((plan.installed_version, false));
        }
        if !plan.runnable {
            return Err(Diagnostic::ManualOnly);
        }
        let lock = InstallationLock::acquire(installation_lock_keys(cli, &installation))?;
        let receipt = self
            .supervise(
                host,
                json!({
                    "op": "update", "program": cli.executable(),
                    "installation": installation, "args": cli.update_args(),
                    "lockKeys": lock.0,
                }),
                335_000,
            )
            .await?;
        let after = receipt.installation.ok_or(Diagnostic::NotFound)?;
        let version =
            normalize_version(cli, &after.installed_version).ok_or(Diagnostic::NotFound)?;
        if !at_least(
            &version,
            plan.latest_version
                .as_deref()
                .ok_or(Diagnostic::InstallChanged)?,
        ) && !(plan.deferred_restart && version == plan.installed_version)
        {
            return Err(Diagnostic::StillOutdated);
        }
        Ok((version, plan.deferred_restart))
    }
}

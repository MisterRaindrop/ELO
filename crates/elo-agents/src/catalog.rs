use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAgent {
    pub id: String,
    pub label: String,
    pub launch: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acp: Option<Vec<String>>,
    #[serde(flatten)]
    pub metadata: BTreeMap<String, Value>,
}

// ELO v0.20.0 src/shared/agent-catalog.ts, adapted from Orca (MIT, Copyright 2026 Lovecast Inc.).
static BUILTINS: LazyLock<Vec<TerminalAgent>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("builtin_agents.json")).expect("valid built-in catalog")
});

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", deny_unknown_fields)]
pub enum WorkingDirectory {
    Workspace,
    Home,
    Absolute { path: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<WorkingDirectory>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "protocol", rename_all = "kebab-case")]
pub enum CustomAgent {
    Cli(CustomCommandAgent),
    Acp(CustomCommandAgent),
    OpenaiCompatible(CustomApiAgent),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomCommandAgent {
    pub id: String,
    pub display_name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<WorkingDirectory>,
}

impl CustomCommandAgent {
    pub fn launch_config(&self) -> CommandConfig {
        CommandConfig {
            command: self.command.clone(),
            args: self.args.clone(),
            env_keys: self.env_keys.clone(),
            working_directory: self.working_directory.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomApiAgent {
    pub id: String,
    pub display_name: String,
    pub base_url: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
}

impl CustomAgent {
    pub fn id(&self) -> &str {
        match self {
            Self::Cli(agent) | Self::Acp(agent) => &agent.id,
            Self::OpenaiCompatible(agent) => &agent.id,
        }
    }

    fn validate(&mut self) -> CoreResult<()> {
        static ID: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{1,47}$").unwrap());
        if !ID.is_match(self.id()) {
            return Err(CoreError::invalid_argument("Invalid custom agent ID"));
        }
        if BUILTINS.iter().any(|agent| agent.id == self.id()) {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Agent ID belongs to a built-in",
            ));
        }
        match self {
            Self::Cli(agent) | Self::Acp(agent) => {
                validate_label(&mut agent.display_name, 80)?;
                agent.launch_config().validate()
            }
            Self::OpenaiCompatible(agent) => {
                validate_label(&mut agent.display_name, 80)?;
                validate_label(&mut agent.model, 256)?;
                base_url(&agent.base_url)?;
                if agent
                    .api_key_env
                    .as_deref()
                    .is_some_and(|key| !is_env_key(key))
                {
                    return Err(CoreError::invalid_argument(
                        "Invalid API-key environment name",
                    ));
                }
                Ok(())
            }
        }
    }
}

fn validate_label(label: &mut String, limit: usize) -> CoreResult<()> {
    *label = label.trim().to_owned();
    if label.is_empty() || label.chars().count() > limit || label.chars().any(char::is_control) {
        return Err(CoreError::invalid_argument("Invalid display name or model"));
    }
    Ok(())
}

fn is_env_key(key: &str) -> bool {
    static KEY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$").unwrap());
    KEY.is_match(key)
}

fn is_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\');
    (Path::new(path).is_absolute() || path.starts_with('/') || drive)
        && !path.split(['/', '\\']).any(|part| part == "..")
        && !path.chars().any(char::is_control)
}

pub(crate) fn base_url(value: &str) -> CoreResult<Url> {
    if value.len() <= 4096
        && !value.contains(['\\', '@', '?', '#'])
        && !value.chars().any(|c| c.is_whitespace() || c.is_control())
        && let Ok(url) = Url::parse(value)
        && matches!(url.scheme(), "http" | "https")
        && value
            .split_once("://")
            .is_some_and(|(_, authority)| !authority.starts_with('/'))
        && url.has_host()
    {
        return Ok(url);
    }
    Err(CoreError::invalid_argument(
        "Expected an HTTP(S) base URL without credentials, query or fragment",
    ))
}

impl CommandConfig {
    pub fn new(command: impl Into<String>, args: Vec<String>) -> Self {
        Self {
            command: command.into(),
            args,
            env_keys: Vec::new(),
            working_directory: None,
        }
    }

    fn validate(&self) -> CoreResult<()> {
        static NAME: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9._-]*$").unwrap());
        if self.command.len() > 4096
            || !(NAME.is_match(&self.command) || is_absolute(&self.command))
        {
            return Err(CoreError::invalid_argument(
                "Expected an executable name or absolute path",
            ));
        }
        if self.args.len() > 128
            || self
                .args
                .iter()
                .any(|arg| arg.len() > 8192 || arg.contains('\0'))
        {
            return Err(CoreError::invalid_argument("Invalid executable arguments"));
        }
        let mut keys = BTreeSet::new();
        if self.env_keys.len() > 64
            || self
                .env_keys
                .iter()
                .any(|key| !is_env_key(key) || !keys.insert(key))
        {
            return Err(CoreError::invalid_argument(
                "Invalid or duplicate environment name",
            ));
        }
        if let Some(WorkingDirectory::Absolute { path }) = &self.working_directory
            && (path.len() > 4096 || !is_absolute(path))
        {
            return Err(CoreError::invalid_argument(
                "Expected an absolute working directory",
            ));
        }
        Ok(())
    }

    pub fn resolve_cwd(&self, workspace: &Path) -> CoreResult<PathBuf> {
        let cwd = match &self.working_directory {
            None | Some(WorkingDirectory::Workspace) => workspace.to_owned(),
            Some(WorkingDirectory::Home) => std::env::home_dir()
                .ok_or_else(|| CoreError::not_found("Home directory is unavailable"))?,
            Some(WorkingDirectory::Absolute { path }) => path.into(),
        };
        if !cwd.is_absolute() {
            return Err(CoreError::invalid_argument(
                "Working directory must be absolute on this host",
            ));
        }
        Ok(cwd)
    }

    pub fn process(&self, cwd: &Path) -> CoreResult<Command> {
        self.validate()?;
        let mut command = Command::new(&self.command);
        command.args(&self.args).current_dir(cwd);
        Ok(command)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum CatalogEntry {
    Builtin(TerminalAgent),
    Custom(CustomAgent),
}

#[derive(Default)]
pub struct AgentCatalog {
    custom: RwLock<BTreeMap<String, CustomAgent>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    version: u32,
    agents: Vec<CustomAgent>,
}

impl AgentCatalog {
    pub fn builtins(&self) -> &[TerminalAgent] {
        &BUILTINS
    }

    pub fn list(&self) -> Vec<CatalogEntry> {
        BUILTINS
            .iter()
            .cloned()
            .map(CatalogEntry::Builtin)
            .chain(
                self.custom
                    .read()
                    .unwrap()
                    .values()
                    .cloned()
                    .map(CatalogEntry::Custom),
            )
            .collect()
    }

    pub fn get(&self, id: &str) -> CoreResult<CatalogEntry> {
        let custom_id = id.strip_prefix("custom:");
        custom_id
            .is_none()
            .then(|| BUILTINS.iter().find(|agent| agent.id == id))
            .flatten()
            .cloned()
            .map(CatalogEntry::Builtin)
            .or_else(|| {
                self.custom
                    .read()
                    .unwrap()
                    .get(custom_id.unwrap_or(id))
                    .cloned()
                    .map(CatalogEntry::Custom)
            })
            .ok_or_else(|| CoreError::not_found("Agent not found"))
    }

    pub fn register(&self, mut agent: CustomAgent) -> CoreResult<CustomAgent> {
        agent.validate()?;
        self.custom
            .write()
            .unwrap()
            .insert(agent.id().to_owned(), agent.clone());
        Ok(agent)
    }

    /// Atomically replace the custom catalog from the versioned ELO JSON file format.
    pub fn load_json(&self, json: &str) -> CoreResult<usize> {
        let registry: Registry = serde_json::from_str(json).map_err(|err| {
            CoreError::invalid_argument(format!("Invalid custom-agent registry: {err}"))
        })?;
        if registry.version != 1 {
            return Err(CoreError::invalid_argument(
                "Unsupported custom-agent registry version",
            ));
        }
        let mut custom = BTreeMap::new();
        for mut agent in registry.agents {
            agent.validate()?;
            if custom.insert(agent.id().to_owned(), agent).is_some() {
                return Err(CoreError::invalid_argument(
                    "Duplicate agent ID in registry",
                ));
            }
        }
        let count = custom.len();
        *self.custom.write().unwrap() = custom;
        Ok(count)
    }

    pub fn remove(&self, id: &str) -> bool {
        let id = id.strip_prefix("custom:").unwrap_or(id);
        self.custom.write().unwrap().remove(id).is_some()
    }

    pub fn acp_command(&self, id: &str) -> CoreResult<CommandConfig> {
        self.acp_launch(id).map(|(command, _)| command)
    }

    pub(crate) fn acp_launch(&self, id: &str) -> CoreResult<(CommandConfig, bool)> {
        match self.get(id)? {
            CatalogEntry::Builtin(agent) if agent.acp.is_some() => Ok((
                CommandConfig::new(&agent.launch[0], agent.acp.unwrap()),
                false,
            )),
            CatalogEntry::Custom(CustomAgent::Acp(agent)) => Ok((agent.launch_config(), true)),
            _ => Err(CoreError::invalid_argument(
                "Agent has no ACP launch configuration",
            )),
        }
    }
}

pub(crate) fn apply_custom_environment(command: &mut Command, env_keys: &[String]) {
    let platform = [
        "PATH",
        "HOME",
        "USERPROFILE",
        "SystemRoot",
        "WINDIR",
        "PATHEXT",
        "APPDATA",
        "LOCALAPPDATA",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
    ];
    command.env_clear();
    for key in platform
        .into_iter()
        .chain(env_keys.iter().map(String::as_str))
    {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
}

use std::collections::BTreeMap;

use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EnvironmentProvider {
    Docker,
    Devcontainer,
    Modal,
    Fly,
    Ssh,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EnvironmentConnection {
    Ssh,
    EloServe,
    DockerExec,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentRecipe {
    pub id: String,
    pub label: String,
    pub provider: EnvironmentProvider,
    pub connection: EnvironmentConnection,
    pub lifecycle: EnvironmentLifecycle,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_suspend_idle_minutes: Option<u32>,
    #[serde(default)]
    pub default: bool,
}

impl EnvironmentRecipe {
    pub fn validate(&self) -> CoreResult<()> {
        if self.id.is_empty()
            || self.id.len() > 48
            || !self
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        {
            return Err(CoreError::invalid_argument("Invalid environment recipe ID"));
        }
        if self.label.trim().is_empty() || self.label.contains(['\0', '\r', '\n']) {
            return Err(CoreError::invalid_argument(
                "Invalid environment recipe label",
            ));
        }
        if self
            .auto_suspend_idle_minutes
            .is_some_and(|minutes| !(1..=1440).contains(&minutes))
        {
            return Err(CoreError::invalid_argument(
                "Environment idle suspend threshold must be between 1 and 1440 minutes",
            ));
        }
        for command in [
            Some(&self.lifecycle.create),
            self.lifecycle.suspend.as_ref(),
            self.lifecycle.resume.as_ref(),
            Some(&self.lifecycle.destroy),
            self.lifecycle.doctor.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            command.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnvironmentLifecycle {
    pub create: LifecycleCommand,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suspend: Option<LifecycleCommand>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume: Option<LifecycleCommand>,
    pub destroy: LifecycleCommand,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doctor: Option<LifecycleCommand>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LifecycleCommand {
    Shell(String),
    Config(LifecycleCommandConfig),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LifecycleCommandConfig {
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_allowlist: Vec<String>,
}

impl LifecycleCommand {
    pub fn script(&self) -> &str {
        match self {
            Self::Shell(script) => script,
            Self::Config(config) => &config.command,
        }
    }

    pub fn timeout_seconds(&self) -> u64 {
        match self {
            Self::Shell(_) => 600,
            Self::Config(config) => config.timeout_seconds.unwrap_or(600),
        }
    }

    pub fn env_allowlist(&self) -> &[String] {
        match self {
            Self::Shell(_) => &[],
            Self::Config(config) => &config.env_allowlist,
        }
    }

    pub(super) fn validate(&self) -> CoreResult<()> {
        if self.script().trim().is_empty() || self.script().chars().any(char::is_control) {
            return Err(CoreError::invalid_argument(
                "Lifecycle command must be nonempty and free of control characters",
            ));
        }
        if !(1..=86_400).contains(&self.timeout_seconds()) {
            return Err(CoreError::invalid_argument("Invalid lifecycle timeout"));
        }
        for name in self.env_allowlist() {
            let mut bytes = name.bytes();
            if !bytes
                .next()
                .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
                || !bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                return Err(CoreError::invalid_argument(
                    "Invalid lifecycle environment variable name",
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectHibernationSettings {
    pub enabled: bool,
    pub idle_minutes: u32,
}

impl Default for ProjectHibernationSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            idle_minutes: 30,
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ProjectEnvironmentSettings {
    pub environments: BTreeMap<String, EnvironmentRecipe>,
    pub hibernation: ProjectHibernationSettings,
}

/// Read the environments and hibernation sections of a version-1 elo.yaml.
pub fn parse_project_environment_settings(source: &str) -> CoreResult<ProjectEnvironmentSettings> {
    let parsed = super::yaml::environment_fields(source)?;
    let invalid =
        || CoreError::invalid_argument("Invalid elo.yaml environment or hibernation settings");
    let mut settings = ProjectEnvironmentSettings::default();
    if let Some(environments) = parsed.environments {
        let recipes = environments.as_object().ok_or_else(invalid)?;
        let mut has_default = false;
        for (id, recipe) in recipes {
            let mut recipe = recipe.as_object().ok_or_else(invalid)?.clone();
            if let Some(declared) = recipe.insert("id".into(), id.clone().into())
                && declared.as_str() != Some(id)
            {
                return Err(CoreError::invalid_argument(
                    "Environment recipe ID must match its mapping key",
                ));
            }
            let recipe: EnvironmentRecipe =
                serde_json::from_value(recipe.into()).map_err(|_| {
                    CoreError::invalid_argument(format!("Invalid environment recipe {id:?}"))
                })?;
            recipe.validate()?;
            if recipe.default && std::mem::replace(&mut has_default, true) {
                return Err(CoreError::invalid_argument(
                    "Only one environment recipe can be default",
                ));
            }
            settings.environments.insert(id.clone(), recipe);
        }
    }
    if let Some(hibernation) = parsed.hibernation {
        settings.hibernation = serde_json::from_value(hibernation).map_err(|_| invalid())?;
        settings.hibernation.idle_minutes = settings.hibernation.idle_minutes.clamp(1, 1440);
    }
    Ok(settings)
}

//! Local and SSH MCP target discovery and installation.

use std::{
    env,
    path::{Path, PathBuf},
};

use elo_protocol::{
    error::{CoreError, CoreResult},
    traits::RemoteCommandRunnerApi,
};
use serde::Serialize;

use crate::{
    config_editor::{
        self, AgentClient, ManagedMcpEntry, McpConfigInspection, McpConfigState, McpEdit,
    },
    files,
    remote::{self, FileKind},
    shim::{self, SHIM_RELATIVE_PATH, ShimOptions},
};

#[derive(Debug, Clone)]
pub struct ManagedAccount {
    pub id: String,
    pub client: AgentClient,
    pub label: String,
    pub config_directory: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTarget {
    pub target_id: String,
    pub client: AgentClient,
    pub is_default_account: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub account_label: String,
    pub config_path: PathBuf,
    pub cli_installed: bool,
    #[serde(flatten)]
    pub inspection: McpConfigInspection,
}

fn executable(path: &Path) -> bool {
    let Ok(entry) = std::fs::metadata(path) else {
        return false;
    };
    if !entry.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        entry.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    true
}

fn account_detected(client: AgentClient, directory: &Path, name: &std::ffi::OsStr) -> bool {
    if client == AgentClient::Agy {
        directory.join(name).is_file()
    } else {
        directory.is_dir()
    }
}

#[test]
fn agy_account_needs_an_actual_config() {
    let home = tempfile::tempdir().unwrap();
    let name = std::ffi::OsStr::new("mcp_config.json");
    assert!(!account_detected(AgentClient::Agy, home.path(), name));
    std::fs::write(home.path().join(name), "{}").unwrap();
    assert!(account_detected(AgentClient::Agy, home.path(), name));
}

fn cli_detected(home: &Path, client: AgentClient, config: &Path) -> bool {
    let command = client.id();
    let directory = if client == AgentClient::Agy {
        "gemini/antigravity-cli"
    } else {
        command
    };
    if home.join(format!(".{directory}")).is_dir()
        || config.is_file()
        || (client == AgentClient::OpenCode && config.parent().is_some_and(Path::is_dir))
    {
        return true;
    }
    let mut paths: Vec<_> = env::var_os("PATH")
        .map(|path| env::split_paths(&path).collect())
        .unwrap_or_default();
    if client != AgentClient::Agy {
        paths.extend(
            [
                ".local/bin",
                ".npm-global/bin",
                ".volta/bin",
                ".asdf/shims",
                ".bun/bin",
            ]
            .map(|dir| home.join(dir)),
        );
        #[cfg(unix)]
        paths.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    }
    paths.iter().any(|dir| {
        #[cfg(windows)]
        {
            ["exe", "cmd", "bat"]
                .into_iter()
                .any(|ext| executable(&dir.join(format!("{command}.{ext}"))))
        }
        #[cfg(not(windows))]
        {
            executable(&dir.join(command))
        }
    })
}

pub struct LocalMcpInstaller<'a> {
    pub home: &'a Path,
    pub accounts: &'a [ManagedAccount],
    pub profile: &'a str,
    pub hosted_url: Option<&'a str>,
}

impl LocalMcpInstaller<'_> {
    fn expected(&self) -> CoreResult<ManagedMcpEntry> {
        let path = self.home.join(SHIM_RELATIVE_PATH);
        ManagedMcpEntry::new(
            path.to_str()
                .ok_or_else(|| files::malformed("MCP shim path encoding"))?,
            self.profile,
        )
    }

    pub fn inspect(&self) -> CoreResult<Vec<McpTarget>> {
        let expected = self.expected()?;
        let mut targets = Vec::new();
        for client in AgentClient::ALL {
            let config_path = client.local_config(self.home);
            let cli_installed = cli_detected(self.home, client, &config_path);
            targets.push(self.target(client, config_path, cli_installed, None, &expected));
            for account in self
                .accounts
                .iter()
                .filter(|account| account.client == client)
            {
                if !account.config_directory.is_absolute() {
                    return Err(files::malformed("managed account config directory"));
                }
                let name = Path::new(client.relative_config())
                    .file_name()
                    .ok_or_else(|| files::malformed("MCP config path"))?;
                targets.push(self.target(
                    client,
                    account.config_directory.join(name),
                    cli_installed || account_detected(client, &account.config_directory, name),
                    Some(account),
                    &expected,
                ));
            }
        }
        Ok(targets)
    }

    fn target(
        &self,
        client: AgentClient,
        config_path: PathBuf,
        cli_installed: bool,
        account: Option<&ManagedAccount>,
        expected: &ManagedMcpEntry,
    ) -> McpTarget {
        let inspection =
            config_editor::inspect_file(client, &config_path, expected, self.hosted_url);
        let inspection = if !cli_installed && inspection.state == McpConfigState::NotInstalled {
            McpConfigInspection::new(McpConfigState::CliMissing)
        } else {
            inspection
        };
        McpTarget {
            target_id: format!("{}:{}", client.id(), account.map_or("default", |a| &a.id)),
            client,
            is_default_account: account.is_none(),
            account_id: account.map(|a| a.id.clone()),
            account_label: account
                .map_or_else(|| "Default account".to_owned(), |a| a.label.clone()),
            config_path,
            cli_installed,
            inspection,
        }
    }

    pub fn edit(
        &self,
        id: &str,
        edit: McpEdit,
        shim_options: Option<&ShimOptions>,
    ) -> CoreResult<bool> {
        let target = self
            .inspect()?
            .into_iter()
            .find(|target| target.target_id == id)
            .ok_or_else(|| CoreError::not_found("MCP target not found"))?;
        if matches!(edit, McpEdit::Upsert { .. }) {
            if !target.cli_installed {
                return Err(CoreError::not_found("CLI environment is missing"));
            }
            let options = shim_options.ok_or_else(super::module::local_shim_unavailable)?;
            if options.profile != self.profile {
                return Err(files::malformed("MCP shim profile"));
            }
            shim::install_local_shim(self.home, options)?;
        }
        config_editor::edit_file(
            target.client,
            &target.config_path,
            &self.expected()?,
            self.hosted_url,
            edit,
        )
    }
}

pub async fn inspect_remote_mcp(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    name: &str,
    profile: &str,
    clients: &[AgentClient],
    hosted_url: Option<&str>,
) -> CoreResult<(String, Vec<McpTarget>)> {
    let selection: Vec<_> = clients
        .iter()
        .map(|client| (client.relative_config(), client.id()))
        .collect();
    let (home, statuses) = remote::probe_files(runner, host, FileKind::Config, &selection).await?;
    let expected = ManagedMcpEntry::new(remote::join(&home, SHIM_RELATIVE_PATH), profile)?;
    let targets = clients
        .iter()
        .zip(statuses)
        .map(|(&client, status)| {
            let inspection = if let Some(error) = status.detail {
                McpConfigInspection::error(error)
            } else if !status.detected && !status.exists {
                McpConfigInspection::new(McpConfigState::CliMissing)
            } else {
                config_editor::inspect_config(
                    client,
                    status.file.as_ref().and_then(|file| file.text.as_deref()),
                    &expected,
                    hosted_url,
                )
            };
            McpTarget {
                target_id: format!("remote:{host}:{}", client.id()),
                client,
                is_default_account: true,
                account_id: None,
                account_label: name.into(),
                config_path: remote::join(&home, &status.relative).into(),
                cli_installed: status.detected || status.exists,
                inspection,
            }
        })
        .collect();
    Ok((home, targets))
}

pub async fn edit_remote_mcp(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    client: AgentClient,
    profile: &str,
    edit: McpEdit,
    hosted_url: Option<&str>,
) -> CoreResult<bool> {
    shim::validate_profile(profile)?;
    for _ in 0..4 {
        let (home, mut statuses) = remote::probe_files(
            runner,
            host,
            FileKind::Config,
            &[(client.relative_config(), client.id())],
        )
        .await?;
        let status = statuses
            .pop()
            .ok_or_else(|| files::malformed("remote MCP config status"))?;
        if let Some(error) = status.detail {
            if error.retryable {
                continue;
            }
            return Err(error);
        }
        let file = status
            .file
            .ok_or_else(|| files::malformed("remote MCP config"))?;
        let expected = ManagedMcpEntry::new(remote::join(&home, SHIM_RELATIVE_PATH), profile)?;
        let Some(next) =
            config_editor::edit_config(client, file.text.as_deref(), &expected, hosted_url, edit)?
        else {
            return Ok(false);
        };
        match remote::commit_file(
            runner,
            host,
            FileKind::Config,
            &home,
            &status.relative,
            &file,
            &next,
        )
        .await
        {
            Err(error) if error.retryable => continue,
            result => return result.map(|()| true),
        }
    }
    Err(files::changed("Remote MCP config"))
}

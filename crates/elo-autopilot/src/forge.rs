use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::browser::validate_url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ForgeKind {
    Github,
    Gitlab,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ForgeAuth {
    Cli,
    Token,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeInstance {
    pub id: String,
    pub kind: ForgeKind,
    pub name: String,
    pub base_url: String,
    pub auth_mode: ForgeAuth,
    #[serde(default)]
    pub has_token: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeBinding {
    pub forge_id: String,
    pub kind: ForgeKind,
    pub repo_path: String,
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author: String,
    pub source_branch: String,
    pub target_branch: String,
    pub head_sha: String,
    pub state: String,
    pub draft: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedCheck {
    pub id: String,
    pub name: String,
    pub url: Option<String>,
    pub branch: Option<String>,
    pub commit_sha: Option<String>,
    pub status: String,
    pub log_excerpt: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub body: String,
    pub url: String,
    pub labels: Vec<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePullRequest {
    pub source_branch: String,
    pub target_branch: String,
    pub title: String,
    pub body: String,
    pub draft: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedPullRequest {
    pub number: u64,
    pub url: String,
}

/// The host implementation owns CLI/API authentication and credential lookup.
/// Persisted forge records only contain a credential reference, never a token.
#[async_trait]
pub trait ForgeProvider: Send + Sync {
    async fn test_connection(&self, forge: &ForgeInstance) -> CoreResult<Value>;
    async fn list_pull_requests(
        &self,
        forge: &ForgeInstance,
        repo: &str,
        limit: usize,
    ) -> CoreResult<Vec<PullRequest>>;
    async fn list_failed_checks(
        &self,
        forge: &ForgeInstance,
        repo: &str,
        branch: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<FailedCheck>>;
    async fn list_issues(
        &self,
        forge: &ForgeInstance,
        repo: &str,
        labels: &[String],
        limit: usize,
    ) -> CoreResult<Vec<Issue>>;
    async fn create_pull_request(
        &self,
        forge: &ForgeInstance,
        repo: &str,
        input: CreatePullRequest,
    ) -> CoreResult<CreatedPullRequest>;
}

pub fn credential_reference(forge_id: &str) -> String {
    format!("keychain://forge/{forge_id}/token")
}

pub fn normalize_base_url(url: &str) -> CoreResult<String> {
    let url = url.trim().trim_end_matches('/');
    let url = if url.contains("://") {
        url.to_owned()
    } else {
        format!("https://{url}")
    };
    validate_url(&url)?;
    Ok(url
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches('/')
        .into())
}

pub fn validate_repo_path(repo: &str) -> CoreResult<&str> {
    let repo = repo.trim();
    if !repo.contains('/')
        || repo.split('/').any(|part| {
            part.is_empty()
                || part.starts_with(['.', '-'])
                || !part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        })
    {
        return Err(CoreError::invalid_argument("Invalid forge repository path"));
    }
    Ok(repo)
}

#[derive(Debug, PartialEq, Eq)]
pub struct ForgeResource {
    pub kind: ForgeKind,
    pub base_url: String,
    pub repo_path: String,
    pub resource_kind: &'static str,
    pub number: u64,
}

pub fn parse_forge_url(url: &str) -> Option<ForgeResource> {
    let url = url.trim();
    validate_url(url).ok()?;
    let (scheme, rest) = url.split_once("://")?;
    let rest = rest.split(['?', '#']).next()?;
    let (host, path) = rest.split_once('/')?;
    let segments: Vec<_> = path.trim_end_matches('/').split('/').collect();
    for (index, segment) in segments.iter().enumerate().skip(2) {
        let gitlab_path = index > 2 && segments[index - 1] == "-";
        let (kind, resource_kind, number_index) = match *segment {
            "pull" if index == 2 => (ForgeKind::Github, "pr", index + 1),
            "actions" if index == 2 && segments.get(index + 1) == Some(&"runs") => {
                (ForgeKind::Github, "pipeline", index + 2)
            }
            "merge_requests" => (ForgeKind::Gitlab, "mr", index + 1),
            "pipelines" => (ForgeKind::Gitlab, "pipeline", index + 1),
            "issues"
                if !gitlab_path && index == 2 && host.to_ascii_lowercase().contains("github") =>
            {
                (ForgeKind::Github, "issue", index + 1)
            }
            "issues" => (ForgeKind::Gitlab, "issue", index + 1),
            _ => continue,
        };
        let Some(number) = segments
            .get(number_index)
            .and_then(|n| n.parse::<u64>().ok())
            .filter(|n| *n > 0)
        else {
            continue;
        };
        let end = if gitlab_path { index - 1 } else { index };
        let repo_path = segments[..end].join("/");
        validate_repo_path(&repo_path).ok()?;
        return Some(ForgeResource {
            kind,
            base_url: format!("{scheme}://{host}"),
            repo_path,
            resource_kind,
            number,
        });
    }
    None
}

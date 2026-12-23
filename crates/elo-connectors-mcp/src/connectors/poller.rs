use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    traits::CredentialStoreApi,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{Mutex, watch};

use super::{
    Provider,
    github::GithubClient,
    gitlab::GitlabClient,
    http::{account_id, field},
    store::{Connector, ConnectorConfig, ConnectorStorage, RepoRule},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PollMode {
    ForgeEvents,
    RepoRules,
}

impl PollMode {
    fn name(self) -> &'static str {
        match self {
            Self::ForgeEvents => "forge",
            Self::RepoRules => "rule",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeEvent {
    pub id: String,
    pub provider: Provider,
    pub repository: String,
    pub kind: String,
    pub actor: Option<String>,
    pub actor_id: Option<String>,
    pub payload: Value,
}

#[derive(Clone, Default)]
pub struct PollPage {
    pub events: Vec<ForgeEvent>,
    pub next_cursor: Option<String>,
    pub own_accounts: Vec<String>,
}

#[async_trait]
pub trait ForgeReader: Send + Sync {
    async fn read(
        &self,
        connector: &Connector,
        rule: &RepoRule,
        mode: PollMode,
        cursor: Option<&str>,
    ) -> CoreResult<PollPage>;
}

#[async_trait]
pub trait ForgeSink: Send + Sync {
    /// Implementations should treat (rule.id, event.id) as an idempotency key.
    async fn dispatch(&self, rule: &RepoRule, event: ForgeEvent) -> CoreResult<()>;
}

pub struct ApiForgeReader {
    credentials: Arc<dyn CredentialStoreApi>,
}

impl ApiForgeReader {
    pub fn new(credentials: Arc<dyn CredentialStoreApi>) -> Self {
        Self { credentials }
    }
}

enum Api {
    Github(GithubClient),
    Gitlab(GitlabClient),
}

impl Api {
    async fn identity(&self, token: &str) -> CoreResult<(&'static str, Value)> {
        match self {
            Self::Github(api) => Ok(("login", api.identity(token).await?)),
            Self::Gitlab(api) => Ok(("username", api.identity(token).await?)),
        }
    }

    async fn page(&self, mode: PollMode, token: &str, repo: &str, page: u32) -> CoreResult<Value> {
        match (self, mode) {
            (Self::Github(api), PollMode::ForgeEvents) => api.events(token, repo, page).await,
            (Self::Github(api), PollMode::RepoRules) => api.pull_requests(token, repo, page).await,
            (Self::Gitlab(api), PollMode::ForgeEvents) => api.events(token, repo, page).await,
            (Self::Gitlab(api), PollMode::RepoRules) => api.merge_requests(token, repo, page).await,
        }
    }
}

#[async_trait]
impl ForgeReader for ApiForgeReader {
    async fn read(
        &self,
        connector: &Connector,
        rule: &RepoRule,
        mode: PollMode,
        cursor: Option<&str>,
    ) -> CoreResult<PollPage> {
        let (api, reference) = match &connector.config {
            ConnectorConfig::Github {
                api_base,
                token_ref,
            } => (Api::Github(GithubClient::new(api_base.clone())?), token_ref),
            ConnectorConfig::Gitlab {
                api_base,
                token_ref,
            } => (Api::Gitlab(GitlabClient::new(api_base.clone())?), token_ref),
            _ => return Err(CoreError::invalid_argument("Expected a forge connector")),
        };
        let token = self
            .credentials
            .get_secret(reference)
            .await?
            .filter(|token| !token.is_empty())
            .ok_or_else(|| CoreError::new(ErrorCode::Unauthorized, "Missing forge credential"))?;
        let (login, identity) = api.identity(&token).await?;
        let mut result = PollPage {
            next_cursor: cursor.map(str::to_owned),
            own_accounts: vec![field(&identity, login)?.to_owned()],
            ..PollPage::default()
        };
        if let Some(id) = account_id(&identity["id"]) {
            result.own_accounts.push(id);
        }

        for number in 1..=10 {
            let raws = api.page(mode, &token, &rule.repository, number).await?;
            let raws = raws.as_array().ok_or_else(|| {
                CoreError::new(ErrorCode::ProtocolError, "Expected a forge result list")
            })?;
            for (i, raw) in raws.iter().enumerate() {
                let id = account_id(&raw["id"]).ok_or_else(|| {
                    CoreError::new(ErrorCode::ProtocolError, "Forge event has no stable ID")
                })?;
                if mode == PollMode::ForgeEvents {
                    if number == 1 && i == 0 {
                        result.next_cursor = Some(id.clone());
                    }
                    // The first tick establishes the baseline for the event stream.
                    if cursor.is_none_or(|cursor| cursor == id) {
                        result.events.reverse();
                        return Ok(result);
                    }
                }
                if let Some(event) =
                    normalize(connector.config.provider(), &rule.repository, mode, id, raw)
                {
                    result.events.push(event);
                }
            }
            if raws.len() < 100 {
                result.events.reverse();
                return Ok(result);
            }
        }
        Err(CoreError::retryable(
            ErrorCode::Unavailable,
            "Forge polling window exceeds the page budget",
        ))
    }
}

fn normalize(
    provider: Provider,
    repository: &str,
    mode: PollMode,
    id: String,
    raw: &Value,
) -> Option<ForgeEvent> {
    let (id, kind, actor, login) = match (provider, mode) {
        (Provider::Github, PollMode::ForgeEvents) => {
            let kind = raw["type"].as_str()?;
            if !matches!(
                kind,
                "PullRequestEvent" | "PullRequestReviewEvent" | "PullRequestReviewCommentEvent"
            ) && !(kind == "IssueCommentEvent"
                && raw["payload"]["issue"]["pull_request"].is_object())
            {
                return None;
            }
            (id, kind, &raw["actor"], "login")
        }
        (Provider::Gitlab, PollMode::ForgeEvents) => {
            let target = raw["target_type"].as_str().unwrap_or_default();
            let note = raw["note"]["noteable_type"].as_str().unwrap_or_default();
            if target != "MergeRequest" && note != "MergeRequest" {
                return None;
            }
            (id, raw["action_name"].as_str()?, &raw["author"], "username")
        }
        (Provider::Github, PollMode::RepoRules) => (
            format!("{id}:{}", raw["head"]["sha"].as_str()?),
            "pull_request_head",
            &raw["user"],
            "login",
        ),
        (Provider::Gitlab, PollMode::RepoRules) => (
            format!("{id}:{}", raw["sha"].as_str()?),
            "merge_request_head",
            &raw["author"],
            "username",
        ),
        _ => return None,
    };
    Some(ForgeEvent {
        id,
        provider,
        repository: repository.to_owned(),
        kind: kind.to_owned(),
        actor: actor[login].as_str().map(str::to_owned),
        actor_id: account_id(&actor["id"]),
        payload: raw.clone(),
    })
}

pub fn is_own_event(event: &ForgeEvent, accounts: &[String]) -> bool {
    accounts.iter().any(|account| {
        let account = account.trim();
        !account.is_empty()
            && (event
                .actor
                .as_deref()
                .is_some_and(|actor| actor.eq_ignore_ascii_case(account))
                || event.actor_id.as_deref() == Some(account))
    })
}

/// Poll one stored routing rule in either repository-head or forge-event mode.
pub struct ForgePoller {
    store: Arc<dyn ConnectorStorage>,
    reader: Arc<dyn ForgeReader>,
    sink: Arc<dyn ForgeSink>,
    rule_id: String,
    mode: PollMode,
    tick_lock: Mutex<()>,
}

impl ForgePoller {
    pub fn new(
        store: Arc<dyn ConnectorStorage>,
        reader: Arc<dyn ForgeReader>,
        sink: Arc<dyn ForgeSink>,
        rule_id: impl Into<String>,
        mode: PollMode,
    ) -> Self {
        Self {
            store,
            reader,
            sink,
            rule_id: rule_id.into(),
            mode,
            tick_lock: Mutex::new(()),
        }
    }

    pub async fn tick(&self) -> CoreResult<usize> {
        let _lock = self.tick_lock.lock().await;
        let rule = self
            .store
            .repo_rule(&self.rule_id)
            .await?
            .ok_or_else(|| CoreError::not_found("Repo rule not found"))?;
        let connector = self
            .store
            .connector(&rule.connector_id)
            .await?
            .ok_or_else(|| CoreError::not_found("Connector not found"))?;
        if !rule.enabled || !connector.enabled {
            return Ok(0);
        }
        let stream = format!(
            "{}:{}:{}:{}",
            self.mode.name(),
            rule.id,
            rule.connector_id,
            rule.repository
        );
        let cursor = self.store.cursor(&stream).await?;
        let page = self
            .reader
            .read(&connector, &rule, self.mode, cursor.as_deref())
            .await?;
        let mut accounts = rule.own_accounts.clone();
        accounts.extend(page.own_accounts);
        let mut dispatched = 0;
        for event in page.events {
            if event.provider != connector.config.provider() || event.repository != rule.repository
            {
                return Err(CoreError::new(
                    ErrorCode::ProtocolError,
                    "Forge read crossed a repository boundary",
                ));
            }
            if is_own_event(&event, &accounts) {
                continue;
            }
            if self.store.seen(&stream, &event.id).await? {
                if self.mode == PollMode::RepoRules {
                    // An open PR can retain the same head longer than the seen TTL.
                    self.store.mark_seen(&stream, &event.id).await?;
                }
                continue;
            }
            // A slow poll must not wake a bot after its route has been revoked or changed.
            if self.store.repo_rule(&rule.id).await?.as_ref() != Some(&rule)
                || self.store.connector(&connector.id).await?.as_ref() != Some(&connector)
            {
                return Ok(dispatched);
            }
            let key = event.id.clone();
            self.sink.dispatch(&rule, event).await?;
            self.store.mark_seen(&stream, &key).await?;
            dispatched += 1;
        }
        if cursor != page.next_cursor {
            self.store
                .set_cursor(&stream, page.next_cursor.as_deref())
                .await?;
        }
        Ok(dispatched)
    }

    pub async fn run(&self, interval: Duration, mut stop: watch::Receiver<bool>) {
        let interval = interval.clamp(Duration::from_secs(1), Duration::from_secs(3600));
        let mut delay = interval;
        while !*stop.borrow() {
            let result = tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                result = self.tick() => result,
            };
            if result.is_ok() {
                delay = interval;
            } else {
                tracing::warn!("Forge poll failed");
                delay = (delay * 2).min(Duration::from_secs(3600));
            }
            tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                _ = tokio::time::sleep(delay) => {}
            }
        }
    }
}

use std::path::Path;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use uuid::Uuid;

use super::{Provider, jira, lark::LarkDomain, telegram::TelegramMode};
use crate::{
    database::{Database, db_error, transaction},
    webhooks::{WebhookEvent, WebhookRegistration, WebhookSink, WebhookSource},
};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS connector_mcp_connections (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_mcp_hooks (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_mcp_legacy_hooks (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS connector_mcp_threads (
    id TEXT PRIMARY KEY,
    connector_id TEXT NOT NULL REFERENCES connector_mcp_connections(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL, external_id TEXT NOT NULL, data TEXT NOT NULL,
    UNIQUE(connector_id, external_id)
);
CREATE TABLE IF NOT EXISTS connector_mcp_rules (
    id TEXT PRIMARY KEY,
    connector_id TEXT NOT NULL REFERENCES connector_mcp_connections(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_mcp_poll_cursors (
    stream TEXT PRIMARY KEY, cursor TEXT
);
CREATE TABLE IF NOT EXISTS connector_mcp_poll_seen (
    stream TEXT NOT NULL, event_key TEXT NOT NULL, seen_at INTEGER NOT NULL,
    PRIMARY KEY(stream, event_key)
);
CREATE INDEX IF NOT EXISTS connector_mcp_poll_seen_at ON connector_mcp_poll_seen(seen_at);
CREATE TABLE IF NOT EXISTS connector_mcp_inbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL, delivery_id TEXT NOT NULL, data TEXT NOT NULL,
    UNIQUE(source_id, delivery_id)
);
";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "provider",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum ConnectorConfig {
    Slack {
        team_id: String,
        app_id: String,
        bot_token_ref: String,
        app_token_ref: Option<String>,
    },
    Discord {
        application_id: String,
        bot_token_ref: String,
        #[serde(default)]
        intents: u64,
    },
    Linear {
        organization_id: String,
        api_key_ref: String,
    },
    Github {
        #[serde(with = "url_serde")]
        api_base: url::Url,
        token_ref: String,
    },
    Gitlab {
        #[serde(with = "url_serde")]
        api_base: url::Url,
        token_ref: String,
    },
    Lark {
        app_id: String,
        app_secret_ref: String,
        encrypt_key_ref: Option<String>,
        verification_token_ref: Option<String>,
        domain: LarkDomain,
        #[serde(default)]
        allowed_open_ids: Vec<String>,
    },
    Telegram {
        bot_token_ref: String,
        webhook_secret_ref: Option<String>,
        #[serde(default)]
        allowed_chat_ids: Vec<i64>,
        #[serde(default)]
        allowed_user_ids: Vec<i64>,
        mode: TelegramMode,
    },
    Jira {
        #[serde(with = "url_serde")]
        site_url: url::Url,
        email: String,
        api_token_ref: String,
        #[serde(default)]
        project_keys: Vec<String>,
    },
}

mod url_serde {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};
    use url::Url;

    pub fn serialize<S: Serializer>(url: &Url, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(url.as_str())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Url, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(D::Error::custom)
    }
}

impl ConnectorConfig {
    pub fn provider(&self) -> Provider {
        match self {
            Self::Slack { .. } => Provider::Slack,
            Self::Discord { .. } => Provider::Discord,
            Self::Linear { .. } => Provider::Linear,
            Self::Github { .. } => Provider::Github,
            Self::Gitlab { .. } => Provider::Gitlab,
            Self::Lark { .. } => Provider::Lark,
            Self::Telegram { .. } => Provider::Telegram,
            Self::Jira { .. } => Provider::Jira,
        }
    }

    fn validate(&self) -> CoreResult<()> {
        match self {
            Self::Slack {
                team_id,
                app_id,
                bot_token_ref,
                app_token_ref,
            } => {
                nonempty(team_id)?;
                nonempty(app_id)?;
                nonempty(bot_token_ref)?;
                if let Some(reference) = app_token_ref {
                    nonempty(reference)?;
                }
            }
            Self::Discord {
                application_id,
                bot_token_ref,
                ..
            } => {
                nonempty(application_id)?;
                nonempty(bot_token_ref)?;
            }
            Self::Linear {
                organization_id,
                api_key_ref,
            } => {
                nonempty(organization_id)?;
                nonempty(api_key_ref)?;
            }
            Self::Github {
                api_base,
                token_ref,
            }
            | Self::Gitlab {
                api_base,
                token_ref,
            } => {
                super::http::validate_base(api_base)?;
                nonempty(token_ref)?;
            }
            Self::Lark {
                app_id,
                app_secret_ref,
                encrypt_key_ref,
                verification_token_ref,
                allowed_open_ids,
                ..
            } => {
                for value in [
                    Some(app_id),
                    Some(app_secret_ref),
                    encrypt_key_ref.as_ref(),
                    verification_token_ref.as_ref(),
                ]
                .into_iter()
                .flatten()
                .chain(allowed_open_ids)
                {
                    nonempty(value)?;
                }
            }
            Self::Telegram {
                bot_token_ref,
                webhook_secret_ref,
                allowed_chat_ids,
                allowed_user_ids,
                ..
            } => {
                nonempty(bot_token_ref)?;
                if let Some(reference) = webhook_secret_ref {
                    nonempty(reference)?;
                }
                if allowed_chat_ids.contains(&0) || allowed_user_ids.iter().any(|id| *id <= 0) {
                    return Err(CoreError::invalid_argument("Invalid Telegram allowlist ID"));
                }
            }
            Self::Jira {
                site_url,
                email,
                api_token_ref,
                project_keys,
            } => {
                jira::validate_config(site_url, email, project_keys)?;
                nonempty(api_token_ref)?;
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connector {
    pub id: String,
    pub bot_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(flatten)]
    pub config: ConnectorConfig,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatThread {
    pub id: String,
    pub connector_id: String,
    pub external_id: String,
    pub bot_id: String,
    pub conversation_id: String,
    #[serde(default)]
    pub metadata: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRule {
    pub id: String,
    pub connector_id: String,
    pub bot_id: String,
    pub repository: String,
    #[serde(default)]
    pub own_accounts: Vec<String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

pub(crate) fn enabled() -> bool {
    true
}

pub(crate) fn nonempty(text: &str) -> CoreResult<()> {
    if text.trim().is_empty() || text.len() > 512 || text.chars().any(char::is_control) {
        return Err(CoreError::invalid_argument("Invalid identifier or name"));
    }
    Ok(())
}

#[async_trait]
pub trait ConnectorStore: Send + Sync {
    async fn connector(&self, id: &str) -> CoreResult<Option<Connector>>;
    async fn connectors(&self, bot_id: Option<&str>) -> CoreResult<Vec<Connector>>;
    async fn save_connector(&self, connector: Connector) -> CoreResult<Connector>;
    async fn remove_connector(&self, id: &str) -> CoreResult<bool>;
    async fn webhook(&self, id: &str) -> CoreResult<Option<WebhookSource>>;
    async fn webhooks(&self, bot_id: Option<&str>) -> CoreResult<Vec<WebhookSource>>;
    async fn webhook_registration(&self, id: &str) -> CoreResult<Option<WebhookRegistration>> {
        Ok(self.webhook(id).await?.map(Into::into))
    }
    async fn webhook_registrations(
        &self,
        bot_id: Option<&str>,
    ) -> CoreResult<Vec<WebhookRegistration>> {
        Ok(self
            .webhooks(bot_id)
            .await?
            .into_iter()
            .map(Into::into)
            .collect())
    }
    async fn save_webhook(&self, source: WebhookSource) -> CoreResult<WebhookSource>;
    async fn remove_webhook(&self, id: &str) -> CoreResult<bool>;
}

#[async_trait]
pub trait ChatConnectorStore: Send + Sync {
    async fn thread(&self, connector_id: &str, external_id: &str)
    -> CoreResult<Option<ChatThread>>;
    async fn threads(&self, bot_id: Option<&str>) -> CoreResult<Vec<ChatThread>>;
    async fn save_thread(&self, thread: ChatThread) -> CoreResult<ChatThread>;
    async fn remove_thread(&self, id: &str) -> CoreResult<bool>;
}

#[async_trait]
pub trait RepoRuleStore: Send + Sync {
    async fn repo_rule(&self, id: &str) -> CoreResult<Option<RepoRule>>;
    async fn repo_rules(&self, bot_id: Option<&str>) -> CoreResult<Vec<RepoRule>>;
    async fn save_repo_rule(&self, rule: RepoRule) -> CoreResult<RepoRule>;
    async fn remove_repo_rule(&self, id: &str) -> CoreResult<bool>;
}

#[async_trait]
pub trait PollStore: Send + Sync {
    async fn cursor(&self, stream: &str) -> CoreResult<Option<String>>;
    async fn set_cursor(&self, stream: &str, cursor: Option<&str>) -> CoreResult<()>;
    async fn seen(&self, stream: &str, key: &str) -> CoreResult<bool>;
    async fn mark_seen(&self, stream: &str, key: &str) -> CoreResult<()>;
}

pub trait ConnectorStorage:
    ConnectorStore + ChatConnectorStore + RepoRuleStore + PollStore
{
}
impl<T: ConnectorStore + ChatConnectorStore + RepoRuleStore + PollStore> ConnectorStorage for T {}

#[derive(Clone)]
pub struct SqliteConnectorStore {
    db: Database,
}

impl SqliteConnectorStore {
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        Self::new(Database::open(path.as_ref())?)
    }

    pub fn in_memory() -> CoreResult<Self> {
        Self::new(Database::in_memory()?)
    }

    pub(crate) fn new(db: Database) -> CoreResult<Self> {
        db.initialize(SCHEMA, import_legacy_webhooks)?;
        Ok(Self { db })
    }

    async fn get<T: DeserializeOwned + Send + 'static>(
        &self,
        table: Table,
        id: &str,
    ) -> CoreResult<Option<T>> {
        let id = id.to_owned();
        self.db.run(move |conn| get(conn, table, &id)).await
    }

    async fn list<T: DeserializeOwned + Send + 'static>(
        &self,
        table: Table,
        bot_id: Option<&str>,
    ) -> CoreResult<Vec<T>> {
        let bot_id = bot_id.map(str::to_owned);
        self.db
            .run(move |conn| {
                let mut stmt = conn
                    .prepare(&format!(
                        "SELECT data FROM {} WHERE (?1 IS NULL OR bot_id = ?1) ORDER BY id",
                        table.name()
                    ))
                    .map_err(db_error)?;
                let rows = stmt
                    .query_map([bot_id], |row| row.get::<_, String>(0))
                    .map_err(db_error)?;
                rows.map(|row| deserialize(&row.map_err(db_error)?))
                    .collect()
            })
            .await
    }

    async fn remove(&self, table: Table, id: &str) -> CoreResult<bool> {
        let id = id.to_owned();
        self.db
            .run(move |conn| {
                conn.execute(&format!("DELETE FROM {} WHERE id = ?1", table.name()), [id])
                    .map(|count| count == 1)
                    .map_err(db_error)
            })
            .await
    }

    /// Read persisted ingress events in delivery order. A consumer acknowledges
    /// only after its downstream operation succeeds.
    pub async fn pending_webhooks(&self, limit: u32) -> CoreResult<Vec<(i64, WebhookEvent)>> {
        self.db
            .run(move |conn| {
                let mut stmt = conn
                    .prepare("SELECT seq, data FROM connector_mcp_inbox ORDER BY seq LIMIT ?1")
                    .map_err(db_error)?;
                let rows = stmt
                    .query_map([limit.clamp(1, 100)], |row| {
                        Ok((row.get(0)?, row.get::<_, String>(1)?))
                    })
                    .map_err(db_error)?;
                rows.map(|row| {
                    let (seq, data) = row.map_err(db_error)?;
                    Ok((seq, deserialize(&data)?))
                })
                .collect()
            })
            .await
    }

    pub async fn acknowledge_webhook(&self, seq: i64) -> CoreResult<bool> {
        self.db
            .run(move |conn| {
                conn.execute("DELETE FROM connector_mcp_inbox WHERE seq = ?1", [seq])
                    .map(|count| count == 1)
                    .map_err(db_error)
            })
            .await
    }
}

fn deserialize<T: DeserializeOwned>(data: &str) -> CoreResult<T> {
    serde_json::from_str(data).map_err(|_| CoreError::internal("Invalid stored connector record"))
}

fn encode(value: &impl Serialize) -> CoreResult<String> {
    serde_json::to_string(value).map_err(|_| CoreError::internal("Cannot store connector record"))
}

#[derive(Clone, Copy)]
enum Table {
    Connections,
    Hooks,
    Threads,
    Rules,
}

impl Table {
    fn name(self) -> &'static str {
        match self {
            Self::Connections => "connector_mcp_connections",
            Self::Hooks => "connector_mcp_hooks",
            Self::Threads => "connector_mcp_threads",
            Self::Rules => "connector_mcp_rules",
        }
    }
}

fn get<T: DeserializeOwned>(conn: &Connection, table: Table, id: &str) -> CoreResult<Option<T>> {
    conn.query_row(
        &format!("SELECT data FROM {} WHERE id = ?1", table.name()),
        [id],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(db_error)?
    .as_deref()
    .map(deserialize)
    .transpose()
}

fn import_legacy_webhooks(conn: &Connection) -> CoreResult<()> {
    let legacy_exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='bot_webhooks')",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if !legacy_exists {
        return Ok(());
    }
    let has_column = |name: &str| -> CoreResult<bool> {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bot_webhooks') WHERE name=?1)",
            [name],
            |row| row.get(0),
        )
        .map_err(db_error)
    };
    let kind = if has_column("kind")? {
        "kind"
    } else {
        "'generic'"
    };
    let reference = if has_column("secret_ref")? {
        "secret_ref"
    } else {
        "NULL"
    };
    // Record imported IDs so later legacy additions can be picked up without
    // resurrecting hooks already deleted in Rust.
    conn.execute_batch(&format!(
        "INSERT OR IGNORE INTO connector_mcp_hooks(id, bot_id, data)
         SELECT id, bot_id, json_object(
             'id', id, 'botId', bot_id, 'provider', {kind}, 'secretRef', coalesce({reference}, ''),
             'enabled', json(CASE enabled WHEN 1 THEN 'true' ELSE 'false' END),
             'legacySecretHash', secret_hash,
             'metadata', json_object('name', name,
                 'filters', json(CASE WHEN json_valid(filters_json) THEN filters_json ELSE '{{}}' END),
                 'secretSetAt', secret_set_at, 'createdAt', created_at, 'lastCallAt', last_call_at))
         FROM bot_webhooks AS legacy
         WHERE NOT EXISTS (SELECT 1 FROM connector_mcp_legacy_hooks WHERE id = legacy.id);
         INSERT OR IGNORE INTO connector_mcp_legacy_hooks(id) SELECT id FROM bot_webhooks;"
    )).map_err(db_error)
}

fn persist(
    conn: &Connection,
    table: Table,
    id: &str,
    bot_id: &str,
    data: &impl Serialize,
) -> CoreResult<()> {
    conn.execute(
        &format!(
            "INSERT INTO {}(id, bot_id, data) VALUES (?1,?2,?3)
         ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            table.name()
        ),
        params![id, bot_id, encode(data)?],
    )
    .map_err(db_error)?;
    Ok(())
}

#[async_trait]
impl ConnectorStore for SqliteConnectorStore {
    async fn connector(&self, id: &str) -> CoreResult<Option<Connector>> {
        self.get(Table::Connections, id).await
    }

    async fn connectors(&self, bot_id: Option<&str>) -> CoreResult<Vec<Connector>> {
        self.list(Table::Connections, bot_id).await
    }

    async fn save_connector(&self, mut value: Connector) -> CoreResult<Connector> {
        if value.id.is_empty() {
            value.id = Uuid::new_v4().to_string();
        }
        if value.name.is_empty() {
            value.name = match value.config.provider() {
                Provider::Lark => "Lark",
                Provider::Telegram => "Telegram",
                Provider::Jira => "Jira",
                _ => "",
            }
            .into();
        }
        nonempty(&value.id)?;
        nonempty(&value.bot_id)?;
        nonempty(&value.name)?;
        value.config.validate()?;
        self.db
            .run(move |conn| {
                transaction(conn, |conn| {
                    if let Some(old) = get::<Connector>(conn, Table::Connections, &value.id)?
                        && (old.bot_id != value.bot_id
                            || old.config.provider() != value.config.provider())
                    {
                        return Err(CoreError::forbidden(
                            "Cannot change connector ownership or provider",
                        ));
                    }
                    persist(conn, Table::Connections, &value.id, &value.bot_id, &value)?;
                    Ok(value)
                })
            })
            .await
    }

    async fn remove_connector(&self, id: &str) -> CoreResult<bool> {
        self.remove(Table::Connections, id).await
    }

    async fn webhook(&self, id: &str) -> CoreResult<Option<WebhookSource>> {
        self.get(Table::Hooks, id).await
    }

    async fn webhooks(&self, bot_id: Option<&str>) -> CoreResult<Vec<WebhookSource>> {
        self.list(Table::Hooks, bot_id).await
    }

    async fn webhook_registration(&self, id: &str) -> CoreResult<Option<WebhookRegistration>> {
        self.get(Table::Hooks, id).await
    }

    async fn webhook_registrations(
        &self,
        bot_id: Option<&str>,
    ) -> CoreResult<Vec<WebhookRegistration>> {
        self.list(Table::Hooks, bot_id).await
    }

    async fn save_webhook(&self, mut value: WebhookSource) -> CoreResult<WebhookSource> {
        if value.id.is_empty() {
            value.id = format!("wh_{}", Uuid::new_v4().simple());
        }
        value.validate()?;
        self.db
            .run(move |conn| {
                transaction(conn, |conn| {
                    let mut registration =
                        get::<WebhookRegistration>(conn, Table::Hooks, &value.id)?
                            .unwrap_or_else(|| value.clone().into());
                    if registration.source.bot_id != value.bot_id
                        || registration.source.provider != value.provider
                    {
                        return Err(CoreError::forbidden(
                            "Cannot change webhook ownership or provider",
                        ));
                    }
                    if !value.secret_ref.is_empty() {
                        nonempty(&value.secret_ref)?;
                        registration.legacy_secret_hash = None;
                    } else if value.provider != Provider::Generic
                        || registration.legacy_secret_hash.is_none()
                    {
                        nonempty(&value.secret_ref)?;
                    }
                    registration.source = value.clone();
                    persist(conn, Table::Hooks, &value.id, &value.bot_id, &registration)?;
                    Ok(value)
                })
            })
            .await
    }

    async fn remove_webhook(&self, id: &str) -> CoreResult<bool> {
        self.remove(Table::Hooks, id).await
    }
}

#[async_trait]
impl ChatConnectorStore for SqliteConnectorStore {
    async fn thread(
        &self,
        connector_id: &str,
        external_id: &str,
    ) -> CoreResult<Option<ChatThread>> {
        let key = (connector_id.to_owned(), external_id.to_owned());
        self.db.run(move |conn| {
            conn.query_row("SELECT data FROM connector_mcp_threads WHERE connector_id=?1 AND external_id=?2",
                params![key.0, key.1], |row| row.get::<_, String>(0))
                .optional().map_err(db_error)?.as_deref().map(deserialize).transpose()
        }).await
    }

    async fn threads(&self, bot_id: Option<&str>) -> CoreResult<Vec<ChatThread>> {
        self.list(Table::Threads, bot_id).await
    }

    async fn save_thread(&self, mut thread: ChatThread) -> CoreResult<ChatThread> {
        if thread.id.is_empty() {
            thread.id = Uuid::new_v4().to_string();
        }
        for id in [
            &thread.id,
            &thread.connector_id,
            &thread.external_id,
            &thread.bot_id,
            &thread.conversation_id,
        ] {
            nonempty(id)?;
        }
        self.db.run(move |conn| transaction(conn, |conn| {
            let parent: Connector = get(conn, Table::Connections, &thread.connector_id)?
                .ok_or_else(|| CoreError::not_found("Connector not found"))?;
            if parent.bot_id != thread.bot_id || !matches!(parent.config.provider(), Provider::Slack | Provider::Discord | Provider::Linear | Provider::Lark | Provider::Telegram) {
                return Err(CoreError::forbidden("Thread does not belong to a chat connector for this bot"));
            }
            if let Some(old) = get::<ChatThread>(conn, Table::Threads, &thread.id)?
                && (old.connector_id != thread.connector_id || old.external_id != thread.external_id
                    || old.conversation_id != thread.conversation_id)
            {
                return Err(CoreError::forbidden("Cannot change thread routing"));
            }
            conn.execute("INSERT INTO connector_mcp_threads(id, connector_id, bot_id, external_id, data)
                VALUES (?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                params![thread.id, thread.connector_id, thread.bot_id, thread.external_id, encode(&thread)?]).map_err(db_error)?;
            Ok(thread)
        })).await
    }

    async fn remove_thread(&self, id: &str) -> CoreResult<bool> {
        self.remove(Table::Threads, id).await
    }
}

#[async_trait]
impl RepoRuleStore for SqliteConnectorStore {
    async fn repo_rule(&self, id: &str) -> CoreResult<Option<RepoRule>> {
        self.get(Table::Rules, id).await
    }

    async fn repo_rules(&self, bot_id: Option<&str>) -> CoreResult<Vec<RepoRule>> {
        self.list(Table::Rules, bot_id).await
    }

    async fn save_repo_rule(&self, mut rule: RepoRule) -> CoreResult<RepoRule> {
        if rule.id.is_empty() {
            rule.id = Uuid::new_v4().to_string();
        }
        for id in [&rule.id, &rule.connector_id, &rule.bot_id, &rule.repository] {
            nonempty(id)?;
        }
        if rule.own_accounts.len() > 100
            || rule
                .own_accounts
                .iter()
                .any(|account| nonempty(account).is_err())
        {
            return Err(CoreError::invalid_argument(
                "Invalid repository rule accounts",
            ));
        }
        self.db
            .run(move |conn| {
                transaction(conn, |conn| {
                    let parent: Connector = get(conn, Table::Connections, &rule.connector_id)?
                        .ok_or_else(|| CoreError::not_found("Connector not found"))?;
                    if parent.bot_id != rule.bot_id
                        || !matches!(
                            parent.config.provider(),
                            Provider::Github | Provider::Gitlab
                        )
                    {
                        return Err(CoreError::forbidden(
                            "Rule does not belong to a forge connector for this bot",
                        ));
                    }
                    super::http::validate_repository(
                        &rule.repository,
                        parent.config.provider() == Provider::Github,
                    )?;
                    if let Some(old) = get::<RepoRule>(conn, Table::Rules, &rule.id)?
                        && (old.connector_id != rule.connector_id
                            || old.repository != rule.repository)
                    {
                        return Err(CoreError::forbidden(
                            "Cannot change repository rule routing",
                        ));
                    }
                    conn.execute(
                        "INSERT INTO connector_mcp_rules(id, connector_id, bot_id, data)
                VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                        params![rule.id, rule.connector_id, rule.bot_id, encode(&rule)?],
                    )
                    .map_err(db_error)?;
                    Ok(rule)
                })
            })
            .await
    }

    async fn remove_repo_rule(&self, id: &str) -> CoreResult<bool> {
        self.remove(Table::Rules, id).await
    }
}

const SEEN_TTL: u64 = 7 * 24 * 60 * 60;

#[async_trait]
impl PollStore for SqliteConnectorStore {
    async fn cursor(&self, stream: &str) -> CoreResult<Option<String>> {
        let stream = stream.to_owned();
        self.db
            .run(move |conn| {
                conn.query_row(
                    "SELECT cursor FROM connector_mcp_poll_cursors WHERE stream=?1",
                    [stream],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .map(Option::flatten)
                .map_err(db_error)
            })
            .await
    }

    async fn set_cursor(&self, stream: &str, cursor: Option<&str>) -> CoreResult<()> {
        let (stream, cursor) = (stream.to_owned(), cursor.map(str::to_owned));
        self.db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO connector_mcp_poll_cursors(stream, cursor) VALUES (?1,?2)
                ON CONFLICT(stream) DO UPDATE SET cursor=excluded.cursor",
                    params![stream, cursor],
                )
                .map_err(db_error)?;
                Ok(())
            })
            .await
    }

    async fn seen(&self, stream: &str, key: &str) -> CoreResult<bool> {
        let (stream, key) = (stream.to_owned(), key.to_owned());
        self.db
            .run(move |conn| {
                conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM connector_mcp_poll_seen WHERE stream=?1
                AND event_key=?2 AND seen_at > ?3)",
                    params![stream, key, crate::unix_seconds().saturating_sub(SEEN_TTL)],
                    |row| row.get(0),
                )
                .map_err(db_error)
            })
            .await
    }

    async fn mark_seen(&self, stream: &str, key: &str) -> CoreResult<()> {
        let (stream, key) = (stream.to_owned(), key.to_owned());
        self.db.run(move |conn| transaction(conn, |conn| {
            let now = crate::unix_seconds();
            conn.execute("DELETE FROM connector_mcp_poll_seen WHERE seen_at <= ?1", [now.saturating_sub(SEEN_TTL)]).map_err(db_error)?;
            conn.execute("INSERT INTO connector_mcp_poll_seen(stream, event_key, seen_at) VALUES (?1,?2,?3)
                ON CONFLICT(stream, event_key) DO UPDATE SET seen_at=excluded.seen_at", params![stream, key, now]).map_err(db_error)?;
            Ok(())
        })).await
    }
}

#[async_trait]
impl WebhookSink for SqliteConnectorStore {
    async fn dispatch(&self, event: WebhookEvent) -> CoreResult<()> {
        self.db
            .run(move |conn| {
                transaction(conn, |conn| {
                    let already_queued: bool = conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM connector_mcp_inbox WHERE source_id=?1 AND delivery_id=?2)",
                        params![event.source_id, event.delivery_id], |row| row.get(0)
                    ).map_err(db_error)?;
                    if already_queued {
                        return Ok(());
                    }
                    let count = conn.execute(
                        "INSERT INTO connector_mcp_inbox(source_id, delivery_id, data)
                        SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM connector_mcp_inbox) < 4096",
                        params![event.source_id, event.delivery_id, encode(&event)?],
                    ).map_err(db_error)?;
                    if count == 0 {
                        return Err(CoreError::retryable(
                            elo_protocol::error::ErrorCode::Unavailable, "Webhook inbox is full",
                        ));
                    }
                    Ok(())
                })
            })
            .await
    }
}

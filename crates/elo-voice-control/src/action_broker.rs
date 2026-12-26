use crate::{conflict, db_error, hash, now_ms, valid_id};
use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

const TTL_MS: i64 = 300_000;

pub struct AuditStore {
    db: Mutex<Connection>,
    admission: Arc<tokio::sync::Semaphore>,
}

impl AuditStore {
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        Self::initialize(Connection::open(path).map_err(db_error)?)
    }

    pub fn in_memory() -> CoreResult<Self> {
        Self::initialize(Connection::open_in_memory().map_err(db_error)?)
    }

    fn initialize(db: Connection) -> CoreResult<Self> {
        db.busy_timeout(Duration::from_secs(2)).map_err(db_error)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS voice_action_proposals (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
                proposal_json TEXT NOT NULL, approval_hash TEXT UNIQUE, receipt_json TEXT
            );
            CREATE INDEX IF NOT EXISTS voice_action_proposals_session ON voice_action_proposals(session_id);
            CREATE INDEX IF NOT EXISTS voice_pending_expiry ON voice_action_proposals(
                session_id, json_extract(proposal_json,'$.expiresAt')
            ) WHERE receipt_json IS NULL;
            CREATE TABLE IF NOT EXISTS voice_action_audit (seq INTEGER PRIMARY KEY, event_json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS voice_context_audit (seq INTEGER PRIMARY KEY, event_json TEXT NOT NULL);",
        ).map_err(db_error)?;
        Ok(Self {
            db: Mutex::new(db),
            admission: Arc::new(tokio::sync::Semaphore::new(1)),
        })
    }

    // Queue behind the connection before starting a blocking task. The permit
    // belongs to the task even if the awaiting RPC disconnects.
    pub(crate) async fn offload<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> CoreResult<T> + Send + 'static,
    ) -> CoreResult<T> {
        let slot = self
            .admission
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| CoreError::internal("Voice database closed"))?;
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            work()
        })
        .await
        .map_err(|_| CoreError::internal("Voice database worker failed"))?
    }

    async fn run<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&mut Connection) -> CoreResult<T> + Send + 'static,
    ) -> CoreResult<T> {
        let store = self.clone();
        self.offload(move || store.with(work)).await
    }

    async fn record(self: &Arc<Self>, value: Value) -> CoreResult<()> {
        self.run(move |db| audit(db, value)).await
    }

    pub(crate) fn with<T>(
        &self,
        operation: impl FnOnce(&mut Connection) -> CoreResult<T>,
    ) -> CoreResult<T> {
        operation(
            &mut self
                .db
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        )
    }

    pub(crate) async fn context_audit(self: &Arc<Self>, event: Value) -> CoreResult<()> {
        self.run(move |db| {
            db.execute(
                "INSERT INTO voice_context_audit(event_json) VALUES (?)",
                [event.to_string()],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
    }

    pub fn action_audit(&self, after: i64, limit: usize) -> CoreResult<Vec<AuditEntry>> {
        self.audit_after(
            "SELECT seq,event_json FROM voice_action_audit WHERE seq > ? ORDER BY seq LIMIT ?",
            after,
            limit,
        )
    }

    pub fn context_audit_after(&self, after: i64, limit: usize) -> CoreResult<Vec<AuditEntry>> {
        self.audit_after(
            "SELECT seq,event_json FROM voice_context_audit WHERE seq > ? ORDER BY seq LIMIT ?",
            after,
            limit,
        )
    }

    fn audit_after(&self, sql: &str, after: i64, limit: usize) -> CoreResult<Vec<AuditEntry>> {
        self.with(|db| {
            let mut statement = db.prepare(sql).map_err(db_error)?;
            let rows = statement
                .query_map(params![after, limit.clamp(1, 1_000)], |row| {
                    Ok((row.get(0)?, row.get::<_, String>(1)?))
                })
                .map_err(db_error)?;
            rows.map(|row| {
                let (seq, raw) = row.map_err(db_error)?;
                Ok(AuditEntry {
                    seq,
                    event: decode(&raw)?,
                })
            })
            .collect()
        })
    }
}

#[derive(Debug, Serialize)]
pub struct AuditEntry {
    pub seq: i64,
    pub event: Value,
}

fn decode<T: DeserializeOwned>(raw: &str) -> CoreResult<T> {
    serde_json::from_str(raw)
        .map_err(|_| CoreError::new(ErrorCode::DatabaseError, "Invalid stored voice record"))
}

fn encode<T: Serialize>(value: &T) -> CoreResult<String> {
    serde_json::to_string(value).map_err(|_| CoreError::internal("Cannot encode voice record"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionName {
    CreateTask,
    UpdateTaskStage,
    SendToSession,
    SendToBot,
    ReplyBotQuestion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetKind {
    Board,
    Task,
    Session,
    Bot,
    BotQuestion,
}

impl ActionName {
    fn target_kind(self) -> TargetKind {
        match self {
            Self::CreateTask => TargetKind::Board,
            Self::UpdateTaskStage => TargetKind::Task,
            Self::SendToSession => TargetKind::Session,
            Self::SendToBot => TargetKind::Bot,
            Self::ReplyBotQuestion => TargetKind::BotQuestion,
        }
    }

    fn level(self) -> ActionLevel {
        match self {
            Self::CreateTask | Self::UpdateTaskStage => ActionLevel::L2,
            _ => ActionLevel::L3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ActionLevel {
    L2,
    L3,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActionTarget {
    pub kind: TargetKind,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActionIntent {
    pub action: ActionName,
    pub target: ActionTarget,
    pub params: Value,
}

impl ActionIntent {
    fn params_hash(&self) -> CoreResult<String> {
        #[derive(Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        struct Task<'a> {
            title: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            description: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            stage: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            priority: Option<&'a str>,
        }
        #[derive(Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        struct Stage<'a> {
            stage: &'a str,
        }
        #[derive(Deserialize, Serialize)]
        #[serde(deny_unknown_fields)]
        struct Text<'a> {
            text: &'a str,
        }

        let invalid = || CoreError::invalid_argument("Invalid action intent or parameters");
        if self.target.kind != self.action.target_kind()
            || !valid_id(&self.target.id)
            || self
                .params
                .as_object()
                .is_none_or(|values| values.values().any(Value::is_null))
        {
            return Err(invalid());
        }
        let serialized = match self.action {
            ActionName::CreateTask => {
                let task = Task::deserialize(&self.params).map_err(|_| invalid())?;
                if !valid_text(task.title, 500)
                    || task
                        .description
                        .is_some_and(|s| s.encode_utf16().count() > 16_000)
                    || task.stage.is_some_and(|s| !valid_id(s))
                    || task
                        .priority
                        .is_some_and(|s| !matches!(s, "low" | "medium" | "high"))
                {
                    return Err(invalid());
                }
                encode(&task)?
            }
            ActionName::UpdateTaskStage => {
                let stage = Stage::deserialize(&self.params).map_err(|_| invalid())?;
                if !valid_id(stage.stage) {
                    return Err(invalid());
                }
                encode(&stage)?
            }
            _ => {
                let text = Text::deserialize(&self.params).map_err(|_| invalid())?;
                if !valid_text(text.text, 16_000) {
                    return Err(invalid());
                }
                encode(&text)?
            }
        };
        Ok(hash(&serialized))
    }
}

fn valid_text(value: &str, limit: usize) -> bool {
    !value.trim().is_empty() && value.encode_utf16().count() <= limit
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceAttribution {
    pub source: String,
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    pub tainted: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ActionOrigin {
    pub session_id: String,
    pub source_attribution: Vec<SourceAttribution>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionProposal {
    pub id: String,
    pub session_id: String,
    #[serde(flatten)]
    pub intent: ActionIntent,
    pub params_hash: String,
    pub target_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_agent_mode: Option<String>,
    pub level: ActionLevel,
    pub never_always_allow: bool,
    pub source_attribution: Vec<SourceAttribution>,
    pub tainted: bool,
    pub created_at: i64,
    pub expires_at: i64,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActorSource {
    Desktop,
    Mobile,
}

/// The embedding application derives this identity from an authenticated window or paired device.
#[derive(Debug, Clone)]
pub struct ActionActor {
    pub session_id: String,
    pub actor_id: String,
    pub source: ActorSource,
}

/// Confirmation issued by the trusted approval surface and bound to the reviewed proposal.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionApproval {
    pub proposal_id: String,
    pub params_hash: String,
    pub confirmation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetState {
    pub version: String,
    pub display_name: Option<String>,
    pub agent_mode: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptStatus {
    Denied,
    InProgress,
    Executed,
    Rejected,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptReason {
    UserDenied,
    TargetChanged,
    PermissionRevoked,
    Expired,
    ExecutionRejected,
    ExecutionUnknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionReceipt {
    pub proposal_id: String,
    pub idempotency_key: String,
    pub status: ReceiptStatus,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<ReceiptReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_ref: Option<String>,
}

pub enum ActionExecution {
    Executed { result_ref: Option<String> },
    Rejected(ReceiptReason),
    Unknown,
}

#[async_trait]
pub trait ActionPort: Send + Sync {
    /// Resolves membership in the session's authorized scope and reads the current target version.
    async fn resolve_target(
        &self,
        session_id: &str,
        intent: &ActionIntent,
    ) -> CoreResult<Option<TargetState>>;
    async fn is_desktop_actor(&self, actor: &ActionActor) -> bool;
    async fn is_authorized_device(&self, actor: &ActionActor) -> bool;
    /// Binds a one-time confirmation to this actor, proposal, reviewed parameters and decision.
    async fn verify_confirmation(
        &self,
        actor: &ActionActor,
        approval: &ActionApproval,
        proposal: &ActionProposal,
        approve: bool,
    ) -> bool;
    /// Recheck current permission, scope and target version atomically at the write boundary.
    /// The destination must honor the proposal's stable idempotency key.
    async fn execute(&self, actor: &ActionActor, proposal: &ActionProposal) -> ActionExecution;
}

#[derive(Clone)]
pub struct ActionBroker {
    store: Arc<AuditStore>,
    port: Arc<dyn ActionPort>,
    enabled_l3: BTreeSet<ActionName>,
}

impl ActionBroker {
    pub fn new(store: Arc<AuditStore>, port: Arc<dyn ActionPort>) -> Self {
        Self {
            store,
            port,
            enabled_l3: BTreeSet::new(),
        }
    }

    pub fn with_enabled_l3(mut self, actions: impl IntoIterator<Item = ActionName>) -> Self {
        self.enabled_l3.extend(actions);
        self
    }

    fn enabled(&self, action: ActionName) -> bool {
        action.level() == ActionLevel::L2 || self.enabled_l3.contains(&action)
    }

    pub async fn propose(
        &self,
        origin: &ActionOrigin,
        intent: ActionIntent,
    ) -> CoreResult<ActionProposal> {
        let proposal = match self.prepare(origin, intent).await {
            Ok(proposal) => proposal,
            Err(error) => {
                self.store
                    .record(json!({
                        "phase": "proposal_rejected", "at": now_ms(),
                        "sessionId": hash(&origin.session_id), "reason": error.code,
                    }))
                    .await?;
                return Err(error);
            }
        };
        self.store.run(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            tx.execute(
                "INSERT INTO voice_action_proposals (id,session_id,idempotency_key,proposal_json) VALUES (?,?,?,?)",
                params![proposal.id, proposal.session_id, proposal.idempotency_key, encode(&proposal)?],
            ).map_err(db_error)?;
            audit(&tx, event("proposed", &proposal, None, None))?;
            tx.commit().map_err(db_error)?;
            Ok(proposal)
        }).await
    }

    async fn prepare(
        &self,
        origin: &ActionOrigin,
        intent: ActionIntent,
    ) -> CoreResult<ActionProposal> {
        if !valid_id(&origin.session_id)
            || origin.source_attribution.len() > 32
            || origin.source_attribution.iter().any(|entry| {
                !valid_id(&entry.source)
                    || entry
                        .reference
                        .as_deref()
                        .is_some_and(|value| !valid_text(value, 256))
            })
        {
            return Err(CoreError::invalid_argument("Invalid action origin"));
        }
        if !self.enabled(intent.action) {
            return Err(CoreError::forbidden("This voice action is disabled"));
        }
        let params_hash = intent.params_hash()?;
        let level = intent.action.level();
        let target = self
            .port
            .resolve_target(&origin.session_id, &intent)
            .await?
            .filter(|target| {
                valid_id(&target.version)
                    && (level == ActionLevel::L2
                        || target.agent_mode.as_deref().is_some_and(|mode| {
                            valid_text(mode, 120) && !mode.chars().any(char::is_control)
                        }))
            })
            .ok_or_else(|| {
                CoreError::forbidden("Voice action target is outside the authorized scope")
            })?;
        let created_at = now_ms();
        Ok(ActionProposal {
            id: Uuid::new_v4().to_string(),
            session_id: origin.session_id.clone(),
            intent,
            params_hash,
            target_version: target.version,
            target_display_name: target.display_name.filter(|value| valid_text(value, 256)),
            target_agent_mode: (level == ActionLevel::L3)
                .then_some(target.agent_mode)
                .flatten(),
            level,
            never_always_allow: level == ActionLevel::L3,
            tainted: origin.source_attribution.iter().any(|entry| entry.tainted),
            source_attribution: origin.source_attribution.clone(),
            created_at,
            expires_at: created_at + TTL_MS,
            idempotency_key: Uuid::new_v4().to_string(),
        })
    }

    pub async fn approve_and_execute(
        &self,
        actor: &ActionActor,
        approval: ActionApproval,
    ) -> CoreResult<ActionReceipt> {
        self.decide(actor, approval, true).await
    }

    pub async fn deny(
        &self,
        actor: &ActionActor,
        approval: ActionApproval,
    ) -> CoreResult<ActionReceipt> {
        self.decide(actor, approval, false).await
    }

    async fn decide(
        &self,
        actor: &ActionActor,
        approval: ActionApproval,
        approve: bool,
    ) -> CoreResult<ActionReceipt> {
        let (proposal, raw) = match self.review(actor, &approval, approve).await {
            Ok(reviewed) => reviewed,
            Err(error) => {
                self.store.record(json!({
                    "phase": "approval_rejected", "at": now_ms(), "reason": error.code,
                    "sessionId": hash(&actor.session_id), "proposalId": hash(&approval.proposal_id),
                    "approvalSource": actor.source, "actorId": hash(&actor.actor_id),
                })).await?;
                return Err(error);
            }
        };
        let receipt = if approve {
            receipt(&proposal, ReceiptStatus::InProgress, None, None)
        } else {
            receipt(
                &proposal,
                ReceiptStatus::Denied,
                Some(ReceiptReason::UserDenied),
                None,
            )
        };
        // Keep the claim and dispatch in the same owned task. Cancellation at
        // the database await must never strand a committed InProgress claim.
        let broker = self.clone();
        let actor = actor.clone();
        tokio::spawn(async move {
            let (proposal, actor, approval, receipt) = broker
                .store
                .run(move |db| {
                    let tx = db
                        .transaction_with_behavior(TransactionBehavior::Immediate)
                        .map_err(db_error)?;
                    let changed = tx.execute(
                        "UPDATE OR IGNORE voice_action_proposals SET approval_hash=?, receipt_json=?
                         WHERE id=? AND proposal_json=? AND receipt_json IS NULL",
                        params![hash(&approval.confirmation_id), encode(&receipt)?, proposal.id, raw],
                    ).map_err(db_error)?;
                    if changed == 0 {
                        audit(
                            &tx,
                            event("approval_replayed", &proposal, Some(&actor), None),
                        )?;
                        tx.commit().map_err(db_error)?;
                        return Err(conflict("Voice proposal or confirmation already handled"));
                    }
                    audit(
                        &tx,
                        event(
                            if approve { "approved" } else { "denied" },
                            &proposal,
                            Some(&actor),
                            Some(&receipt),
                        ),
                    )?;
                    tx.commit().map_err(db_error)?;
                    Ok((proposal, actor, approval, receipt))
                })
                .await?;
            if !approve {
                return Ok(receipt);
            }
            broker.dispatch(&actor, &approval, &proposal).await
        })
        .await
        .map_err(|_| CoreError::internal("Voice action outcome could not be recorded"))?
    }

    async fn actor_authorized(&self, actor: &ActionActor) -> bool {
        if !valid_id(&actor.session_id) || !valid_id(&actor.actor_id) {
            return false;
        }
        match actor.source {
            ActorSource::Desktop => self.port.is_desktop_actor(actor).await,
            ActorSource::Mobile => self.port.is_authorized_device(actor).await,
        }
    }

    async fn review(
        &self,
        actor: &ActionActor,
        approval: &ActionApproval,
        approve: bool,
    ) -> CoreResult<(ActionProposal, String)> {
        if !valid_id(&approval.proposal_id)
            || !valid_id(&approval.confirmation_id)
            || !self.actor_authorized(actor).await
        {
            return Err(CoreError::forbidden(
                "Voice action requires a trusted user confirmation",
            ));
        }
        let proposal_id = approval.proposal_id.clone();
        let session_id = actor.session_id.clone();
        let row = self.store.run(move |db| db.query_row(
            "SELECT proposal_json,receipt_json,idempotency_key FROM voice_action_proposals WHERE id=? AND session_id=?",
            params![proposal_id, session_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?)),
        ).optional().map_err(db_error)).await?;
        let (raw, existing, idempotency_key) =
            row.ok_or_else(|| CoreError::not_found("Voice action proposal not found"))?;
        if existing.is_some() {
            return Err(conflict("Voice action proposal already handled"));
        }
        let proposal: ActionProposal = decode(&raw)?;
        if proposal.id != approval.proposal_id
            || proposal.session_id != actor.session_id
            || proposal.idempotency_key != idempotency_key
            || proposal.params_hash != approval.params_hash
            || proposal.intent.params_hash()? != proposal.params_hash
            || proposal.level != proposal.intent.action.level()
            || proposal.never_always_allow != (proposal.level == ActionLevel::L3)
            || (proposal.level == ActionLevel::L3
                && proposal.target_agent_mode.as_deref().is_none_or(|mode| {
                    !valid_text(mode, 120) || mode.chars().any(char::is_control)
                }))
            || !valid_id(&proposal.target_version)
            || !self.enabled(proposal.intent.action)
            || proposal
                .expires_at
                .checked_sub(proposal.created_at)
                .is_none_or(|ttl| !(1..=TTL_MS).contains(&ttl))
        {
            return Err(CoreError::forbidden(
                "Voice action confirmation does not match the reviewed proposal",
            ));
        }
        if now_ms() >= proposal.expires_at {
            return Err(conflict("Voice action proposal expired"));
        }
        if !self
            .port
            .verify_confirmation(actor, approval, &proposal, approve)
            .await
        {
            return Err(CoreError::forbidden(
                "Voice action requires a trusted user confirmation",
            ));
        }
        if now_ms() >= proposal.expires_at {
            return Err(conflict("Voice action proposal expired"));
        }
        Ok((proposal, raw))
    }

    async fn dispatch(
        &self,
        actor: &ActionActor,
        approval: &ActionApproval,
        proposal: &ActionProposal,
    ) -> CoreResult<ActionReceipt> {
        let current = self
            .port
            .resolve_target(&proposal.session_id, &proposal.intent)
            .await
            .ok()
            .flatten();
        let unchanged = current.is_some_and(|target| {
            target.version == proposal.target_version
                && (proposal.level != ActionLevel::L3
                    || target.agent_mode == proposal.target_agent_mode)
        });
        let result = if !unchanged {
            ActionExecution::Rejected(ReceiptReason::TargetChanged)
        } else if !self.actor_authorized(actor).await
            || !self
                .port
                .verify_confirmation(actor, approval, proposal, true)
                .await
        {
            ActionExecution::Rejected(ReceiptReason::PermissionRevoked)
        } else if now_ms() >= proposal.expires_at {
            ActionExecution::Rejected(ReceiptReason::Expired)
        } else {
            self.store
                .record(event("dispatching", proposal, Some(actor), None))
                .await?;
            // The audit write can wait for another transaction. Check the
            // deadline again before handing the operation to the action port.
            if now_ms() >= proposal.expires_at {
                ActionExecution::Rejected(ReceiptReason::Expired)
            } else {
                tokio::time::timeout(Duration::from_secs(60), self.port.execute(actor, proposal))
                    .await
                    .unwrap_or(ActionExecution::Unknown)
            }
        };
        let receipt = match result {
            ActionExecution::Executed { result_ref } => receipt(
                proposal,
                ReceiptStatus::Executed,
                None,
                result_ref.filter(|s| valid_id(s)),
            ),
            ActionExecution::Rejected(reason) => {
                receipt(proposal, ReceiptStatus::Rejected, Some(reason), None)
            }
            ActionExecution::Unknown => receipt(
                proposal,
                ReceiptStatus::Unknown,
                Some(ReceiptReason::ExecutionUnknown),
                None,
            ),
        };
        let finished = event("finished", proposal, Some(actor), Some(&receipt));
        let id = proposal.id.clone();
        self.store
            .run(move |db| {
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(db_error)?;
                tx.execute(
                    "UPDATE voice_action_proposals SET receipt_json=? WHERE id=?",
                    params![encode(&receipt)?, id],
                )
                .map_err(db_error)?;
                audit(&tx, finished)?;
                tx.commit().map_err(db_error)?;
                Ok(receipt)
            })
            .await
    }

    pub(crate) async fn read<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Self) -> CoreResult<T> + Send + 'static,
    ) -> CoreResult<T> {
        let actions = self.clone();
        self.store.offload(move || work(&actions)).await
    }

    pub fn list_proposals(&self, session_id: &str) -> CoreResult<Vec<ActionProposal>> {
        self.store.with(|db| {
            let mut statement = db.prepare(
                "SELECT proposal_json FROM voice_action_proposals WHERE session_id=? AND receipt_json IS NULL
                 AND json_extract(proposal_json,'$.expiresAt') > ? ORDER BY rowid DESC LIMIT 100",
            ).map_err(db_error)?;
            let rows = statement.query_map(params![session_id, now_ms()], |row| row.get::<_, String>(0)).map_err(db_error)?;
            let mut proposals = Vec::new();
            let now = now_ms();
            for row in rows {
                let proposal: ActionProposal = decode(&row.map_err(db_error)?)?;
                if proposal.expires_at > now { proposals.push(proposal); }
            }
            Ok(proposals)
        })
    }

    pub fn get_receipt(&self, session_id: &str, key: &str) -> CoreResult<Option<ActionReceipt>> {
        self.store.with(|db| {
            db.query_row(
                "SELECT receipt_json FROM voice_action_proposals WHERE session_id=? AND idempotency_key=? AND receipt_json IS NOT NULL",
                params![session_id, key], |row| row.get::<_, String>(0),
            ).optional().map_err(db_error)?.as_deref().map(decode).transpose()
        })
    }
}

fn receipt(
    proposal: &ActionProposal,
    status: ReceiptStatus,
    reason: Option<ReceiptReason>,
    result_ref: Option<String>,
) -> ActionReceipt {
    ActionReceipt {
        proposal_id: proposal.id.clone(),
        idempotency_key: proposal.idempotency_key.clone(),
        status,
        updated_at: now_ms(),
        reason,
        result_ref,
    }
}

fn audit(db: &Connection, event: Value) -> CoreResult<()> {
    db.execute(
        "INSERT INTO voice_action_audit(event_json) VALUES (?)",
        [event.to_string()],
    )
    .map_err(db_error)?;
    Ok(())
}

fn event(
    phase: &str,
    proposal: &ActionProposal,
    actor: Option<&ActionActor>,
    receipt: Option<&ActionReceipt>,
) -> Value {
    json!({
        "phase": phase, "at": now_ms(), "sessionId": hash(&proposal.session_id),
        "proposalId": proposal.id, "idempotencyKey": proposal.idempotency_key,
        "action": proposal.intent.action, "targetKind": proposal.intent.target.kind,
        "targetIdHash": hash(&proposal.intent.target.id), "targetVersionHash": hash(&proposal.target_version),
        "paramsHash": proposal.params_hash, "tainted": proposal.tainted,
        "sources": proposal.source_attribution.iter().map(|entry| json!({
            "sourceHash": hash(&entry.source), "tainted": entry.tainted,
            "refHash": entry.reference.as_deref().map(hash),
        })).collect::<Vec<_>>(),
        "actorId": actor.map(|actor| hash(&actor.actor_id)),
        "approvalSource": actor.map(|actor| actor.source),
        "status": receipt.map(|receipt| receipt.status),
        "reason": receipt.and_then(|receipt| receipt.reason),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sqlite_runs_off_the_async_thread_and_does_not_queue_blocking_waiters() {
        let store = Arc::new(AuditStore::in_memory().unwrap());
        let main = std::thread::current().id();
        let worker = store
            .run(|_| Ok(std::thread::current().id()))
            .await
            .unwrap();
        assert_ne!(main, worker);
        let held = store.admission.clone().acquire_owned().await.unwrap();
        assert!(
            tokio::time::timeout(Duration::ZERO, store.run::<()>(|_| panic!("no slot")))
                .await
                .is_err()
        );
        drop(held);
        store.run(|_| Ok(())).await.unwrap();
    }
}

use std::{
    collections::{BTreeSet, HashMap},
    sync::Mutex,
    time::{Duration, Instant},
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceScope {
    pub project_id: Option<String>,
    pub conversation_id: Option<String>,
    pub bot_id: Option<String>,
    /// Explicit authority to see records outside a project, conversation or bot.
    #[serde(default, skip_serializing_if = "is_false")]
    pub all_resources: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl ResourceScope {
    pub fn has_boundary(&self) -> bool {
        self.project_id.is_some() || self.conversation_id.is_some() || self.bot_id.is_some()
    }

    pub fn allows(&self, resource: &Self) -> bool {
        (self.all_resources || self.has_boundary())
            && self
                .project_id
                .as_ref()
                .is_none_or(|id| resource.project_id.as_ref() == Some(id))
            && self
                .conversation_id
                .as_ref()
                .is_none_or(|id| resource.conversation_id.as_ref() == Some(id))
            && self
                .bot_id
                .as_ref()
                .is_none_or(|id| resource.bot_id.as_ref() == Some(id))
    }

    fn validate(&self) -> CoreResult<()> {
        if (self.all_resources && self.has_boundary())
            || [&self.project_id, &self.conversation_id, &self.bot_id]
                .into_iter()
                .flatten()
                .any(|id| id.trim().is_empty() || id.len() > 255)
        {
            return Err(CoreError::invalid_argument(
                "Invalid grant resource boundary",
            ));
        }
        Ok(())
    }
}

fn default_read_only() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantPolicy {
    #[serde(default, deserialize_with = "deserialize_scopes")]
    pub scopes: BTreeSet<String>,
    #[serde(flatten)]
    pub resources: ResourceScope,
    #[serde(default = "default_read_only")]
    pub read_only: bool,
}

fn deserialize_scopes<'de, D: serde::Deserializer<'de>>(
    value: D,
) -> Result<BTreeSet<String>, D::Error> {
    Ok(Option::deserialize(value)?.unwrap_or_default())
}

impl Default for GrantPolicy {
    fn default() -> Self {
        Self {
            scopes: BTreeSet::new(),
            resources: ResourceScope::default(),
            read_only: true,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: Uuid,
    pub token: String,
    pub expires_at: u64,
}

struct ActiveGrant {
    id: Uuid,
    policy: GrantPolicy,
    expires: Instant,
}

#[derive(Default)]
pub struct GrantStore {
    active: Mutex<HashMap<[u8; 32], ActiveGrant>>,
}

impl GrantStore {
    pub fn issue(&self, policy: GrantPolicy, ttl: Duration) -> CoreResult<Grant> {
        policy.resources.validate()?;
        if ttl < Duration::from_secs(1) || ttl > Duration::from_secs(30 * 24 * 60 * 60) {
            return Err(CoreError::invalid_argument(
                "Grant TTL must be between 1 second and 30 days",
            ));
        }
        if policy.scopes.len() > super::tools::TOOLS.len()
            || policy
                .scopes
                .iter()
                .any(|name| super::tools::Tool::from_name(name).is_none())
        {
            return Err(CoreError::invalid_argument("Unknown MCP tool scope"));
        }
        let mut active = self
            .active
            .lock()
            .map_err(|_| CoreError::internal("Grant lock failed"))?;
        active.retain(|_, grant| grant.expires > Instant::now());
        if active.len() >= 4096 {
            return Err(CoreError::retryable(
                ErrorCode::Unavailable,
                "MCP grant capacity reached",
            ));
        }
        let token = format!("{}_{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let id = Uuid::new_v4();
        active.insert(
            Sha256::digest(&token).into(),
            ActiveGrant {
                id,
                policy,
                expires: Instant::now() + ttl,
            },
        );
        Ok(Grant {
            id,
            token,
            expires_at: crate::unix_seconds() + ttl.as_secs(),
        })
    }

    pub fn authorize(&self, token: &str) -> Option<GrantPolicy> {
        if token.len() != 65 {
            return None;
        }
        let digest: [u8; 32] = Sha256::digest(token).into();
        let active = self.active.lock().ok()?;
        let (stored, grant) = active.get_key_value(&digest)?;
        (bool::from(stored.ct_eq(&digest)) && grant.expires > Instant::now())
            .then(|| grant.policy.clone())
    }

    pub fn revoke(&self, id: Uuid) -> bool {
        let Ok(mut active) = self.active.lock() else {
            return false;
        };
        let before = active.len();
        active.retain(|_, grant| grant.id != id);
        active.len() != before
    }

    pub fn clear(&self) {
        if let Ok(mut active) = self.active.lock() {
            active.clear();
        }
    }
}

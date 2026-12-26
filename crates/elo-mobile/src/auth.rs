use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::TryRngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::{Choice, ConstantTimeEq};
use time::OffsetDateTime;
use url::Url;
use uuid::Uuid;

use crate::persistence::DeviceStore;
use crate::protocol::{MOBILE_PROTOCOL, PairRequest, PairResponse};

pub const DEVICE_LIFETIME_MS: i64 = 90 * 24 * 60 * 60 * 1_000;
pub const PAIR_LIFETIME_MS: i64 = 10 * 60 * 1_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionScope {
    #[default]
    FullControl,
    ReadOnly,
    ProjectScoped(Vec<String>),
    /// Legacy invitations can combine both restrictions.
    ProjectReadOnly(Vec<String>),
}

impl PermissionScope {
    pub fn read_only(&self) -> bool {
        matches!(self, Self::ReadOnly | Self::ProjectReadOnly(_))
    }

    pub fn projects(&self) -> Option<&[String]> {
        match self {
            Self::ProjectScoped(ids) | Self::ProjectReadOnly(ids) => Some(ids),
            _ => None,
        }
    }

    pub(crate) fn valid(&self) -> bool {
        self.projects().is_none_or(|ids| {
            !ids.is_empty() && ids.len() <= 256 && ids.iter().all(|id| valid_project_id(id))
        })
    }
}

pub(crate) fn valid_project_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 4096 || id.trim() != id || id.chars().any(char::is_control) {
        return false;
    }
    if let Some((host, path)) = id.split_once("::") {
        return !host.is_empty()
            && host.trim() == host
            && !host.contains('/')
            && project_path(path);
    }
    !id.starts_with('/') || project_path(id)
}

pub(crate) fn project_path(path: &str) -> bool {
    if path.chars().any(char::is_control) {
        return false;
    }
    if path.starts_with('/') {
        return !path.split('/').any(|part| part == "..");
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Path};
        let path = Path::new(path);
        return path.is_absolute() && !path.components().any(|part| part == Component::ParentDir);
    }
    #[cfg(not(windows))]
    false
}

#[derive(Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub expires_at_ms: i64,
    pub scope: PermissionScope,
    pub(crate) digest: [u8; 32],
    pub(crate) relay_digest: Option<[u8; 32]>,
    pub(crate) identity_scope: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("device authorization expired or invalid")]
    Unauthorized,
    #[error("invalid pairing parameters")]
    Invalid,
    #[error("too many pairing requests")]
    RateLimited,
    #[error("mobile authorization store unavailable")]
    Unavailable,
}

#[derive(Clone)]
pub struct RelayPairingEndpoint {
    pub url: Url,
    pub server_id: String,
    pub public_key: [u8; 32],
    pub fingerprint: Option<String>,
}

struct Pairing {
    digest: [u8; 32],
    expires_at_ms: i64,
    scope: PermissionScope,
    relay: Option<([u8; 32], String)>,
}

#[derive(Default)]
struct Pairings {
    direct: Option<Pairing>,
    relay: Option<Pairing>,
    attempt_window: Option<(i64, u32)>,
    revoke_all: bool,
    pending_revocations: BTreeSet<String>,
}

pub struct AuthService {
    store: Arc<DeviceStore>,
    pairings: Mutex<Pairings>,
    fail_closed: AtomicBool,
    pub(crate) relay_identity: Option<String>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl AuthService {
    pub fn new(store: Arc<DeviceStore>) -> Self {
        Self::with_clock(store, None, now_ms)
    }

    pub fn with_clock(
        store: Arc<DeviceStore>,
        relay_identity: Option<String>,
        now: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Self {
        Self {
            store,
            pairings: Mutex::new(Pairings::default()),
            fail_closed: AtomicBool::new(false),
            relay_identity,
            now: Arc::new(now),
        }
    }

    pub fn now(&self) -> i64 {
        (self.now)()
    }

    pub fn create_pairing(
        &self,
        endpoint: &Url,
        fingerprint: &str,
        scope: PermissionScope,
    ) -> Result<String, AuthError> {
        if !valid_endpoint(endpoint, "https") || !valid_fingerprint(fingerprint) || !scope.valid() {
            return Err(AuthError::Invalid);
        }
        let code = secret()?;
        let mut pairings = self.pairings.lock().map_err(|_| AuthError::Unavailable)?;
        self.ensure_open()?;
        pairings.direct = Some(Pairing {
            digest: token_hash(&code),
            expires_at_ms: self.now() + PAIR_LIFETIME_MS,
            scope,
            relay: None,
        });
        let display_url = if endpoint.path() == "/" {
            endpoint.as_str().trim_end_matches('/')
        } else {
            endpoint.as_str()
        };
        Ok(invitation(&[
            ("url", display_url),
            ("fingerprint", fingerprint),
            ("code", &code),
        ]))
    }

    pub fn create_relay_pairing(
        &self,
        endpoint: &RelayPairingEndpoint,
        scope: PermissionScope,
    ) -> Result<String, AuthError> {
        let identity = hex::encode(Sha256::digest(endpoint.public_key));
        if !valid_endpoint(&endpoint.url, "wss")
            || !crate::relay::valid_identifier(&endpoint.server_id)
            || endpoint
                .fingerprint
                .as_deref()
                .is_some_and(|value| !valid_fingerprint(value))
            || self.relay_identity.as_deref() != Some(&identity)
            || !scope.valid()
        {
            return Err(AuthError::Invalid);
        }
        let code = secret()?;
        let access = secret()?;
        let key = URL_SAFE_NO_PAD.encode(endpoint.public_key);
        let mut fields = vec![
            ("v", "2"),
            ("id", endpoint.server_id.as_str()),
            ("pk", &key),
            ("relay", endpoint.url.as_str()),
            ("ra", &access),
            ("code", &code),
        ];
        if let Some(pin) = &endpoint.fingerprint {
            fields.push(("rf", pin));
        }
        let mut pairings = self.pairings.lock().map_err(|_| AuthError::Unavailable)?;
        self.ensure_open()?;
        pairings.relay = Some(Pairing {
            digest: token_hash(&code),
            expires_at_ms: self.now() + PAIR_LIFETIME_MS,
            scope,
            relay: Some((token_hash(&access), identity)),
        });
        Ok(invitation(&fields))
    }

    pub fn redeem(
        &self,
        request: PairRequest,
        server_name: &str,
        relay_owner: Option<&str>,
    ) -> Result<PairResponse, AuthError> {
        self.ensure_open()?;
        if !valid_text(&request.code, 100) || !valid_text(&request.name, 80) {
            return Err(AuthError::Invalid);
        }
        let now = self.now();
        let mut state = self.pairings.lock().map_err(|_| AuthError::Unavailable)?;
        self.ensure_open()?;
        let window = state.attempt_window.get_or_insert((now, 0));
        if now.saturating_sub(window.0) >= 60_000 {
            *window = (now, 0);
        }
        if window.1 >= 12 {
            return Err(AuthError::RateLimited);
        }
        window.1 += 1;
        let slot = match relay_owner {
            None => &mut state.direct,
            Some("pairing") => &mut state.relay,
            Some(_) => return Err(AuthError::Unauthorized),
        };
        let pairing = slot.as_ref().ok_or(AuthError::Unauthorized)?;
        if !bool::from(pairing.digest.ct_eq(&token_hash(&request.code)))
            || pairing.expires_at_ms <= now
        {
            return Err(AuthError::Unauthorized);
        }
        let token = secret()?;
        let relay_access_token = pairing.relay.as_ref().map(|_| secret()).transpose()?;
        let device = Device {
            id: Uuid::new_v4().to_string(),
            name: request.name,
            expires_at_ms: now + DEVICE_LIFETIME_MS,
            scope: pairing.scope.clone(),
            digest: token_hash(&token),
            relay_digest: relay_access_token.as_deref().map(token_hash),
            identity_scope: pairing.relay.as_ref().map(|(_, identity)| identity.clone()),
        };
        self.store
            .insert(&device)
            .map_err(|_| AuthError::Unavailable)?;
        *slot = None;
        Ok(PairResponse {
            token,
            device_id: device.id,
            name: server_name.to_owned(),
            protocol: MOBILE_PROTOCOL,
            expires_at: device.expires_at_ms as f64 / 1_000.0,
            relay_access_token,
            mac_fingerprint: device.identity_scope,
        })
    }

    pub fn authenticate(
        &self,
        token: &str,
        relay_owner: Option<&str>,
    ) -> Result<Device, AuthError> {
        self.ensure_open()?;
        if !valid_text(token, 193) {
            return Err(AuthError::Unauthorized);
        }
        let digest = token_hash(token);
        let mut matched = None;
        for device in self.active_devices()?.iter() {
            let valid_transport = match (relay_owner, device.identity_scope.as_deref()) {
                (None, None) => true,
                (None, Some(identity)) => self.relay_identity.as_deref() == Some(identity),
                (Some(owner), Some(identity)) => {
                    owner == device.id && self.relay_identity.as_deref() == Some(identity)
                }
                (Some(_), None) => false,
            };
            if bool::from(device.digest.ct_eq(&digest) & Choice::from(u8::from(valid_transport))) {
                matched = Some(device.clone());
            }
        }
        self.ensure_open()?;
        matched.ok_or(AuthError::Unauthorized)
    }

    pub fn is_active(&self, device: &Device) -> bool {
        self.active_devices().is_ok_and(|devices| {
            devices.iter().any(|candidate| {
                candidate.id == device.id
                    && candidate.scope == device.scope
                    && candidate.identity_scope == device.identity_scope
                    && bool::from(candidate.digest.ct_eq(&device.digest))
            })
        })
    }

    pub(crate) fn active_devices(&self) -> Result<Arc<[Device]>, AuthError> {
        self.ensure_open()?;
        self.store
            .active(self.now())
            .map_err(|_| AuthError::Unavailable)
    }

    pub(crate) fn relay_pairing(&self) -> Option<([u8; 32], i64)> {
        self.ensure_open().ok()?;
        let state = self.pairings.lock().ok()?;
        let pairing = state
            .relay
            .as_ref()
            .filter(|pairing| pairing.expires_at_ms > self.now())?;
        pairing
            .relay
            .as_ref()
            .map(|(digest, _)| (*digest, pairing.expires_at_ms))
    }

    pub fn revoke(&self, id: Option<&str>) -> Result<usize, AuthError> {
        let mut state = self.pairings.lock().map_err(|_| AuthError::Unavailable)?;
        if let Some(id) = id {
            state.pending_revocations.insert(id.to_owned());
        } else {
            state.direct = None;
            state.relay = None;
            state.revoke_all = true;
        }
        match self
            .store
            .revoke(state.revoke_all, &state.pending_revocations)
        {
            Ok(count) => {
                state.pending_revocations.clear();
                state.revoke_all = false;
                self.fail_closed.store(false, Ordering::Release);
                Ok(count)
            }
            Err(_) => {
                self.fail_closed.store(true, Ordering::Release);
                Err(AuthError::Unavailable)
            }
        }
    }

    fn ensure_open(&self) -> Result<(), AuthError> {
        if self.fail_closed.load(Ordering::Acquire) {
            Err(AuthError::Unavailable)
        } else {
            Ok(())
        }
    }
}

fn invitation(fields: &[(&str, &str)]) -> String {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(fields.iter().copied())
        .finish();
    format!("moshi://pair?{query}")
}

pub(crate) fn valid_endpoint(endpoint: &Url, scheme: &str) -> bool {
    endpoint.scheme() == scheme
        && endpoint.has_host()
        && endpoint.username().is_empty()
        && endpoint.password().is_none()
        && endpoint.query().is_none()
        && endpoint.fragment().is_none()
        && endpoint.port() != Some(0)
}

pub fn valid_fingerprint(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn valid_text(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= limit && !value.contains('\0')
}

pub fn token_hash(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn secret() -> Result<String, AuthError> {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| AuthError::Unavailable)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

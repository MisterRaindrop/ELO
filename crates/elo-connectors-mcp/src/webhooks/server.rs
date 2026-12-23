use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Path, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use elo_protocol::traits::CredentialStoreApi;
use serde_json::{Value, json};

use super::{
    WebhookEvent, WebhookSink, WebhookSource,
    dedup::{DedupStore, Reservation, fingerprint},
    verify::{
        DiscordSignatureVerifier, LarkEventDecryptor, VerificationError, WebhookSecret,
        header as value_of, verify, verify_lark,
    },
};
use crate::connectors::{
    Provider,
    store::{ConnectorConfig, ConnectorStore},
};

const MAX_BODY: usize = 1024 * 1024;
const BODY_TIMEOUT: Duration = Duration::from_secs(10);
const DISPATCH_TIMEOUT: Duration = Duration::from_secs(2);
const UNKNOWN_WINDOW: Duration = Duration::from_secs(60);
const UNKNOWN_LIMIT: u32 = 60;

#[derive(Clone, Debug)]
pub struct RateLimits {
    pub per_source: u32,
    pub total: u32,
    pub window: Duration,
    pub in_flight_per_source: u32,
    pub in_flight_total: u32,
}

impl Default for RateLimits {
    fn default() -> Self {
        Self {
            per_source: 120,
            total: 4096,
            window: Duration::from_secs(60),
            in_flight_per_source: 8,
            in_flight_total: 128,
        }
    }
}

struct Bucket {
    started: Instant,
    count: u32,
    pending: u32,
}

impl Bucket {
    fn new(now: Instant) -> Self {
        Self {
            started: now,
            count: 0,
            pending: 0,
        }
    }

    fn refresh(&mut self, now: Instant, window: Duration) {
        if now.duration_since(self.started) >= window {
            self.started = now;
            self.count = 0;
        }
    }
}

struct LimitState {
    outer: Bucket,
    unknown: Bucket,
    sources: HashMap<String, Bucket>,
    prune_at: Instant,
}

struct Limiter {
    limits: RateLimits,
    state: Mutex<LimitState>,
}

struct Permit {
    limiter: Arc<Limiter>,
    source: String,
}

impl Limiter {
    fn new(mut limits: RateLimits) -> Self {
        limits.window = limits
            .window
            .clamp(Duration::from_secs(1), Duration::from_secs(3600));
        let now = Instant::now();
        Self {
            limits,
            state: Mutex::new(LimitState {
                outer: Bucket::new(now),
                unknown: Bucket::new(now),
                sources: HashMap::new(),
                prune_at: now,
            }),
        }
    }

    fn allow_unknown(&self) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        let bucket = &mut state.unknown;
        bucket.refresh(Instant::now(), UNKNOWN_WINDOW);
        if bucket.count >= UNKNOWN_LIMIT {
            return false;
        }
        bucket.count += 1;
        true
    }

    fn reserve(self: &Arc<Self>, source: &str) -> Option<Permit> {
        let mut state = self.state.lock().ok()?;
        let now = Instant::now();
        let config = &self.limits;
        if now >= state.prune_at {
            state.sources.retain(|_, bucket| {
                bucket.pending != 0 || now.duration_since(bucket.started) < config.window
            });
            state.prune_at = now + config.window;
        }
        state.outer.refresh(now, config.window);
        if state.outer.count >= config.total
            || state.outer.pending >= config.in_flight_total
            || (!state.sources.contains_key(source) && state.sources.len() >= 16_384)
        {
            return None;
        }
        let bucket = state
            .sources
            .entry(source.to_owned())
            .or_insert_with(|| Bucket::new(now));
        bucket.refresh(now, config.window);
        if bucket.count >= config.per_source || bucket.pending >= config.in_flight_per_source {
            return None;
        }
        bucket.count += 1;
        bucket.pending += 1;
        state.outer.count += 1;
        state.outer.pending += 1;
        Some(Permit {
            limiter: self.clone(),
            source: source.to_owned(),
        })
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut state) = self.limiter.state.lock() {
            state.outer.pending -= 1;
            if let Some(bucket) = state.sources.get_mut(&self.source) {
                bucket.pending -= 1;
            }
        }
    }
}

#[derive(Clone)]
pub struct WebhookServer {
    store: Arc<dyn ConnectorStore>,
    credentials: Arc<dyn CredentialStoreApi>,
    sink: Arc<dyn WebhookSink>,
    dedup: DedupStore,
    limiter: Arc<Limiter>,
    discord: Option<Arc<dyn DiscordSignatureVerifier>>,
    lark: Option<Arc<dyn LarkEventDecryptor>>,
}

impl WebhookServer {
    pub fn new(
        store: Arc<dyn ConnectorStore>,
        credentials: Arc<dyn CredentialStoreApi>,
        sink: Arc<dyn WebhookSink>,
    ) -> Self {
        Self::with_limits(
            store,
            credentials,
            sink,
            RateLimits::default(),
            DedupStore::default(),
        )
    }

    pub fn with_limits(
        store: Arc<dyn ConnectorStore>,
        credentials: Arc<dyn CredentialStoreApi>,
        sink: Arc<dyn WebhookSink>,
        limits: RateLimits,
        dedup: DedupStore,
    ) -> Self {
        Self {
            store,
            credentials,
            sink,
            dedup,
            limiter: Arc::new(Limiter::new(limits)),
            discord: None,
            lark: None,
        }
    }

    pub fn with_discord_verifier(mut self, verifier: Arc<dyn DiscordSignatureVerifier>) -> Self {
        self.discord = Some(verifier);
        self
    }

    pub fn with_lark_decryptor(mut self, decryptor: Arc<dyn LarkEventDecryptor>) -> Self {
        self.lark = Some(decryptor);
        self
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/hooks/{source_id}", post(receive))
            .route(
                "/hooks/{source_id}/{path_secret}",
                post(receive_legacy_path),
            )
            .with_state(self.clone())
    }
}

fn response(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn error(status: StatusCode, message: &str) -> Response {
    response(status, json!({"error": message}))
}

fn limited(seconds: u64) -> Response {
    let mut reply = error(StatusCode::TOO_MANY_REQUESTS, "too_many_requests");
    if let Ok(value) = seconds.to_string().parse() {
        reply.headers_mut().insert(header::RETRY_AFTER, value);
    }
    reply
}

fn is_unauthorized() -> Response {
    error(StatusCode::UNAUTHORIZED, "unauthorized")
}

fn unknown_source(limiter: &Limiter) -> Response {
    if limiter.allow_unknown() {
        is_unauthorized()
    } else {
        limited(UNKNOWN_WINDOW.as_secs())
    }
}

async fn receive(
    State(server): State<WebhookServer>,
    Path(source_id): Path<String>,
    request: Request,
) -> Response {
    receive_hook(server, source_id, None, request).await
}

async fn receive_legacy_path(
    State(server): State<WebhookServer>,
    Path((source_id, path_secret)): Path<(String, String)>,
    request: Request,
) -> Response {
    receive_hook(server, source_id, Some(&path_secret), request).await
}

async fn receive_hook(
    server: WebhookServer,
    source_id: String,
    path_secret: Option<&str>,
    request: Request,
) -> Response {
    if !WebhookSource::valid_id(&source_id) {
        return unknown_source(&server.limiter);
    }
    let registration =
        match tokio::time::timeout(BODY_TIMEOUT, server.store.webhook_registration(&source_id))
            .await
        {
            Ok(Ok(Some(registration))) if registration.source.id == source_id => registration,
            Ok(Ok(_)) => return unknown_source(&server.limiter),
            _ => return error(StatusCode::SERVICE_UNAVAILABLE, "store_unavailable"),
        };
    let source = registration.source;
    if !source.enabled {
        return is_unauthorized();
    }
    let Some(_permit) = server.limiter.reserve(&source_id) else {
        return limited(server.limiter.limits.window.as_secs());
    };
    let (parts, body) = request.into_parts();
    let credential;
    let secret = if source.secret_ref.is_empty() && source.provider == Provider::Generic {
        let Some(hash) = registration.legacy_secret_hash.as_deref() else {
            return is_unauthorized();
        };
        WebhookSecret::LegacyHash { hash, path_secret }
    } else {
        if path_secret.is_some() || source.secret_ref.is_empty() {
            return is_unauthorized();
        }
        credential = match tokio::time::timeout(
            BODY_TIMEOUT,
            server.credentials.get_secret(&source.secret_ref),
        )
        .await
        {
            Ok(Ok(Some(secret))) => secret,
            Ok(Ok(None)) => return is_unauthorized(),
            _ => return error(StatusCode::SERVICE_UNAVAILABLE, "credential_unavailable"),
        };
        WebhookSecret::Credential(&credential)
    };
    let body = match tokio::time::timeout(BODY_TIMEOUT, to_bytes(body, MAX_BODY)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => return error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large"),
        Err(_) => return error(StatusCode::REQUEST_TIMEOUT, "body_timeout"),
    };
    let now_ms = (time::OffsetDateTime::now_utc()
        .unix_timestamp_nanos()
        .max(0)
        / 1_000_000) as u64;
    let verified = if let (Provider::Lark, WebhookSecret::Credential(primary)) =
        (source.provider, &secret)
    {
        // A source can point at the connector's Encrypt Key. Resolve its separate
        // Verification Token for Lark's initial unsigned URL challenge.
        let connectors =
            match tokio::time::timeout(BODY_TIMEOUT, server.store.connectors(Some(&source.bot_id)))
                .await
            {
                Ok(Ok(connectors)) => connectors,
                _ => return error(StatusCode::SERVICE_UNAVAILABLE, "store_unavailable"),
            };
        let mut matches = connectors
            .iter()
            .filter_map(|connector| match &connector.config {
                ConnectorConfig::Lark {
                    encrypt_key_ref: Some(key),
                    verification_token_ref,
                    ..
                } if connector.enabled && key == &source.secret_ref => {
                    Some(verification_token_ref.as_deref())
                }
                _ => None,
            });
        if let Some(reference) = matches.next() {
            if matches.any(|other| other != reference) {
                return is_unauthorized();
            }
            let mut token = None;
            if !parts.headers.contains_key("x-lark-signature")
                && let Some(reference) = reference
            {
                token = match tokio::time::timeout(
                    BODY_TIMEOUT,
                    server.credentials.get_secret(reference),
                )
                .await
                {
                    Ok(Ok(token)) => token,
                    _ => return error(StatusCode::SERVICE_UNAVAILABLE, "credential_unavailable"),
                };
            }
            verify_lark(
                &parts.headers,
                &body,
                Some(primary),
                token.as_deref(),
                now_ms,
                server.lark.as_deref(),
            )
        } else {
            verify(
                source.provider,
                &parts.headers,
                &body,
                secret,
                now_ms,
                server.discord.as_deref(),
            )
        }
    } else {
        verify(
            source.provider,
            &parts.headers,
            &body,
            secret,
            now_ms,
            server.discord.as_deref(),
        )
    };
    let verified = match verified {
        Ok(verified) => verified,
        Err(VerificationError::Unauthorized) => return is_unauthorized(),
        Err(VerificationError::InvalidPayload) => {
            return error(StatusCode::BAD_REQUEST, "invalid_payload");
        }
    };
    let payload = verified.payload;
    if matches!(source.provider, Provider::Slack | Provider::Lark)
        && payload["type"] == "url_verification"
    {
        let Some(challenge) = payload["challenge"].as_str() else {
            return error(StatusCode::BAD_REQUEST, "invalid_challenge");
        };
        return response(StatusCode::OK, json!({"challenge": challenge}));
    }
    if source.provider == Provider::Discord && payload["type"] == 1 {
        return response(StatusCode::OK, json!({"type": 1}));
    }
    let telegram_id = payload["update_id"].as_u64().map(|id| id.to_string());
    let (ids, event_header, payload_id): (&[&str], _, _) = match source.provider {
        Provider::Github => (&["x-github-delivery"], "x-github-event", None),
        Provider::Gitlab => (
            &[
                "idempotency-key",
                "webhook-id",
                "x-gitlab-event-uuid",
                "x-gitlab-webhook-uuid",
            ],
            "x-gitlab-event",
            None,
        ),
        Provider::Linear => (&["linear-delivery"], "linear-event", None),
        Provider::Slack => (&[], "x-slack-event", payload["event_id"].as_str()),
        Provider::Discord => (&[], "x-discord-event", payload["id"].as_str()),
        Provider::Lark => (&[], "x-lark-event", payload["header"]["event_id"].as_str()),
        Provider::Telegram => (&[], "x-telegram-event", telegram_id.as_deref()),
        Provider::Jira => return is_unauthorized(),
        Provider::Generic => (
            &["x-webhook-delivery", "x-webhook-id", "webhook-id"],
            "x-webhook-event",
            None,
        ),
    };
    let delivery_id = payload_id
        .or_else(|| ids.iter().find_map(|name| value_of(&parts.headers, name)))
        .filter(|id| !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control))
        .map(str::to_owned)
        .unwrap_or_else(|| fingerprint(&body, verified.timestamp));
    let kind = match source.provider {
        Provider::Lark => payload["header"]["event_type"].as_str(),
        Provider::Telegram if payload["message"].is_object() => Some("message"),
        _ => value_of(&parts.headers, event_header),
    }
    .or_else(|| payload["event"]["type"].as_str())
    .or_else(|| payload["type"].as_str())
    .or_else(|| payload["object_kind"].as_str())
    .filter(|kind| !kind.is_empty() && kind.len() <= 128)
    .unwrap_or("event")
    .to_owned();
    let discord_reply = if source.provider == Provider::Discord {
        match payload["type"].as_u64() {
            Some(2 | 3 | 5) => Some(json!({"type": 5})),
            Some(4) => Some(json!({"type": 8, "data": {"choices": []}})),
            _ => None,
        }
    } else {
        None
    };
    let success = |duplicate| {
        response(
            StatusCode::OK,
            discord_reply
                .clone()
                .unwrap_or_else(|| json!({"duplicate": duplicate})),
        )
    };
    let reservation = match server.dedup.reserve(&source_id, &delivery_id) {
        Reservation::New(reservation) => reservation,
        Reservation::Duplicate => return success(true),
        Reservation::Busy => return error(StatusCode::SERVICE_UNAVAILABLE, "delivery_unavailable"),
    };
    let delivery = WebhookEvent {
        source_id,
        bot_id: source.bot_id,
        provider: source.provider,
        delivery_id,
        kind,
        received_at: now_ms,
        payload,
    };
    if !matches!(
        tokio::time::timeout(DISPATCH_TIMEOUT, server.sink.dispatch(delivery)).await,
        Ok(Ok(()))
    ) {
        return error(StatusCode::SERVICE_UNAVAILABLE, "dispatch_unavailable");
    }
    reservation.complete();
    success(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::{
        lark::LarkDomain,
        store::{Connector, SqliteConnectorStore},
    };
    use async_trait::async_trait;
    use elo_protocol::error::CoreResult;
    use sha2::{Digest, Sha256};

    struct Credentials;

    #[async_trait]
    impl CredentialStoreApi for Credentials {
        async fn get_secret(&self, reference: &str) -> CoreResult<Option<String>> {
            Ok(match reference {
                "lark-key" => Some("encrypt-secret".into()),
                "lark-token" => Some("verification-secret".into()),
                "telegram-key" => Some("telegram_secret".into()),
                _ => None,
            })
        }

        async fn set_secret(&self, _: &str, _: &str) -> CoreResult<()> {
            unreachable!()
        }

        async fn delete_secret(&self, _: &str) -> CoreResult<()> {
            unreachable!()
        }
    }

    #[tokio::test]
    async fn routes_lark_challenges_and_persists_verified_deliveries() {
        let store = Arc::new(SqliteConnectorStore::in_memory().unwrap());
        let bot_id = "bot-1";
        store
            .save_connector(Connector {
                id: "lark-1".into(),
                bot_id: bot_id.into(),
                name: "Lark".into(),
                enabled: true,
                config: ConnectorConfig::Lark {
                    app_id: "cli-example".into(),
                    app_secret_ref: "app-key".into(),
                    encrypt_key_ref: Some("lark-key".into()),
                    verification_token_ref: Some("lark-token".into()),
                    domain: LarkDomain::Lark,
                    allowed_open_ids: vec!["ou_sender".into()],
                },
            })
            .await
            .unwrap();
        for (id, provider, reference) in [
            ("lark", Provider::Lark, "lark-key"),
            ("telegram", Provider::Telegram, "telegram-key"),
        ] {
            store
                .save_webhook(WebhookSource {
                    id: id.into(),
                    bot_id: bot_id.into(),
                    provider,
                    secret_ref: reference.into(),
                    enabled: true,
                })
                .await
                .unwrap();
        }
        let router =
            WebhookServer::new(store.clone(), Arc::new(Credentials), store.clone()).router();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let lark = format!("{base}/hooks/lark");
        let challenge =
            json!({"type":"url_verification","challenge":"probe","token":"verification-secret"});
        assert_eq!(
            http.post(&lark)
                .json(&challenge)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap(),
            json!({"challenge":"probe"})
        );
        assert!(store.pending_webhooks(10).await.unwrap().is_empty());
        let lark_event = json!({
            "header":{"event_id":"lark-123","event_type":"im.message.receive_v1","token":"verification-secret"},
            "event":{"message":{"message_id":"om_1"}}
        });
        assert_eq!(
            http.post(&lark)
                .json(&lark_event)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let body = lark_event.to_string();
        let timestamp = crate::unix_seconds();
        let signature = hex::encode(Sha256::digest(format!(
            "{timestamp}nonceencrypt-secret{body}"
        )));
        let verified = || {
            http.post(&lark)
                .header("x-lark-request-timestamp", timestamp)
                .header("x-lark-request-nonce", "nonce")
                .header("x-lark-signature", &signature)
                .body(body.clone())
        };
        for duplicate in [false, true] {
            assert_eq!(
                verified()
                    .send()
                    .await
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap(),
                json!({"duplicate":duplicate})
            );
        }
        let telegram = format!("{base}/hooks/telegram");
        let update = json!({"update_id":1234,"message":{"text":"hello"}});
        assert_eq!(
            http.post(&telegram)
                .json(&update)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            http.post(&telegram)
                .json(&update)
                .header("x-telegram-bot-api-secret-token", "telegram_secret")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let events = store.pending_webhooks(10).await.unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].1.delivery_id, "lark-123");
        assert_eq!(events[0].1.kind, "im.message.receive_v1");
        assert!(events[0].1.payload["header"].get("token").is_none());
        assert_eq!(events[1].1.delivery_id, "1234");
        assert_eq!(events[1].1.kind, "message");
        server.abort();
    }
}

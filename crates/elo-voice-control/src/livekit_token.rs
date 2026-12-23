//! LiveKit access tokens, with claim ordering matching livekit-server-sdk.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::{collections::BTreeMap, path::Path};
use url::Url;
use uuid::Uuid;

const HEADER: &str = "eyJhbGciOiJIUzI1NiJ9";
pub const LOCAL_LIVEKIT_URL: &str = "ws://127.0.0.1:7880";

#[derive(Clone)]
pub struct LiveKitConnection {
    pub url: String,
    pub api_key: String,
    pub api_secret: String,
}

impl LiveKitConnection {
    pub fn managed() -> Self {
        Self {
            url: LOCAL_LIVEKIT_URL.into(),
            api_key: format!("moshi_{}", Uuid::new_v4().simple()),
            api_secret: format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()),
        }
    }

    pub fn from_env() -> CoreResult<Option<Self>> {
        let get = |name| std::env::var(name).unwrap_or_default().trim().to_owned();
        let url = get("LIVEKIT_URL");
        let api_key = get("LIVEKIT_API_KEY");
        let api_secret = get("LIVEKIT_API_SECRET");
        if url.is_empty() && api_key.is_empty() && api_secret.is_empty() {
            return Ok(None);
        }
        let config = Self {
            url: if url.is_empty() {
                LOCAL_LIVEKIT_URL.into()
            } else {
                url
            },
            api_key,
            api_secret,
        };
        config.validate()?;
        Ok(Some(config))
    }

    fn validate(&self) -> CoreResult<()> {
        if self.api_key.is_empty() || self.api_secret.is_empty() {
            return Err(CoreError::invalid_argument(
                "LiveKit credentials are incomplete",
            ));
        }
        let url = Url::parse(&self.url)
            .map_err(|_| CoreError::invalid_argument("Invalid LiveKit URL"))?;
        if !matches!(url.scheme(), "ws" | "wss" | "http" | "https")
            || !url.has_host()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(CoreError::invalid_argument("Invalid LiveKit URL"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoGrant {
    pub room: String,
    pub room_join: bool,
    pub can_publish: bool,
    pub can_publish_data: bool,
    pub can_subscribe: bool,
}

// The protobuf JSON representation includes defaults for the generated RoomConfiguration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomConfiguration {
    pub name: String,
    pub empty_timeout: u32,
    pub departure_timeout: u32,
    pub max_participants: u32,
    pub min_playout_delay: u32,
    pub max_playout_delay: u32,
    pub sync_streams: bool,
    pub agents: Vec<RoomAgentDispatch>,
    pub metadata: String,
    pub tags: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomAgentDispatch {
    pub agent_name: String,
    pub metadata: String,
    pub restart_policy: String,
    pub deployment: String,
    pub attributes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveKitClaims {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub video: VideoGrant,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_config: Option<RoomConfiguration>,
    pub iss: String,
    pub exp: i64,
    pub nbf: i64,
    pub sub: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jti: Option<String>,
}

pub fn sign(claims: &LiveKitClaims, secret: &str) -> CoreResult<String> {
    if secret.is_empty()
        || claims.iss.is_empty()
        || claims.exp <= claims.nbf
        || (claims.video.room_join && (claims.sub.is_empty() || claims.video.room.is_empty()))
    {
        return Err(CoreError::invalid_argument(
            "Invalid LiveKit signing claims",
        ));
    }
    let payload = serde_json::to_vec(claims)
        .map_err(|_| CoreError::internal("Cannot encode LiveKit claims"))?;
    let input = format!("{HEADER}.{}", URL_SAFE_NO_PAD.encode(payload));
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts variable length keys");
    mac.update(input.as_bytes());
    Ok(format!(
        "{input}.{}",
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    ))
}

/// Checks the signature, issuer and validity window against an explicit clock.
pub fn verify(token: &str, issuer: &str, secret: &str, now: i64) -> CoreResult<LiveKitClaims> {
    let invalid = || CoreError::new(ErrorCode::Unauthorized, "Invalid LiveKit token");
    let (header, rest) = token.split_once('.').ok_or_else(invalid)?;
    let (payload, signature) = rest.split_once('.').ok_or_else(invalid)?;
    if header != HEADER || issuer.is_empty() || secret.is_empty() {
        return Err(invalid());
    }
    let signature = URL_SAFE_NO_PAD.decode(signature).map_err(|_| invalid())?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts variable length keys");
    mac.update(header.as_bytes());
    mac.update(b".");
    mac.update(payload.as_bytes());
    mac.verify_slice(&signature).map_err(|_| invalid())?;
    let claims: LiveKitClaims =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
    if claims.iss != issuer || now < claims.nbf || now >= claims.exp {
        return Err(invalid());
    }
    Ok(claims)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLiveKitTokenRequest {
    pub discussion_id: String,
    pub voice: String,
    pub recognition_terms: Option<String>,
    pub recognition_model: Option<String>,
    pub auto_correction: Option<bool>,
}

#[derive(Clone, Default)]
pub struct LocalTokenOptions {
    pub identity: Option<String>,
    pub agent_name: Option<String>,
    pub language: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLiveKitToken {
    pub url: String,
    pub room: String,
    pub identity: String,
    pub token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentMetadata<'a> {
    discussion_id: &'a str,
    voice: &'a str,
    recognition_terms: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    recognition_model: Option<&'a str>,
    auto_correction: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'a str>,
}

pub fn normalize_local_voice(value: &str) -> &str {
    if matches!(value, "vivian" | "serena" | "ryan" | "aiden")
        || value.strip_prefix("custom_").is_some_and(|id| {
            id.len() == 16
                && id
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    {
        value
    } else {
        "vivian"
    }
}

pub fn create_local_livekit_token(
    request: &LocalLiveKitTokenRequest,
    connection: &LiveKitConnection,
    options: &LocalTokenOptions,
) -> CoreResult<LocalLiveKitToken> {
    create_at(
        request,
        connection,
        options,
        time::OffsetDateTime::now_utc().unix_timestamp(),
        Uuid::new_v4(),
    )
}

fn create_at(
    request: &LocalLiveKitTokenRequest,
    connection: &LiveKitConnection,
    options: &LocalTokenOptions,
    now: i64,
    nonce: Uuid,
) -> CoreResult<LocalLiveKitToken> {
    connection.validate()?;
    let discussion_id = request.discussion_id.trim();
    if discussion_id.is_empty() || request.discussion_id.encode_utf16().count() > 160 {
        return Err(CoreError::invalid_argument("Invalid voice discussion ID"));
    }
    if request.voice.is_empty() {
        return Err(CoreError::invalid_argument("Select a valid voice"));
    }
    let recognition_model = request
        .recognition_model
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    if recognition_model.is_some_and(|value| {
        value.encode_utf16().count() > 256
            || value.chars().any(|c| c.is_ascii_control())
            || !(value.starts_with('/')
                || Path::new(value).is_absolute()
                || value.split_once('/').is_some_and(|(a, b)| {
                    [a, b].iter().all(|part| {
                        !part.is_empty()
                            && part
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
                    })
                }))
    }) {
        return Err(CoreError::invalid_argument(
            "Enter an absolute model path or a cached Hugging Face model ID",
        ));
    }
    let safe: String = discussion_id
        .chars()
        .take(80)
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let room = format!("moshi-voice-{safe}-{}", &nonce.simple().to_string()[..8]);
    let identity = options
        .identity
        .clone()
        .unwrap_or_else(|| format!("moshi-user-{}", Uuid::new_v4()));
    let mut units = 0;
    let recognition_terms = request
        .recognition_terms
        .as_deref()
        .unwrap_or_default()
        .trim()
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 240
        })
        .collect();
    let metadata = serde_json::to_string(&AgentMetadata {
        discussion_id,
        voice: normalize_local_voice(&request.voice),
        recognition_terms,
        recognition_model,
        auto_correction: request.auto_correction.unwrap_or(true),
        language: options.language.as_deref(),
    })
    .map_err(|_| CoreError::internal("Cannot encode agent metadata"))?;
    let claims = LiveKitClaims {
        metadata: None,
        name: Some("ELO user".into()),
        video: VideoGrant {
            room: room.clone(),
            room_join: true,
            can_publish: true,
            can_publish_data: true,
            can_subscribe: true,
        },
        room_config: Some(RoomConfiguration {
            name: room.clone(),
            empty_timeout: 0,
            departure_timeout: 0,
            max_participants: 0,
            min_playout_delay: 0,
            max_playout_delay: 0,
            sync_streams: false,
            agents: vec![RoomAgentDispatch {
                agent_name: options
                    .agent_name
                    .clone()
                    .unwrap_or_else(|| "moshi-local-voice".into()),
                metadata,
                restart_policy: "JRP_ON_FAILURE".into(),
                deployment: String::new(),
                attributes: BTreeMap::new(),
            }],
            metadata: String::new(),
            tags: BTreeMap::new(),
        }),
        iss: connection.api_key.clone(),
        exp: now + 7_200,
        nbf: now,
        sub: identity.clone(),
        jti: None,
    };
    Ok(LocalLiveKitToken {
        url: connection.url.clone(),
        room,
        identity,
        token: sign(&claims, &connection.api_secret)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_sdk_2_19_1_golden_token() {
        let connection = LiveKitConnection {
            url: LOCAL_LIVEKIT_URL.into(),
            api_key: "test-key".into(),
            api_secret: "test-secret-that-is-long-enough-for-hs256".into(), // gitleaks:allow
        };
        let request = LocalLiveKitTokenRequest {
            discussion_id: "discussion/one".into(),
            voice: "serena".into(),
            recognition_terms: None,
            recognition_model: None,
            auto_correction: None,
        };
        let options = LocalTokenOptions {
            identity: Some("test-user".into()),
            ..Default::default()
        };
        let now = 1_700_000_000;
        let nonce = Uuid::parse_str("12345678-0000-4000-8000-000000000000").unwrap();
        let result = create_at(&request, &connection, &options, now, nonce).unwrap();
        const EXPECTED: &str = "eyJhbGciOiJIUzI1NiJ9.eyJuYW1lIjoiRUxPIHVzZXIiLCJ2aWRlbyI6eyJyb29tIjoibW9zaGktdm9pY2UtZGlzY3Vzc2lvbi1vbmUtMTIzNDU2NzgiLCJyb29tSm9pbiI6dHJ1ZSwiY2FuUHVibGlzaCI6dHJ1ZSwiY2FuUHVibGlzaERhdGEiOnRydWUsImNhblN1YnNjcmliZSI6dHJ1ZX0sInJvb21Db25maWciOnsibmFtZSI6Im1vc2hpLXZvaWNlLWRpc2N1c3Npb24tb25lLTEyMzQ1Njc4IiwiZW1wdHlUaW1lb3V0IjowLCJkZXBhcnR1cmVUaW1lb3V0IjowLCJtYXhQYXJ0aWNpcGFudHMiOjAsIm1pblBsYXlvdXREZWxheSI6MCwibWF4UGxheW91dERlbGF5IjowLCJzeW5jU3RyZWFtcyI6ZmFsc2UsImFnZW50cyI6W3siYWdlbnROYW1lIjoibW9zaGktbG9jYWwtdm9pY2UiLCJtZXRhZGF0YSI6IntcImRpc2N1c3Npb25JZFwiOlwiZGlzY3Vzc2lvbi9vbmVcIixcInZvaWNlXCI6XCJzZXJlbmFcIixcInJlY29nbml0aW9uVGVybXNcIjpcIlwiLFwiYXV0b0NvcnJlY3Rpb25cIjp0cnVlfSIsInJlc3RhcnRQb2xpY3kiOiJKUlBfT05fRkFJTFVSRSIsImRlcGxveW1lbnQiOiIiLCJhdHRyaWJ1dGVzIjp7fX1dLCJtZXRhZGF0YSI6IiIsInRhZ3MiOnt9fSwiaXNzIjoidGVzdC1rZXkiLCJleHAiOjE3MDAwMDcyMDAsIm5iZiI6MTcwMDAwMDAwMCwic3ViIjoidGVzdC11c2VyIn0.93xaXYNOLbDmwKA_4k16oFmC33qytFvLpDJbBorRm5w"; // gitleaks:allow
        assert_eq!(result.token, EXPECTED);
        let verified = verify(EXPECTED, "test-key", &connection.api_secret, now).unwrap();
        assert_eq!(verified.video.room, result.room);
        assert!(verify(EXPECTED, "test-key", "wrong", now).is_err());
        assert!(verify(EXPECTED, "wrong", &connection.api_secret, now).is_err());
        assert!(verify(EXPECTED, "test-key", &connection.api_secret, now - 1).is_err());
        assert!(verify(EXPECTED, "test-key", &connection.api_secret, now + 7_200).is_err());
    }
    #[test]
    fn local_calls_use_fresh_rooms_and_forward_selected_agent_options() {
        let connection = LiveKitConnection::managed();
        let options = LocalTokenOptions {
            agent_name: Some("moshi-local-voice-test".into()),
            language: Some("fr-FR".into()),
            ..Default::default()
        };
        let request = LocalLiveKitTokenRequest {
            discussion_id: " discussion/terms ".into(),
            voice: "custom_0123456789abcdef".into(),
            recognition_terms: Some(format!("  {}  ", "é".repeat(300))),
            recognition_model: Some("organisation/model".into()),
            auto_correction: Some(false),
        };
        let first = create_local_livekit_token(&request, &connection, &options).unwrap();
        let next = create_local_livekit_token(&request, &connection, &options).unwrap();
        assert!(first.room.starts_with("moshi-voice-discussion-terms-"));
        assert_ne!(first.room, next.room);
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        let claims = verify(
            &first.token,
            &connection.api_key,
            &connection.api_secret,
            now,
        )
        .unwrap();
        let agent = &claims.room_config.as_ref().unwrap().agents[0];
        assert_eq!(agent.agent_name, "moshi-local-voice-test");
        let metadata: serde_json::Value = serde_json::from_str(&agent.metadata).unwrap();
        assert_eq!(
            metadata,
            serde_json::json!({
                "discussionId": "discussion/terms", "voice": "custom_0123456789abcdef",
                "recognitionTerms": "é".repeat(240), "recognitionModel": "organisation/model",
                "autoCorrection": false, "language": "fr-FR",
            })
        );
        let mut claims = claims;
        claims.jti = Some("test-jti".into());
        claims.metadata = Some("participant metadata".into());
        let token = sign(&claims, &connection.api_secret).unwrap();
        assert_eq!(
            verify(&token, &connection.api_key, &connection.api_secret, now).unwrap(),
            claims
        );

        let mut invalid = request;
        invalid.recognition_model = Some("not-a-repo".into());
        assert!(create_local_livekit_token(&invalid, &connection, &options).is_err());
        invalid.recognition_model = None;
        invalid.voice.clear();
        assert!(create_local_livekit_token(&invalid, &connection, &options).is_err());
    }
}

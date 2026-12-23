use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::connectors::Provider;

/// Host adapter for native Discord HTTP interactions. The key is the application's
/// 32-byte public key. Implementations should use their platform Ed25519 provider.
pub trait DiscordSignatureVerifier: Send + Sync {
    fn verify(&self, key: &[u8; 32], message: &[u8], signature: &[u8; 64]) -> bool;
}

/// Host adapter for encrypted Feishu/Lark event envelopes. The host decrypts
/// the provider's base64 IV+ciphertext using AES-256-CBC with SHA-256(key).
pub trait LarkEventDecryptor: Send + Sync {
    fn decrypt(&self, key: &str, encrypted: &str) -> Option<Value>;
}

pub(crate) struct VerifiedRequest {
    pub timestamp: Option<u64>,
    pub payload: Value,
}

pub(crate) enum VerificationError {
    Unauthorized,
    InvalidPayload,
}

pub(crate) enum WebhookSecret<'a> {
    Credential(&'a str),
    LegacyHash {
        hash: &'a str,
        path_secret: Option<&'a str>,
    },
}

pub(crate) fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    Some(value)
}

fn signature_matches(candidate: Option<&str>, key: &[u8], message: &[&[u8]]) -> bool {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts any key size");
    for part in message {
        mac.update(part);
    }
    let expected: [u8; 32] = mac.finalize().into_bytes().into();
    let mut supplied = [0; 32];
    let valid = candidate.is_some_and(|hex| hex::decode_to_slice(hex, &mut supplied).is_ok());
    bool::from(expected.ct_eq(&supplied)) & valid
}

fn token_matches(candidate: Option<&str>, expected: &[u8]) -> bool {
    let digest: [u8; 32] = Sha256::digest(candidate.unwrap_or_default()).into();
    let expected: [u8; 32] = Sha256::digest(expected).into();
    bool::from(expected.ct_eq(&digest)) & candidate.is_some()
}

pub(crate) fn verify_lark(
    headers: &HeaderMap,
    body: &[u8],
    encrypt_key: Option<&str>,
    verification_token: Option<&str>,
    now_ms: u64,
    decryptor: Option<&dyn LarkEventDecryptor>,
) -> Result<VerifiedRequest, VerificationError> {
    use VerificationError::{InvalidPayload, Unauthorized};
    let signed_at = if headers.contains_key("x-lark-signature") {
        let key = encrypt_key
            .filter(|key| !key.is_empty())
            .ok_or(Unauthorized)?;
        let (raw, at) = timestamp(
            header(headers, "x-lark-request-timestamp"),
            now_ms / 1000,
            300,
        )
        .ok_or(Unauthorized)?;
        let nonce = header(headers, "x-lark-request-nonce")
            .filter(|nonce| !nonce.is_empty())
            .ok_or(Unauthorized)?;
        let mut hash = Sha256::new();
        for part in [raw.as_bytes(), nonce.as_bytes(), key.as_bytes(), body] {
            hash.update(part);
        }
        let expected: [u8; 32] = hash.finalize().into();
        let supplied = header(headers, "x-lark-signature").and_then(decode_hex::<32>);
        if !(bool::from(expected.ct_eq(&supplied.unwrap_or_default())) & supplied.is_some()) {
            return Err(Unauthorized);
        }
        Some(at)
    } else {
        None
    };

    let mut payload: Value = serde_json::from_slice(body).map_err(|_| InvalidPayload)?;
    if let Some(encrypted) = payload["encrypt"].as_str() {
        // Lark can omit the signature on the initial challenge only.
        payload = encrypt_key
            .zip(decryptor)
            .and_then(|(key, decryptor)| decryptor.decrypt(key, encrypted))
            .ok_or(Unauthorized)?;
    }
    if !payload.is_object() {
        return Err(if signed_at.is_some() {
            InvalidPayload
        } else {
            Unauthorized
        });
    }
    if signed_at.is_none() {
        if encrypt_key.is_some() && payload["type"] != "url_verification" {
            return Err(Unauthorized);
        }
        let key = verification_token
            .filter(|key| !key.is_empty())
            .ok_or(Unauthorized)?;
        let supplied = payload["header"]["token"]
            .as_str()
            .or_else(|| payload["token"].as_str());
        if !token_matches(supplied, key.as_bytes()) {
            return Err(Unauthorized);
        }
    }
    // Tokens appear in both v1 and v2 envelopes. Keep them out of the durable inbox.
    if let Some(object) = payload.as_object_mut() {
        object.remove("token");
        if let Some(header) = object.get_mut("header").and_then(Value::as_object_mut) {
            header.remove("token");
        }
    }
    Ok(VerifiedRequest {
        timestamp: signed_at,
        payload,
    })
}

fn legacy_token_matches(headers: &HeaderMap, path_secret: Option<&str>, hash: &str) -> bool {
    let bearer = header(headers, "authorization").and_then(|value| {
        let (scheme, token) = value.split_once(char::is_whitespace)?;
        let token = token.trim();
        (scheme.eq_ignore_ascii_case("bearer") && !token.chars().any(char::is_whitespace))
            .then_some(token)
    });
    let candidate = bearer
        .or_else(|| header(headers, "x-moshi-webhook-secret"))
        .or_else(|| header(headers, "x-gitlab-token"))
        .or(path_secret)
        .filter(|token| token.len() <= 200)
        .map(str::trim)
        .filter(|token| !token.is_empty());
    let digest: [u8; 32] = Sha256::digest(candidate.unwrap_or_default()).into();
    let expected = decode_hex::<32>(hash);
    bool::from(expected.unwrap_or_default().ct_eq(&digest))
        & expected.is_some()
        & candidate.is_some()
}

fn timestamp(raw: Option<&str>, now: u64, window: u64) -> Option<(&str, u64)> {
    let raw = raw?;
    let at: u64 = raw.parse().ok()?;
    (now.abs_diff(at) <= window).then_some((raw, at))
}

fn decode_hex<const N: usize>(text: &str) -> Option<[u8; N]> {
    let mut bytes = [0; N];
    hex::decode_to_slice(text, &mut bytes).ok()?;
    Some(bytes)
}

pub(crate) fn verify(
    provider: Provider,
    headers: &HeaderMap,
    body: &[u8],
    secret: WebhookSecret<'_>,
    now_ms: u64,
    discord: Option<&dyn DiscordSignatureVerifier>,
) -> Result<VerifiedRequest, VerificationError> {
    use VerificationError::{InvalidPayload, Unauthorized};
    let (secret, legacy) = match secret {
        WebhookSecret::Credential(secret) if !secret.is_empty() => (secret, None),
        WebhookSecret::LegacyHash { hash, path_secret } if provider == Provider::Generic => {
            ("", Some((hash, path_secret)))
        }
        _ => return Err(Unauthorized),
    };
    let key = secret.as_bytes();
    if provider == Provider::Lark {
        return if headers.contains_key("x-lark-signature") {
            verify_lark(headers, body, Some(secret), None, now_ms, None)
        } else {
            verify_lark(headers, body, None, Some(secret), now_ms, None)
        };
    }
    let now = now_ms / 1000;
    let mut signed_at = None;
    let prefixed =
        |name, prefix| header(headers, name).and_then(|value| value.strip_prefix(prefix));
    let authenticated = match provider {
        Provider::Github => {
            signature_matches(prefixed("x-hub-signature-256", "sha256="), key, &[body])
        }
        Provider::Gitlab => token_matches(header(headers, "x-gitlab-token"), key),
        Provider::Telegram => {
            token_matches(header(headers, "x-telegram-bot-api-secret-token"), key)
        }
        Provider::Jira | Provider::Lark => false,
        Provider::Linear => signature_matches(header(headers, "linear-signature"), key, &[body]),
        Provider::Slack => {
            let (raw, at) = timestamp(header(headers, "x-slack-request-timestamp"), now, 300)
                .ok_or(Unauthorized)?;
            signed_at = Some(at);
            signature_matches(
                prefixed("x-slack-signature", "v0="),
                key,
                &[b"v0:", raw.as_bytes(), b":", body],
            )
        }
        Provider::Discord => {
            let (raw, at) = timestamp(header(headers, "x-signature-timestamp"), now, 300)
                .ok_or(Unauthorized)?;
            signed_at = Some(at);
            if let Some(verifier) = discord {
                let signature = header(headers, "x-signature-ed25519")
                    .and_then(decode_hex)
                    .ok_or(Unauthorized)?;
                let public_key = decode_hex(secret).ok_or(Unauthorized)?;
                let mut message = Vec::with_capacity(raw.len() + body.len());
                message.extend_from_slice(raw.as_bytes());
                message.extend_from_slice(body);
                verifier.verify(&public_key, &message, &signature)
            } else {
                false
            }
        }
        Provider::Generic => {
            if let Some((hash, path_secret)) = legacy {
                legacy_token_matches(headers, path_secret, hash)
            } else if headers.contains_key("x-webhook-timestamp") {
                let (raw, at) = timestamp(header(headers, "x-webhook-timestamp"), now, 300)
                    .ok_or(Unauthorized)?;
                signed_at = Some(at);
                signature_matches(
                    prefixed("x-webhook-signature", "sha256="),
                    key,
                    &[raw.as_bytes(), b".", body],
                )
            } else {
                signature_matches(prefixed("x-webhook-signature", "sha256="), key, &[body])
            }
        }
    };
    if !authenticated {
        return Err(Unauthorized);
    }

    let content_type = header(headers, "content-type").unwrap_or_default();
    let payload = if provider == Provider::Slack
        && content_type.starts_with("application/x-www-form-urlencoded")
    {
        let form = url::form_urlencoded::parse(body)
            .find(|(name, _)| name == "payload")
            .ok_or(InvalidPayload)?;
        serde_json::from_str(&form.1).map_err(|_| InvalidPayload)?
    } else {
        match serde_json::from_slice::<Value>(body) {
            Ok(value) => value,
            Err(_)
                if provider == Provider::Generic
                    && !content_type.starts_with("application/json") =>
            {
                json!(std::str::from_utf8(body).map_err(|_| InvalidPayload)?)
            }
            Err(_) => return Err(InvalidPayload),
        }
    };
    if provider == Provider::Linear {
        let at = payload["webhookTimestamp"].as_u64().ok_or(Unauthorized)?;
        if now_ms.abs_diff(at) > 60_000 {
            return Err(Unauthorized);
        }
        signed_at = Some(at);
    }
    if provider == Provider::Telegram && payload["update_id"].as_u64().is_none() {
        return Err(InvalidPayload);
    }
    Ok(VerifiedRequest {
        timestamp: signed_at,
        payload,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lark_verifies_raw_body_timestamp_and_nonce_and_redacts_tokens() {
        let body =
            br#"{"header":{"event_type":"im.message.receive_v1","token":"redact"},"event":{}}"#;
        let now = 1_700_000_000_000;
        let mut headers = HeaderMap::new();
        headers.insert("x-lark-request-timestamp", "1700000000".parse().unwrap());
        headers.insert("x-lark-request-nonce", "fixture-nonce".parse().unwrap());
        let signature =
            Sha256::digest([b"1700000000fixture-noncefixture-key".as_slice(), body].concat());
        headers.insert("x-lark-signature", hex::encode(signature).parse().unwrap());
        let verified = verify_lark(&headers, body, Some("fixture-key"), None, now, None)
            .ok()
            .unwrap();
        assert_eq!(verified.timestamp, Some(1_700_000_000));
        assert!(verified.payload["header"].get("token").is_none());
        assert!(verify_lark(&headers, b"{}", Some("fixture-key"), None, now, None).is_err());
        assert!(
            verify_lark(
                &headers,
                body,
                Some("fixture-key"),
                None,
                now + 301_000,
                None
            )
            .is_err()
        );
        headers.append("x-lark-signature", hex::encode(signature).parse().unwrap());
        assert!(verify_lark(&headers, body, Some("fixture-key"), None, now, None).is_err());

        let body = br#"{"type":"url_verification","token":"verify","challenge":"value"}"#;
        let challenge = verify_lark(
            &HeaderMap::new(),
            body,
            Some("fixture-key"),
            Some("verify"),
            now,
            None,
        )
        .ok()
        .unwrap();
        assert_eq!(challenge.payload["challenge"], "value");
        assert!(challenge.payload.get("token").is_none());
        assert!(
            verify_lark(
                &HeaderMap::new(),
                body,
                Some("fixture-key"),
                Some("incorrect"),
                now,
                None
            )
            .is_err()
        );
        let event = br#"{"header":{"token":"verify"},"event":{}}"#;
        assert!(
            verify_lark(
                &HeaderMap::new(),
                event,
                Some("fixture-key"),
                Some("verify"),
                now,
                None
            )
            .is_err()
        );
    }

    #[test]
    fn telegram_secret_header_requires_an_exact_single_match() {
        let mut headers = HeaderMap::new();
        let check = |headers: &HeaderMap| {
            verify(
                Provider::Telegram,
                headers,
                br#"{"update_id":42}"#,
                WebhookSecret::Credential("bot_secret"),
                0,
                None,
            )
        };
        assert!(check(&headers).is_err());
        headers.insert(
            "x-telegram-bot-api-secret-token",
            "incorrect".parse().unwrap(),
        );
        assert!(check(&headers).is_err());
        headers.insert(
            "x-telegram-bot-api-secret-token",
            "bot_secret".parse().unwrap(),
        );
        assert_eq!(check(&headers).ok().unwrap().payload["update_id"], 42);
        headers.append(
            "x-telegram-bot-api-secret-token",
            "incorrect".parse().unwrap(),
        );
        assert!(check(&headers).is_err());
    }
}

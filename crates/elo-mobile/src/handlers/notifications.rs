use elo_protocol::error::{CoreError, CoreResult};
use serde_json::Value;

const DEFAULT_BUNDLES: &[&str] = &[
    "com.misterraindrop.moshi.ios",
    "com.misterraindrop.moshi.ios.dev",
    "com.misterraindrop.moshi.ios.dev2",
    "com.misterraindrop.moshi.ios.dev3",
];

#[derive(Clone, Default)]
pub struct ApnsAllowlist {
    prefixes: Vec<String>,
}

impl ApnsAllowlist {
    pub fn new(prefixes: impl IntoIterator<Item = String>) -> CoreResult<Self> {
        let prefixes: Vec<_> = prefixes.into_iter().collect();
        if prefixes.iter().any(|prefix| !valid_bundle(prefix)) {
            return Err(CoreError::invalid_argument("invalid APNs bundle prefix"));
        }
        Ok(Self { prefixes })
    }

    pub fn allows(&self, bundle: &str) -> bool {
        DEFAULT_BUNDLES.contains(&bundle)
            || (valid_bundle(bundle)
                && self.prefixes.iter().any(|prefix| {
                    bundle == prefix
                        || bundle
                            .strip_prefix(prefix)
                            .is_some_and(|suffix| suffix.starts_with('.'))
                }))
    }

    pub(crate) fn validate_registration(&self, body: &Value) -> CoreResult<()> {
        let valid = body["bundle"]
            .as_str()
            .is_some_and(|bundle| self.allows(bundle))
            && body["token"].as_str().is_some_and(|token| {
                (32..=512).contains(&token.len())
                    && token.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
            && body["sandbox"].is_boolean()
            && match body["kind"].as_str() {
                Some("activity" | "alert") => ["hostID", "sessionID"].iter().all(|field| {
                    body[*field]
                        .as_str()
                        .is_some_and(|id| crate::auth::valid_text(id, 256))
                }),
                Some("bot_needs_you") => ["hostID", "sessionID"]
                    .iter()
                    .all(|field| body.get(*field).is_none_or(Value::is_string)),
                _ => false,
            };
        valid
            .then_some(())
            .ok_or_else(|| CoreError::invalid_argument("invalid APNs registration"))
    }
}

fn valid_bundle(value: &str) -> bool {
    (3..=255).contains(&value.len())
        && value.contains('.')
        && value.split('.').all(|component| {
            !component.is_empty()
                && component
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use elo_mobile::auth::{
    AuthService, DEVICE_LIFETIME_MS, PAIR_LIFETIME_MS, PermissionScope, token_hash,
};
use elo_mobile::persistence::DeviceStore;
use elo_mobile::protocol::PairRequest;
use serde_json::json;
use url::Url;

#[test]
fn pairing_expiry_legacy_import_and_durable_revocation() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("devices.sqlite");
    let now = Arc::new(AtomicI64::new(1_700_000_000_000));
    let current = || now.load(Ordering::Relaxed);
    let store = Arc::new(DeviceStore::open(&database).unwrap());
    let auth = AuthService::with_clock(store.clone(), None, {
        let now = now.clone();
        move || now.load(Ordering::Relaxed)
    });
    let issue_pairing = || {
        let url = Url::parse("https://mac.example.ts.net:3456").unwrap();
        let invitation = Url::parse(
            &auth
                .create_pairing(&url, &"a".repeat(64), PermissionScope::FullControl)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            invitation
                .query_pairs()
                .find(|(key, _)| key == "url")
                .unwrap()
                .1,
            "https://mac.example.ts.net:3456"
        );
        invitation
            .query_pairs()
            .find(|(key, _)| key == "code")
            .unwrap()
            .1
            .into_owned()
    };
    let code = issue_pairing();
    now.fetch_add(PAIR_LIFETIME_MS, Ordering::Relaxed);
    assert!(
        auth.redeem(
            PairRequest {
                code,
                name: "Phone".to_owned()
            },
            "Mac",
            None
        )
        .is_err()
    );
    let fresh = auth
        .redeem(
            PairRequest {
                code: issue_pairing(),
                name: "Phone".to_owned(),
            },
            "Mac",
            None,
        )
        .unwrap();
    assert_eq!(
        fresh.expires_at,
        (current() + DEVICE_LIFETIME_MS) as f64 / 1000.0
    );
    now.fetch_add(DEVICE_LIFETIME_MS, Ordering::Relaxed);
    assert!(auth.authenticate(&fresh.token, None).is_err());

    let legacy_token = "legacy-token";
    let path = folder.path().join("devices.json");
    std::fs::write(path, serde_json::to_vec(&json!([
        {"id":"full","name":"Legacy","hash":hex::encode(token_hash(legacy_token)),"expiresAt":current()+1000},
        {"id":"scoped","name":"Scoped","hash":hex::encode(token_hash("scoped-token")),"expiresAt":current()+1000,
         "accessMode":"read-only","restrictProjects":true,"allowedProjectIds":["repo"]}
    ])).unwrap()).unwrap();
    assert_eq!(store.import_legacy(folder.path()).unwrap(), 2);
    assert_eq!(
        auth.authenticate(legacy_token, None).unwrap().scope,
        PermissionScope::FullControl
    );
    assert_eq!(
        auth.authenticate("scoped-token", None).unwrap().scope,
        PermissionScope::ProjectReadOnly(vec!["repo".to_owned()])
    );
    // A second connection can revoke or narrow a scope inside the cache TTL.
    let old = auth.authenticate(legacy_token, None).unwrap();
    let other = rusqlite::Connection::open(&database).unwrap();
    other
        .execute(
            "UPDATE mobile_devices SET scope=?1 WHERE id='full'",
            [r#""read-only""#],
        )
        .unwrap();
    assert!(!auth.is_active(&old));
    assert_eq!(
        auth.authenticate(legacy_token, None).unwrap().scope,
        PermissionScope::ReadOnly
    );
    other
        .execute("UPDATE mobile_devices SET revoked=1 WHERE id='full'", [])
        .unwrap();
    assert!(auth.authenticate(legacy_token, None).is_err());
    other
        .execute("UPDATE mobile_devices SET revoked=0 WHERE id='full'", [])
        .unwrap();
    assert_eq!(auth.revoke(Some("full")).unwrap(), 1);
    let reopened = Arc::new(DeviceStore::open(&database).unwrap());
    assert_eq!(reopened.import_legacy(folder.path()).unwrap(), 0);
    let auth = AuthService::with_clock(reopened, None, move || now.load(Ordering::Relaxed));
    assert!(auth.authenticate(legacy_token, None).is_err());
    assert!(auth.authenticate("scoped-token", Some("scoped")).is_err());
    assert!(auth.authenticate("scoped-token", None).is_ok());
}

#[test]
fn relay_pairing_keeps_relay_and_bearer_credentials_separate() {
    use elo_mobile::auth::RelayPairingEndpoint;
    use sha2::{Digest, Sha256};

    let public_key = [7u8; 32];
    let identity = hex::encode(Sha256::digest(public_key));
    let store = Arc::new(DeviceStore::in_memory().unwrap());
    let auth = AuthService::with_clock(store, Some(identity.clone()), || 1_700_000_000_000);
    let relay = RelayPairingEndpoint {
        url: Url::parse("wss://relay.example.test/v1/connect").unwrap(),
        server_id: "moshi-mac".to_owned(),
        public_key,
        fingerprint: Some("b".repeat(64)),
    };
    let url = Url::parse(
        &auth
            .create_relay_pairing(&relay, PermissionScope::ReadOnly)
            .unwrap(),
    )
    .unwrap();
    let fields: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(fields["v"], "2");
    assert_eq!(fields["id"], relay.server_id);
    assert_eq!(fields["relay"], relay.url.as_str());
    assert_eq!(fields["rf"], "b".repeat(64));
    let pair = || PairRequest {
        code: fields["code"].clone(),
        name: "Phone".to_owned(),
    };
    assert!(auth.redeem(pair(), "Mac", None).is_err());
    assert!(auth.redeem(pair(), "Mac", Some("wrong-owner")).is_err());
    let response = auth.redeem(pair(), "Mac", Some("pairing")).unwrap();
    assert_eq!(response.mac_fingerprint.as_deref(), Some(identity.as_str()));
    assert_ne!(
        response.relay_access_token.as_deref(),
        Some(response.token.as_str())
    );
    assert!(
        auth.authenticate(
            &response.relay_access_token.unwrap(),
            Some(&response.device_id)
        )
        .is_err()
    );
    assert!(
        auth.authenticate(&response.token, Some("wrong-owner"))
            .is_err()
    );
    assert!(auth.authenticate(&response.token, None).is_ok());
    let authorized = auth
        .authenticate(&response.token, Some(&response.device_id))
        .unwrap();
    assert_eq!(authorized.scope, PermissionScope::ReadOnly);
}

use super::*;
use crate::store::{encode, private_dir};
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};
use std::{fs, os::unix::fs::PermissionsExt};

const GOLDEN: &[u8] = include_bytes!("golden.json");

#[test]
fn typescript_v1_golden_bytes_and_node_ed25519_signature() {
    // buildDeviceRosterSigningInput from src/shared/uplink/roster.ts, then
    // node:crypto createHash("sha256") and sign(null, bytes, ed25519Key).
    let signed: SignedRoster = serde_json::from_slice(GOLDEN).unwrap();
    let bytes = signed.roster.signing_input().unwrap();
    assert_eq!(bytes.len(), 734);
    assert_eq!(
        hex::encode(Sha256::digest(&bytes)),
        "0b7db4a7de382beebfe31e60c3845f3c305fd4dc6952f2455201c06cc03494af"
    );
    let anchor = Anchor::from_parts("space", Some(&signed.owner_pub), Some(1))
        .unwrap()
        .unwrap();
    signed.verify(&anchor).unwrap();
}

#[test]
fn unknown_fields_at_every_level_do_not_change_the_signature() {
    let mut value: Value = serde_json::from_slice(GOLDEN).unwrap();
    value["future"] = json!({"a":true});
    value["roster"]["revision_hint"] = json!(42);
    value["roster"]["devices"][0]["push"] = json!(["hint"]);
    value["roster"]["hosts"][0]["new_capability"] = json!(true);
    let signed: SignedRoster = serde_json::from_value(value).unwrap();
    let anchor = Anchor::from_parts("space", Some(&signed.owner_pub), Some(1))
        .unwrap()
        .unwrap();
    signed.verify(&anchor).unwrap();
}

struct Fixture {
    _home: tempfile::TempDir,
    store: Store,
    cfg: HostConfig,
    owner: Ed25519KeyPair,
}

fn public(key: &Ed25519KeyPair) -> String {
    STANDARD.encode(key.public_key().as_ref())
}

fn device(key: &str, grant: &str) -> Value {
    json!({"client_id":grant, "grant_id":grant, "name":"Mac", "client_pub":key,
           "device_type":"macos", "allowed_targets":["ssh", "core"], "mobile_scope":"full-control"})
}

fn ssh_key(b: u8) -> String {
    let mut wire = b"\0\0\0\x0bssh-ed25519\0\0\0\x20".to_vec();
    wire.extend_from_slice(&[b; 32]);
    format!("ssh-ed25519 {}", STANDARD.encode(wire))
}

fn payload(version: u64, devices: Value) -> Value {
    json!({"v":1, "space_id":"space", "version":version, "root_epoch":1,
           "issued_at":"2026-12-17T08:00:00Z", "devices":devices, "hosts":[]})
}

fn sign(owner: &Ed25519KeyPair, payload: Value) -> Value {
    let roster: Roster = serde_json::from_value(payload.clone()).unwrap();
    let signature = owner.sign(&roster.signing_input().unwrap());
    json!({"roster":payload, "owner_pub":public(owner), "signature":STANDARD.encode(signature.as_ref())})
}

impl Fixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let store = Store(home.path().join(".config/elo-uplink"));
        private_dir(&store.0).unwrap();
        store.ensure_credentials().unwrap();
        let owner = Ed25519KeyPair::from_seed_unchecked(&[42; 32]).unwrap();
        let cfg = json!({"owner_pub":public(&owner), "root_epoch":1,
            "space_id":"space","host_id":"host_1","ssh_loopback_port":22,
            "relay_url":"http://127.0.0.1:8090"});
        atomic(&store.path("config.json"), cfg.to_string().as_bytes()).unwrap();
        let cfg = store.config().unwrap();
        Self {
            _home: home,
            store,
            cfg,
            owner,
        }
    }

    fn signed(&self, version: u64, devices: Value) -> Vec<u8> {
        serde_json::to_vec(&sign(&self.owner, payload(version, devices))).unwrap()
    }

    fn load(&self) -> Policy {
        let mut policy = Policy::default();
        policy.reload(&self.store, &self.cfg).unwrap();
        policy
    }
}

#[tokio::test]
async fn restart_verifies_cache_and_rejects_replay_forgery_and_wrong_anchor() {
    let f = Fixture::new();
    let _lock = f.store.lock().await.unwrap();
    let client = encode(&[1; 32]);
    let path = f.store.path("roster.json");
    let mut good = sign(&f.owner, payload(4, json!([device(&client, "grant")])));
    good["extension"] = json!(true);
    let bytes = serde_json::to_vec(&good).unwrap();
    f.load().update(&f.store, &f.cfg, &bytes).unwrap();
    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    let mut policy = f.load();
    let live = policy.subscribe_ssh(&client, "host_1").unwrap();
    // A second valid signature for the same version cannot change the policy.
    policy
        .update(&f.store, &f.cfg, &f.signed(4, json!([])))
        .unwrap();
    let other = Ed25519KeyPair::from_seed_unchecked(&[99; 32]).unwrap();
    let mut forged = sign(&other, payload(5, json!([])));
    let wrong_owner = forged.clone();
    forged["owner_pub"] = json!(public(&f.owner));
    let mut altered = good.clone();
    altered["roster"]["devices"][0]["allowed_targets"] = json!(["core"]);
    let mut invalid = vec![
        forged,
        wrong_owner,
        altered.clone(),
        sign(&f.owner, payload(3, json!([]))),
    ];
    for (field, bad) in [
        ("v", json!(2)),
        ("root_epoch", json!(2)),
        ("space_id", json!("wrong")),
    ] {
        let mut roster = payload(5, json!([]));
        roster[field] = bad;
        invalid.push(sign(&f.owner, roster));
    }
    for value in invalid {
        assert!(
            policy
                .update(&f.store, &f.cfg, value.to_string().as_bytes())
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(!live.has_changed().unwrap());
    }
    atomic(&path, altered.to_string().as_bytes()).unwrap();
    let mut empty = Policy::default();
    assert!(empty.reload(&f.store, &f.cfg).is_err());
    assert!(empty.subscribe_ssh(&client, "host_1").is_none());
}

#[tokio::test]
async fn only_eligible_mac_keys_replace_bootstrap_and_revoke_without_touching_user_lines() {
    let f = Fixture::new();
    let _lock = f.store.lock().await.unwrap();
    let mut policy = f.load();
    let dir = f.store.home().unwrap().join(".ssh");
    fs::create_dir(&dir).unwrap();
    let path = dir.join("authorized_keys");
    let keep = b"# user \xff\r\nssh-ed25519 USER personal\n# BEGIN elo-uplink-roster:other\nssh-ed25519 OTHER\n# END elo-uplink-roster:other\n";
    let mut before = keep.to_vec();
    before.extend_from_slice(format!("{} elo-uplink:space:abcdef012345\n", ssh_key(1)).as_bytes());
    fs::write(&path, before).unwrap();
    let mut devices: Vec<_> = (1..=7)
        .map(|n| {
            let mut d = device(&encode(&[n; 32]), &format!("grant_{n}"));
            d["ssh_pub"] = json!(format!("  {} comment  ", ssh_key(n)));
            d
        })
        .collect();
    devices[0]["host_scope"] = json!(["host_1"]);
    devices[1]["device_type"] = json!("ios");
    devices[1]["allowed_targets"] = json!(["core"]);
    devices[2]["device_type"] = json!("ios"); // Even with an SSH target.
    devices[3]["host_scope"] = json!(["elsewhere"]);
    devices[4]["allowed_targets"] = json!(["core"]);
    devices[5]["ssh_pub"] = json!(" ");
    devices[6]["ssh_pub"] = json!(format!("{}\n{}", ssh_key(7), ssh_key(8)));
    policy
        .update(&f.store, &f.cfg, &f.signed(1, json!(devices)))
        .unwrap();
    let expected = |keys: &str| {
        [
            keep.as_slice(),
            format!("# BEGIN elo-uplink-roster:space\n{keys}# END elo-uplink-roster:space\n")
                .as_bytes(),
        ]
        .concat()
    };
    assert_eq!(
        fs::read(&path).unwrap(),
        expected(&format!("{}\n", ssh_key(1)))
    );
    let lock = dir.join(".elo-uplink-ak.lock");
    for file in [&path, &lock] {
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
    // A busy keys file must not keep the revoked Noise grant live.
    let guard = crate::store::exclusive(&lock).unwrap();
    let live = policy.subscribe_ssh(&encode(&[1; 32]), "host_1").unwrap();
    devices.remove(0);
    policy
        .update(&f.store, &f.cfg, &f.signed(2, json!(devices)))
        .unwrap();
    assert!(live.has_changed().is_err());
    drop(guard);
    policy.flush_keys(&f.store);
    assert_eq!(fs::read(&path).unwrap(), expected(""));
}

#[tokio::test]
async fn grant_replacement_host_and_target_changes_cancel_only_affected_sessions() {
    let f = Fixture::new();
    let _lock = f.store.lock().await.unwrap();
    let mut policy = f.load();
    let key = encode(&[4; 32]);
    let other = encode(&[5; 32]);
    let mut grant = device(&key, "grant");
    let update = |policy: &mut Policy, version, d: &Value| {
        let bytes = f.signed(version, json!([d, device(&other, "grant")]));
        policy.update(&f.store, &f.cfg, &bytes).unwrap();
    };
    update(&mut policy, 1, &grant);
    let unaffected = policy.subscribe_ssh(&other, "host_1").unwrap();
    let old = policy.subscribe_ssh(&key, "host_1").unwrap();
    grant["grant_id"] = json!("new");
    update(&mut policy, 2, &grant);
    assert!(old.has_changed().is_err());
    let next = policy.subscribe_ssh(&key, "host_1").unwrap();
    grant["host_scope"] = json!(["host_2"]);
    update(&mut policy, 3, &grant);
    assert!(policy.subscribe_ssh(&key, "host_1").is_none());
    grant["host_scope"] = json!([]);
    update(&mut policy, 4, &grant);
    assert!(next.has_changed().is_err());
    let last = policy.subscribe_ssh(&key, "host_1").unwrap();
    grant["allowed_targets"] = json!(["core"]);
    grant["mobile_scope"] = json!("read-only");
    update(&mut policy, 5, &grant);
    assert!(last.has_changed().is_err());
    assert!(policy.subscribe_ssh(&key, "host_1").is_none());
    let access = &policy.clients[&key]["new"];
    assert!(access.allows("host_1", "core"));
    assert_eq!(access.mobile_scope, "read-only");
    assert!(!unaffected.has_changed().unwrap());
}

#[test]
fn core_revocation_tracks_each_grant_target_host_and_mobile_scope() {
    let f = Fixture::new();
    let mut policy = f.load();
    let key = encode(&[7; 32]);
    let mut primary = device(&key, "a");
    let mut other = device(&key, "b");
    other["mobile_scope"] = json!("read-only");
    let update = |policy: &mut Policy, v, devices| {
        policy
            .update(&f.store, &f.cfg, &f.signed(v, devices))
            .unwrap();
    };
    update(&mut policy, 1, json!([primary, other]));
    let ssh = policy.subscribe_ssh(&key, "host_1").unwrap();
    let (grant, core) = policy.subscribe_core(&key, "host_1").unwrap();
    assert_eq!(grant.grant_id, "a");
    assert_eq!(grant.mobile_scope, "full-control");
    primary["allowed_targets"] = json!(["ssh"]);
    update(&mut policy, 2, json!([primary, other]));
    assert!(core.has_changed().is_err());
    assert!(!ssh.has_changed().unwrap());

    // Another grant for the same key can only authorize a fresh connection.
    let (grant, core) = policy.subscribe_core(&key, "host_1").unwrap();
    assert_eq!(grant.grant_id, "b");
    assert_eq!(grant.mobile_scope, "read-only");
    other["host_scope"] = json!(["host_2"]);
    update(&mut policy, 3, json!([primary, other]));
    assert!(core.has_changed().is_err());
    assert!(policy.subscribe_core(&key, "host_1").is_none());
    other["host_scope"] = json!([]);
    update(&mut policy, 4, json!([primary, other]));
    let (_, core) = policy.subscribe_core(&key, "host_1").unwrap();
    other["mobile_scope"] = json!("terminal");
    update(&mut policy, 5, json!([primary, other]));
    assert!(core.has_changed().is_err());
    let (_, core) = policy.subscribe_core(&key, "host_1").unwrap();
    update(&mut policy, 6, json!([primary, other]));
    assert!(!core.has_changed().unwrap());
    update(&mut policy, 7, json!([primary]));
    assert!(core.has_changed().is_err());
    assert!(!ssh.has_changed().unwrap());
}

#[path = "live.rs"]
mod live;

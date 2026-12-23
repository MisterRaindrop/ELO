use super::*;
use std::{os::unix::fs::symlink, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream},
    sync::mpsc,
};

fn key(b: u8) -> String {
    let mut wire = b"\0\0\0\x0bssh-ed25519\0\0\0\x20".to_vec();
    wire.extend_from_slice(&[b; 32]);
    format!("ssh-ed25519 {}", STANDARD.encode(wire))
}

fn raw_ticket() -> Value {
    json!({
        "v":1, "space_id":"spc_123", "relay_url":"http://127.0.0.1:8090",
        "join_token":"a1".repeat(32), "attest_secret":URL_SAFE_NO_PAD.encode((0..32).collect::<Vec<u8>>()),
        "initial_client_pub":encode(&[252;32]), "initial_ssh_pub":format!("{} 测试🦊",key(1)),
        "auto_ssh_key":true,
    })
}

fn ticket() -> Ticket {
    Ticket::parse(raw_ticket().to_string().as_bytes()).unwrap()
}

fn ssh() -> Ssh {
    Ssh {
        user: "用户".to_owned(),
        port: 0x1234,
        keys: [key(42), key(13)].into(),
        hostname: "fixture".into(),
    }
}

#[test]
fn node_crypto_golden_vectors_and_normalized_host_keys() {
    let dir = tempfile::tempdir().unwrap();
    let write = |kind, k| {
        fs::write(
            dir.path().join(format!("ssh_host_{kind}_key.pub")),
            format!("{}   comment\n", key(k)),
        )
        .unwrap()
    };
    assert!(Ssh::probe("用户", Some(22), dir.path()).is_err());
    write("rsa", 13);
    assert_eq!(
        Ssh::probe("用户", Some(22), dir.path()).unwrap().keys.len(),
        1
    );
    write("ed25519", 42);
    write("ecdsa", 13);
    let ssh = Ssh::probe("用户", Some(0x1234), dir.path()).unwrap();
    assert_eq!(ssh.keys, [key(13), key(42)].into());
    let public = encode(&[251; 32]);
    let mut t = ticket();
    // Independent node:crypto createHmac("sha256", Buffer.from([0,...,31]))
    // with Buffer.byteLength UTF-8 lengths, u16/u32 writeUInt{16,32}BE.
    assert_eq!(
        t.token_hash(),
        "3490f80401886d12f3861ec190f5c16419b26345497a92bc4530e22f5d8b4295"
    );
    assert_eq!(
        t.mac(&public, &ssh),
        "e396fcf337f21f6581454b79f2ff4082c7cac1eed5d114a09e1462d5b986f2a2"
    );
    t.initial_ssh_pub = None;
    assert_eq!(
        t.mac(&public, &ssh),
        "c989d23ae9ca9a4ba24b97e63d462df4ba9758d3fd4492177e32f40a96c3aa8d"
    );
}

#[test]
fn strict_ticket_and_key_validation() {
    let mut raw = raw_ticket();
    raw["fingerprint"] = json!("Ab".repeat(32));
    raw["relay_url"] = json!("https://relay.example.com/");
    let encoded = URL_SAFE_NO_PAD.encode(raw.to_string());
    let t = Ticket::parse(format!("{encoded}\n").as_bytes()).unwrap();
    assert_eq!(t.relay_url, "https://relay.example.com");
    assert_eq!(t.fingerprint, Some("Ab".repeat(32)));
    assert_eq!(t.attest_secret, std::array::from_fn(|i| i as u8));
    assert!(Ticket::parse(format!("{encoded}=").as_bytes()).is_err());
    for (name, bad) in [
        ("v", json!(2)),
        ("space_id", json!("a:b")),
        ("join_token", json!("")),
        ("attest_secret", json!(URL_SAFE_NO_PAD.encode([1; 31]))),
        ("attest_secret", json!(STANDARD.encode([1; 32]))),
        (
            "initial_client_pub",
            json!(URL_SAFE_NO_PAD.encode([252; 32])),
        ),
        ("initial_client_pub", json!(STANDARD.encode([252; 33]))),
        ("fingerprint", json!("xz".repeat(32))),
        ("auto_ssh_key", json!("true")),
        ("relay_url", json!("http://relay.example.com")),
        ("initial_ssh_pub", json!(format!("{}\n{}", key(1), key(2)))),
        ("initial_ssh_pub", json!(format!("{}\r", key(1)))),
        (
            "initial_ssh_pub",
            json!(format!("command=\"false\" {}", key(1))),
        ),
        (
            "initial_ssh_pub",
            json!(key(1).replace("ssh-ed25519", "ssh-rsa")),
        ),
        ("initial_ssh_pub", json!("ssh-ed25519 AAAA")),
    ] {
        let mut invalid = raw.clone();
        invalid[name] = bad;
        assert!(
            Ticket::parse(invalid.to_string().as_bytes()).is_err(),
            "{name}"
        );
    }
    raw.as_object_mut().unwrap().remove("initial_ssh_pub");
    assert!(
        Ticket::parse(raw.to_string().as_bytes())
            .unwrap()
            .ssh_key()
            .is_none()
    );
}

#[test]
fn port_priority() {
    assert_eq!(port(Some(65535), Some("a b c 1234"), || panic!()), 65535);
    assert_eq!(port(None, Some("::1 345 ::1 2345"), || panic!()), 2345);
    assert_eq!(
        port(None, Some("a 1 b 0"), || Some(
            "foo bar\nPort 4444\nport 5555".into()
        )),
        4444
    );
    assert_eq!(port(None, None, || Some("port 65536".into())), 22);
}

#[test]
fn concurrent_authorized_keys_edits_are_scoped_and_preserve_bytes() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let dir = home.join(".ssh");
    let path = dir.join("authorized_keys");
    fs::create_dir(&dir).unwrap();
    let mut other = b"# personal \xff\r\n".to_vec();
    other.extend_from_slice(format!(
        "restrict {} elo-uplink:space:1234567890ab\n{} note elo-uplink:space:1234567890ab\n{} personal",
        key(2),key(3),key(4)
    ).as_bytes());
    fs::write(&path, &other).unwrap();
    let before = fs::File::open(&path).unwrap();
    let client = encode(&[99; 32]);
    let add = |space: &str, k| authorized_keys(home, space, Some((&key(k), &client))).unwrap();
    std::thread::scope(|scope| {
        for space in ["space", "space2", "space3", "space", "space2"] {
            scope.spawn(move || add(space, 5));
        }
    });
    let mut snapshot = Vec::new();
    std::io::Read::read_to_end(&mut &before, &mut snapshot).unwrap();
    assert_eq!(snapshot, other);
    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    assert!(dir.join(".elo-uplink-ak.lock").exists());
    let text = fs::read(&path).unwrap();
    let tail = String::from_utf8_lossy(&text[other.len()..]);
    assert_eq!(tail.trim().lines().count(), 3);
    assert_eq!(tail.matches("elo-uplink:space:").count(), 1);
    assert!(tail.contains(&hex::encode(Sha256::digest([99; 32]))[..12]));
    add("space", 6);
    let rotated = fs::read(&path).unwrap();
    add("space", 6);
    assert_eq!(fs::read(&path).unwrap(), rotated);
    assert_eq!(authorized_keys(home, "space", None).unwrap(), 1);
    assert_eq!(authorized_keys(home, "space", None).unwrap(), 0);
    assert_eq!(authorized_keys(home, "space2", None).unwrap(), 1);
    assert_eq!(authorized_keys(home, "space3", None).unwrap(), 1);
    other.push(b'\n');
    assert_eq!(fs::read(&path).unwrap(), other);
    let saved = dir.join("saved");
    fs::rename(&path, &saved).unwrap();
    symlink(&saved, &path).unwrap();
    assert!(authorized_keys(home, "space", Some((&key(1), &client))).is_err());
    assert_eq!(fs::read(&saved).unwrap(), other);
}

async fn request(io: DuplexStream, store: &Store, status: u16, id: &str) -> Value {
    let mut stream = BufReader::new(io);
    let mut line = String::new();
    stream.read_line(&mut line).await.unwrap();
    assert_eq!(line, "POST /api/v2/hosts/register HTTP/1.1\r\n");
    let mut len = 0;
    loop {
        line.clear();
        assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if let Some(s) = line.to_ascii_lowercase().strip_prefix("content-length: ") {
            len = s.trim().parse().unwrap();
        }
    }
    let mut buf = vec![0; len];
    stream.read_exact(&mut buf).await.unwrap();
    let body: Value = serde_json::from_slice(&buf).unwrap();
    // This is checked before the HTTP response, not only after registration.
    assert!(crate::store::exclusive(&store.path(".up.lock")).is_err());
    // Wait briefly in case a sibling test thread's fork() has not exec()'d yet on macOS;
    // if register() still held `.lock` across the HTTP call, this would deadlock and time out.
    let lock = timeout(Duration::from_secs(1), store.lock())
        .await
        .expect("register must not hold .lock during relay HTTP request")
        .unwrap();
    let tx: Value = json_file(&store.path("up_tx.json")).unwrap();
    assert_eq!(tx["stage"], "prepared");
    assert_eq!(tx["token_hash"], body["meta"]["attest_token_hash"]);
    assert_eq!(tx.as_object().unwrap().len(), 6);
    assert!(
        !tx.to_string()
            .contains(body["join_token"].as_str().unwrap())
    );
    drop(lock);
    let response = json!({"host_id":id,"space_id":body["space_id"]}).to_string();
    stream
        .write_all(
            format!(
                "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\n\r\n{response}",
                response.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    body
}

async fn register(
    store: &Store,
    t: &Ticket,
    force: bool,
    replies: &[(u16, &str)],
) -> (Result<HostConfig>, Vec<Value>) {
    let options = UpArgs {
        force_reset: force,
        ..Default::default()
    };
    let (result, bodies) = register_with_options(store, t, &options, replies).await;
    for body in &bodies {
        assert_eq!(body["meta"]["capabilities"], json!(["ssh"]));
    }
    (result, bodies)
}

async fn register_with_options(
    store: &Store,
    t: &Ticket,
    options: &UpArgs,
    replies: &[(u16, &str)],
) -> (Result<HostConfig>, Vec<Value>) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let manager = RemoteServiceManager::new(store.clone()).unwrap();
    let _up = store.up_lock().await.unwrap();
    let register = t.register(
        store,
        &manager,
        || Ok(ssh()),
        None,
        options,
        |cfg| {
            let mut relay = cfg.relay()?;
            relay.mock = Some(tx);
            Ok(relay)
        },
    );
    let server = async {
        let ssh = ssh();
        let mut bodies = Vec::new();
        for (status, id) in replies {
            let body = request(rx.recv().await.unwrap(), store, *status, id).await;
            let meta = &body["meta"];
            assert_eq!(
                meta["attest_mac"],
                t.mac(body["noise_pub_key"].as_str().unwrap(), &ssh)
            );
            assert_eq!(meta["ssh_host_keys"], json!([key(13), key(42)]));
            assert_eq!(meta["ssh_loopback_port"], ssh.port);
            assert_eq!(
                meta["auto_ssh_key_applied"],
                t.ssh_key().is_some()
                    && t.owner_pub.is_none()
                    && store.config().unwrap().owner_pub.is_none()
            );
            assert!(
                !body
                    .to_string()
                    .contains(&URL_SAFE_NO_PAD.encode(t.attest_secret))
            );
            bodies.push(body);
        }
        bodies
    };
    timeout(Duration::from_secs(5), async {
        tokio::join!(register, server)
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn up_with_core_persists_opt_in_and_advertises_both_targets() {
    use clap::Parser;
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join(".config/elo-uplink"));
    let mut t = ticket();
    t.owner_pub = Some(STANDARD.encode([7; 32]));
    t.root_epoch = Some(1);
    for (flags, expected_path) in [
        (vec!["--with-core"], None),
        (
            vec!["--with-core", "--core-uds", "/run/private.sock"],
            Some("/run/private.sock"),
        ),
        (vec![], Some("/run/private.sock")),
    ] {
        let cli = crate::Args::parse_from(["elo-uplink", "up", "--stdin"].into_iter().chain(flags));
        let crate::Command::Up(options) = cli.command else {
            panic!()
        };
        let (result, bodies) =
            register_with_options(&store, &t, &options, &[(200, "host_one")]).await;
        result.unwrap();
        let saved: Value = json_file(&store.path("config.json")).unwrap();
        assert_eq!(saved["core_enabled"], true);
        assert_eq!(
            saved.get("core_uds_path"),
            expected_path.map(Value::from).as_ref()
        );
        assert_eq!(bodies[0]["meta"]["capabilities"], json!(["ssh", "core"]));
        assert!(bodies[0]["meta"].get("core_uds_path").is_none());
    }
}

#[tokio::test]
async fn staging_active_reproof_and_down_are_reentrant() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join(".config/elo-uplink"));
    let ak = tmp.path().join(".ssh/authorized_keys");
    let mut t = ticket();
    let (failed, first) = register(&store, &t, false, &[(503, "")]).await;
    assert!(failed.is_err());
    assert!(!ak.exists());
    let original = store.identity().unwrap();
    let secret = store.secret().unwrap();
    assert_eq!(
        first[0]["secret_hash"],
        hex::encode(Sha256::digest(secret.as_bytes()))
    );
    assert!(!first[0].to_string().contains(&secret));
    let tx = store.path("up_tx.json");
    fs::write(&tx, "interrupted").unwrap();
    let (ok, second) = register(&store, &t, false, &[(200, "host_one")]).await;
    assert_eq!(ok.unwrap().host_id, "host_one");
    assert_eq!(first, second);
    let registered: Value = json_file(&tx).unwrap();
    assert_eq!(registered["stage"], "registered");
    assert_eq!(tx.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    let manual = encode(&[121; 32]);
    store.authorize(&manual, true).await.unwrap();
    t.join_token = "bc".repeat(32);
    t.initial_client_pub = encode(&[3; 32]);
    t.initial_ssh_pub = Some(key(2));
    let (ok, third) = register(&store, &t, false, &[(200, "host_one")]).await;
    assert_eq!(ok.unwrap().host_id, "host_one");
    assert_eq!(third[0]["noise_pub_key"], first[0]["noise_pub_key"]);
    assert_eq!(third[0]["secret_hash"], first[0]["secret_hash"]);
    assert_ne!(
        third[0]["meta"]["attest_mac"],
        first[0]["meta"]["attest_mac"]
    );
    assert_ne!(
        json_file::<Value>(&tx).unwrap()["tx_id"],
        registered["tx_id"]
    );
    assert_eq!(store.identity().unwrap(), original);
    assert_eq!(store.secret().unwrap(), secret);
    let grants = store.grants().unwrap();
    assert_eq!(grants.len(), 2);
    assert!(grants.contains_key(&manual) && grants.contains_key(&t.initial_client_pub));
    let text = fs::read_to_string(&ak).unwrap();
    assert_eq!(text.lines().count(), 1);
    assert!(text.starts_with(&key(2)));
    down(store.clone(), false).await.unwrap();
    assert_eq!(fs::read_to_string(&ak).unwrap(), text);
    for expected in [1, 0] {
        assert_eq!(
            down(store.clone(), true).await.unwrap()["removedSshKeys"],
            expected
        );
    }
    assert_eq!(store.identity().unwrap(), original);
    assert_eq!(store.grants().unwrap(), grants);
}

#[tokio::test]
async fn rotate_only_on_old_host_rejection_and_require_explicit_space_switch() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join(".config/elo-uplink"));
    let mut t = ticket();
    let (failed, bodies) = register(&store, &t, false, &[(401, "")]).await;
    assert!(failed.is_err());
    assert_eq!(bodies.len(), 1);
    register(&store, &t, false, &[(200, "host_old")])
        .await
        .0
        .unwrap();
    let identity = store.identity().unwrap();
    let secret = store.secret().unwrap();
    t.join_token = "02".repeat(32);
    let (expired, _) = register(&store, &t, false, &[(401, ""), (401, "")]).await;
    assert!(expired.is_err());
    assert_eq!(store.identity().unwrap(), identity);
    assert_eq!(store.secret().unwrap(), secret);
    for (code, id) in [(409, "fresh"), (401, "newer")] {
        let old = store.identity().unwrap();
        let old_secret = store.secret().unwrap();
        t.join_token = format!("{code:064x}");
        let (ok, bodies) = register(&store, &t, false, &[(code, ""), (200, id)]).await;
        assert_eq!(ok.unwrap().host_id, id);
        assert_ne!(store.identity().unwrap(), old);
        assert_ne!(store.secret().unwrap(), old_secret);
        assert_ne!(bodies[0]["noise_pub_key"], bodies[1]["noise_pub_key"]);
        assert_ne!(bodies[0]["secret_hash"], bodies[1]["secret_hash"]);
        assert_eq!(
            bodies[1]["noise_pub_key"],
            encode(&ik::public_key(&store.identity().unwrap()))
        );
        assert!(!store.path("up_replacement.json").exists());
    }
    let old = store.identity().unwrap();
    t.space_id = "another".to_owned();
    let (err, _) = register(&store, &t, false, &[]).await;
    assert!(err.err().unwrap().to_string().contains("--force-reset"));
    assert_eq!(store.identity().unwrap(), old);
    t.auto_ssh_key = false;
    let (ok, _) = register(&store, &t, true, &[(200, "elsewhere")]).await;
    assert_eq!(ok.unwrap().space_id, "another");
    assert_ne!(store.identity().unwrap(), old);
    assert_eq!(
        fs::read(tmp.path().join(".ssh/authorized_keys")).unwrap(),
        b""
    );
}

#[tokio::test]
async fn revoked_status_is_host_scoped_and_interrupted_replacement_reuses_candidate() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join(".config/elo-uplink"));
    let mut t = ticket();
    t.auto_ssh_key = false;
    register(&store, &t, false, &[(200, "active")])
        .await
        .0
        .unwrap();
    let old = store.identity().unwrap();
    let revoked = |id| {
        fs::write(
            store.path("status.json"),
            json!({"host_id":id,"state":Stop::Revoked.to_string()}).to_string(),
        )
        .unwrap();
    };
    revoked("unrelated");
    t.join_token = "02".repeat(32);
    register(&store, &t, false, &[(200, "active")])
        .await
        .0
        .unwrap();
    assert_eq!(store.identity().unwrap(), old);
    revoked("active");
    t.join_token = "03".repeat(32);
    let (failed, sent) = register(&store, &t, false, &[(503, "")]).await;
    assert!(failed.is_err());
    assert_ne!(sent[0]["noise_pub_key"], encode(&ik::public_key(&old)));
    assert_eq!(store.identity().unwrap(), old);
    let path = store.path("up_replacement.json");
    assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    // Crash between clearing the old identity and publishing the new files.
    {
        let _up = store.up_lock().await.unwrap();
        let _lock = store.lock().await.unwrap();
        store.clear_identity().unwrap();
    }
    let (ok, retry) = register(&store, &t, false, &[(200, "replacement")]).await;
    assert_eq!(ok.unwrap().host_id, "replacement");
    assert_eq!(sent, retry);
    assert!(!path.exists());
    assert!(!tmp.path().join(".ssh").exists());
}

#[tokio::test]
async fn unsafe_authorized_keys_path_rejects_before_relay_request() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join(".config/elo-uplink"));
    let dir = tmp.path().join(".ssh");
    fs::create_dir(&dir).unwrap();
    symlink("unrelated", dir.join("authorized_keys")).unwrap();
    let (result, _) = register(&store, &ticket(), false, &[]).await;
    assert!(result.err().unwrap().to_string().contains("regular file"));
    assert!(!dir.join("unrelated").exists());
}

#[tokio::test]
async fn anchored_up_persists_root_and_legacy_retry_cannot_grant_access() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join(".config/elo-uplink"));
    let mut raw = raw_ticket();
    let owner = STANDARD.encode([7; 32]);
    raw["owner_pub"] = json!(owner);
    assert!(Ticket::parse(raw.to_string().as_bytes()).is_err());
    raw["root_epoch"] = json!(0);
    assert!(Ticket::parse(raw.to_string().as_bytes()).is_err());
    raw["root_epoch"] = json!(2);
    let mut anchored = Ticket::parse(raw.to_string().as_bytes()).unwrap();
    for ticket in [&anchored, &ticket()] {
        register(&store, ticket, false, &[(200, "host_one")])
            .await
            .0
            .unwrap();
        let cfg = store.config().unwrap();
        assert_eq!(cfg.owner_pub.as_deref(), Some(owner.as_str()));
        assert_eq!(cfg.root_epoch, Some(2));
        assert!(!store.path("authorized_clients.json").exists());
        assert!(!tmp.path().join(".ssh/authorized_keys").exists());
    }
    anchored.owner_pub = Some(STANDARD.encode([8; 32]));
    assert!(register(&store, &anchored, true, &[]).await.0.is_err());
    assert_eq!(store.config().unwrap().owner_pub, Some(owner));
}

#[test]
fn incomplete_roster_block_never_swallows_unrelated_keys() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join(".ssh/authorized_keys");
    fs::create_dir(tmp.path().join(".ssh")).unwrap();
    let original = b"# BEGIN elo-uplink-roster:space\nssh-ed25519 PERSONAL\n";
    fs::write(&path, original).unwrap();
    assert!(authorized_keys(tmp.path(), "space", None).is_err());
    assert!(roster_keys(tmp.path(), "space", &BTreeSet::new()).is_err());
    assert_eq!(fs::read(path).unwrap(), original);
}

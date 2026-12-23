use std::fs;

use elo_core_infra::{HostStore, LOCAL_HOST_ID, local_host};
use elo_protocol::error::ErrorCode;
use elo_protocol::snapshot::{HostKind, HostRecord};
use elo_protocol::traits::HostStoreApi;
use serde_json::{Value, json};

fn host(id: &str, address: &str) -> HostRecord {
    HostRecord {
        id: id.into(),
        name: format!("Host {id}"),
        kind: HostKind::Ssh,
        hostname: Some(address.into()),
        port: Some(2222),
        username: Some("dev".into()),
        identity_file: Some("/my keys/elo key".into()),
        ssh_config_alias: None,
    }
}

#[tokio::test]
async fn persistence_reopens_a_version_one_store_with_a_local_sentinel() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("nested/hosts.json");
    let store = HostStore::new(&path);
    assert_eq!(store.list_hosts().await.unwrap(), [local_host()]);
    assert_eq!(
        store.get_host(LOCAL_HOST_ID).await.unwrap(),
        Some(local_host())
    );
    assert!(!store.remove_host(LOCAL_HOST_ID).await.unwrap());
    assert!(!path.exists());

    let saved = host("one", "server.example");
    assert_eq!(store.save_host(saved.clone()).await.unwrap(), saved);
    let reloaded = HostStore::new(&path);
    assert_eq!(
        reloaded.list_hosts().await.unwrap(),
        [local_host(), saved.clone()]
    );
    let encoded: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(encoded["version"], 1);
    assert_eq!(encoded["hosts"][0]["displayName"], saved.name);
    assert_eq!(encoded["hosts"][0]["address"], "server.example");
    assert_eq!(encoded["hosts"][0]["sshPort"], 2222);
    assert_eq!(encoded["hosts"][0]["privateKeyPath"], "/my keys/elo key");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let mut updated = saved;
    updated.name = "Renamed".into();
    reloaded.save_host(updated.clone()).await.unwrap();
    assert_eq!(store.get_host("one").await.unwrap(), Some(updated));
    assert!(store.remove_host("one").await.unwrap());
    assert!(!store.remove_host("one").await.unwrap());
    assert_eq!(reloaded.list_hosts().await.unwrap(), [local_host()]);
    assert!(!fs::read_dir(path.parent().unwrap()).unwrap().any(|file| {
        file.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".tmp")
    }));
}

#[tokio::test]
async fn legacy_import_preserves_metadata_and_deduplicates_ssh_targets() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let original = json!({
        "id": "legacy", "displayName": "Legacy ELO", "address": "SERVER.example", "sshPort": 2222,
        "username": "dev", "privateKeyPath": "/my keys/elo key", "authKind": "private-key",
        "authRef": "legacy:key", "preferredTransport": "mosh", "autoConnect": false,
        "sessionKeeper": "tmux", "createdAt": "2026-07-01T12:00:00Z", "updatedAt": "2026-07-02T12:00:00Z",
        "password": "unknown field should never be rewritten"
    });
    let mut duplicate = original.clone();
    duplicate["id"] = json!("duplicate");
    fs::write(
        &path,
        json!({"version": 1, "hosts": [original, duplicate]}).to_string(),
    )
    .unwrap();
    let store = HostStore::new(&path);
    assert_eq!(store.list_hosts().await.unwrap().len(), 2);

    let updated = store
        .save_host(host("new-id", "server.example"))
        .await
        .unwrap();
    assert_eq!(updated.id, "legacy");
    let persisted: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let entry = &persisted["hosts"][0];
    for field in [
        "createdAt",
        "authRef",
        "authKind",
        "preferredTransport",
        "autoConnect",
        "sessionKeeper",
    ] {
        assert_eq!(entry[field], original[field], "{field}");
    }
    assert!(entry.get("password").is_none());
    assert_ne!(entry["updatedAt"], original["updatedAt"]);

    let another = host("another", "another.example");
    store.save_host(another.clone()).await.unwrap();
    let mut invalid = another;
    invalid.hostname = Some("server.example".into());
    assert_eq!(
        store.save_host(invalid).await.unwrap_err().code,
        ErrorCode::Conflict
    );

    let mut moved = updated;
    moved.hostname = Some("changed.example".into());
    store.save_host(moved).await.unwrap();
    let persisted: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert!(persisted["hosts"][0].get("authRef").is_none());
}

#[tokio::test]
async fn alias_with_ssh_config_defaults_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let mut alias = host("alias", "unused.example");
    alias.hostname = None;
    alias.port = None;
    alias.username = None;
    alias.identity_file = None;
    alias.ssh_config_alias = Some("team-box".into());
    HostStore::new(&path)
        .save_host(alias.clone())
        .await
        .unwrap();
    assert_eq!(
        HostStore::new(path).get_host("alias").await.unwrap(),
        Some(alias)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_instances_keep_every_mutation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let mut writes = tokio::task::JoinSet::new();
    for index in 0..24 {
        let store = HostStore::new(&path);
        writes.spawn(async move {
            store
                .save_host(host(&format!("h{index}"), &format!("host-{index}.example")))
                .await
                .unwrap();
        });
    }
    while let Some(write) = writes.join_next().await {
        write.unwrap();
    }
    assert_eq!(HostStore::new(path).list_hosts().await.unwrap().len(), 25);
}

#[tokio::test]
async fn invalid_records_and_corrupt_files_fail_without_overwriting() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hosts.json");
    let store = HostStore::new(&path);
    for record in [
        host(LOCAL_HOST_ID, "server.example"),
        host("bad", "x; malicious"),
        host("leading-dash", "-oProxyCommand"),
        HostRecord {
            port: Some(0),
            ..host("port", "server.example")
        },
    ] {
        assert_eq!(
            store.save_host(record).await.unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }
    assert!(!path.exists());
    let corrupt = b"{\"version\":1,\"hosts\":[{\"id\":1}]}";
    fs::write(&path, corrupt).unwrap();
    assert_eq!(
        store.list_hosts().await.unwrap_err().code,
        ErrorCode::ProtocolError
    );
    assert_eq!(
        store
            .save_host(host("one", "valid.example"))
            .await
            .unwrap_err()
            .code,
        ErrorCode::ProtocolError
    );
    assert_eq!(fs::read(path).unwrap(), corrupt);
}

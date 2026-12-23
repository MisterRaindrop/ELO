use std::path::Path;
use std::sync::Arc;

use elo_core_db::LATEST_SCHEMA_VERSION;
use elo_mobile::auth::{AuthService, PermissionScope};
use elo_mobile::persistence::DeviceStore;
use elo_mobile::protocol::PairRequest;
use elo_protocol::domain::{DomainId, DomainRoutingConfig, EngineTarget};
use elo_protocol::error::{CoreResult, ErrorCode};
use serde_json::{Value, json};

pub const EXPECTED_DOMAINS: [DomainId; 14] = [
    DomainId::CoreDb,
    DomainId::Knowledge,
    DomainId::Worktrees,
    DomainId::CliUpdate,
    DomainId::Search,
    DomainId::UsageStats,
    DomainId::AgentHub,
    DomainId::TerminalDelivery,
    DomainId::Bots,
    DomainId::ConnectorsMcp,
    DomainId::Autopilot,
    DomainId::Agents,
    DomainId::Mobile,
    DomainId::VoiceControl,
];

pub fn enable_rust(profile: &Path) -> DomainRoutingConfig {
    let mut directory = std::fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(profile).unwrap();
    let routing = DomainRoutingConfig {
        domains: EXPECTED_DOMAINS
            .into_iter()
            .map(|domain| (domain, EngineTarget::Rust))
            .collect(),
    };
    std::fs::write(
        profile.join("settings.json"),
        serde_json::to_vec(&routing).unwrap(),
    )
    .unwrap();
    routing
}

pub fn paired_device(profile: &Path) -> String {
    let store = DeviceStore::open(profile.join("mobile-devices.sqlite")).unwrap();
    let auth = AuthService::new(Arc::new(store));
    let invitation = auth
        .create_pairing(
            &"https://localhost:443".parse().unwrap(),
            &"a".repeat(64),
            PermissionScope::FullControl,
        )
        .unwrap();
    let code = invitation.rsplit_once("code=").unwrap().1.to_owned();
    auth.redeem(
        PairRequest {
            code,
            name: "Assembly phone".to_owned(),
        },
        "Test core",
        None,
    )
    .unwrap()
    .token
}

pub async fn exercise_mobile_workspace(
    mut call: impl AsyncFnMut(&str, Value) -> CoreResult<Value>,
    token: &str,
    terminal: &str,
) {
    let bot = call("bots.save", json!({"name": "Assembly bot"}))
        .await
        .unwrap();
    let task = call(
        "tasks.create",
        json!({"title": "Assembly task", "stage": "develop"}),
    )
    .await
    .unwrap();
    let room = call(
        "bots.conversations.save",
        json!({
            "kind": "direct", "name": "Assembly room", "memberIds": [bot["id"]],
        }),
    )
    .await
    .unwrap();
    let message = call(
        "bots.messages.append",
        json!({
            "conversationId": room["id"], "sender": "me", "text": "Saved message",
        }),
    )
    .await
    .unwrap();
    let other = call(
        "bots.conversations.save",
        json!({"kind":"group", "name":"Other room", "memberIds":[bot["id"]]}),
    )
    .await
    .unwrap();
    let mut ids = vec![message["id"].clone()];
    for id in [&other["id"], &room["id"]] {
        let next = call(
            "bots.messages.append",
            json!({"conversationId":id, "sender":"me", "text":"Next message"}),
        )
        .await
        .unwrap();
        ids.push(next["id"].clone());
    }
    let page = call(
        "mobile:bot-messages",
        json!({"token":token, "requestId":"previous", "input":{
            "conversationId":room["id"], "beforeId":ids[2], "limit":1,
        }}),
    )
    .await
    .unwrap();
    assert_eq!(page["result"], json!([message]));
    let snapshot = call("mobile.snapshot", json!({"token": token}))
        .await
        .unwrap();
    let workspace = &snapshot["workspace"];
    let messages = workspace["messages"].as_array().unwrap();
    assert_eq!(
        messages.iter().map(|m| m["id"].clone()).collect::<Vec<_>>(),
        ids
    );
    assert!(
        messages
            .iter()
            .all(|m| m["createdAt"].as_f64().unwrap() > 0.0)
    );
    for (collection, id) in [
        ("bots", &bot["id"]),
        ("tasks", &task["id"]),
        ("conversations", &room["id"]),
        ("messages", &message["id"]),
        ("sessions", &json!(terminal)),
        ("hosts", &json!("local")),
        ("stages", &json!("develop")),
    ] {
        assert!(
            workspace[collection]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| &row["id"] == id),
            "Missing {id} in {collection}: {workspace}"
        );
    }
    let initial = json!({
        "token": token, "requestId": "mobile-task-create", "input": {
            "operationId": "0f5253cc-b746-41cf-a156-b46166935758", "task": {"title": "Created on phone"},
        },
    });
    let created = call("mobile:task-create", initial.clone()).await.unwrap();
    let id = &created["result"]["taskId"];
    let mut retry = initial;
    retry["requestId"] = json!("mobile-task-retry");
    let recovered = call("mobile:task-create", retry).await.unwrap();
    assert_eq!(&recovered["result"]["taskId"], id);
    let persisted = call("tasks.get", json!({"id": id})).await.unwrap();
    assert_eq!(persisted["title"], "Created on phone");
    let task = recovered["workspace"]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|task| task["id"] == *id)
        .unwrap();
    let resized = call(
        "mobile:task-edit",
        json!({
            "token": token, "requestId": "mobile-task-edit", "input": {
                "taskId": id, "revision": task["editRevision"],
                "task": {"title": "Edited on phone", "stage": "develop"},
            },
        }),
    )
    .await
    .unwrap();
    assert_eq!(resized["result"]["taskId"], *id);
    let persisted = call("tasks.get", json!({"id": id})).await.unwrap();
    assert_eq!(persisted["title"], "Edited on phone");
    call(
        "task:delete",
        json!({
            "token": token, "requestId": "mobile-task-delete", "input": {"taskId": id},
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        call("tasks.get", json!({"id": id})).await.unwrap(),
        Value::Null
    );
}

pub async fn exercise_domains(mut call: impl AsyncFnMut(&str, Value) -> CoreResult<Value>) {
    assert_eq!(
        call("core-db.schema-version", Value::Null).await.unwrap(),
        LATEST_SCHEMA_VERSION
    );
    let check = call("core-db.integrity-check", Value::Null).await.unwrap();
    assert_eq!(check, json!({"ok": true, "messages": ["ok"]}));
    let health = call("core-db.health", Value::Null).await.unwrap();
    assert_eq!(
        health,
        json!({"ok": true, "schemaVersion": LATEST_SCHEMA_VERSION})
    );
    let tables = call("core-db.tables", Value::Null).await.unwrap();
    assert!(tables.as_array().unwrap().contains(&json!("bots")));

    let agents = call("agents.catalog.list", Value::Null).await.unwrap();
    assert!(agents.as_array().unwrap().len() >= 44);
    call(
        "terminal.open",
        json!({"connectionId": "test", "viewNonce": "view"}),
    )
    .await
    .unwrap();
    let stats = call("terminal.stats", json!({"connectionId": "test"}))
        .await
        .unwrap();
    assert_eq!(stats["viewers"], 1);
    assert!(stats["coreInstanceId"].is_string());
    assert_eq!(call("bots.list", Value::Null).await.unwrap(), json!([]));
    assert_eq!(
        call("autopilot:verification-list", json!({"runId": "missing"}))
            .await
            .unwrap(),
        json!([])
    );
    assert_eq!(
        call("autopilot:verification-get", json!({"id": "missing"}))
            .await
            .unwrap(),
        Value::Null
    );
    let voice = call("voice.settings.get", Value::Null).await.unwrap();
    assert!(voice["realtimeVoiceEnabled"].is_boolean(), "{voice}");
    assert_eq!(
        call("mobile.health", Value::Null).await.unwrap(),
        json!({"protocol": elo_mobile::protocol::MOBILE_PROTOCOL}),
    );

    // Exercise the other mounts without launching agents or accessing a user workspace.
    for method in [
        "knowledge.raw.status",
        "search.query",
        "usage-stats.report",
        "agent-hub:instructions-get",
        "mcp.status",
        "autopilot:snapshot",
    ] {
        assert!(call(method, json!({})).await.is_ok(), "{method}");
    }
    for method in ["worktrees.list", "cli-update.check"] {
        assert_eq!(
            call(method, Value::Null).await.unwrap_err().code,
            ErrorCode::InvalidArgument,
            "{method}",
        );
    }
}

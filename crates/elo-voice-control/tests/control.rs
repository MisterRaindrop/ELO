use async_trait::async_trait;
use elo_protocol::{
    domain::DomainId,
    error::{CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    traits::CoreModule,
};
use elo_voice_control::{
    VoiceControlModule, VoicePrincipal,
    action_broker::{
        ActionActor, ActionApproval, ActionBroker, ActionExecution, ActionIntent, ActionName,
        ActionOrigin, ActionPort, ActionProposal, ActionTarget, ActorSource, AuditStore,
        ReceiptReason, ReceiptStatus, TargetKind, TargetState,
    },
    context_broker::{
        ContextBroker, ContextCandidate, ContextPage, ContextPrincipal, ContextReader,
        ContextRequest, ContextScope, ContextTool, ScopeKind,
    },
    discussion_runner::{
        Cancellation, DiscussionDispatcher, DiscussionJob, DiscussionQueueRunner, DiscussionReply,
        RunKind, RunRegistry, RunStatus,
    },
    livekit_token::{LiveKitConnection, LocalTokenOptions, verify},
    service::{
        SpeakerControl, SpeakerProfileStore, VoiceService, parse_spoken_reply,
        spoken_reply_instructions,
    },
    speech::SpeechStream,
    supervisor::SidecarSupervisor,
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, Semaphore, mpsc};

#[derive(Default)]
struct ActionFixture {
    executions: AtomicUsize,
    device_enrolled: AtomicBool,
    target_changed: AtomicBool,
    wait_for_write: AtomicBool,
    write_started: Notify,
    release_write: Notify,
}

#[async_trait]
impl ActionPort for ActionFixture {
    async fn resolve_target(
        &self,
        session: &str,
        intent: &ActionIntent,
    ) -> CoreResult<Option<TargetState>> {
        Ok(
            (session == "voice-owner" && intent.target.id == "board-1").then(|| TargetState {
                version: if self.target_changed.load(Ordering::SeqCst) {
                    "v2"
                } else {
                    "v1"
                }
                .into(),
                display_name: Some("Inbox".into()),
                agent_mode: None,
            }),
        )
    }

    async fn is_desktop_actor(&self, actor: &ActionActor) -> bool {
        actor.actor_id == "main-window"
    }
    async fn is_authorized_device(&self, actor: &ActionActor) -> bool {
        actor.actor_id == "paired-iphone" && self.device_enrolled.load(Ordering::SeqCst)
    }

    async fn verify_confirmation(
        &self,
        actor: &ActionActor,
        input: &ActionApproval,
        proposal: &ActionProposal,
        approve: bool,
    ) -> bool {
        input.confirmation_id == confirmation(actor, proposal, approve)
    }

    async fn execute(&self, _: &ActionActor, proposal: &ActionProposal) -> ActionExecution {
        assert_eq!(proposal.target_version, "v1");
        assert!(!proposal.idempotency_key.is_empty());
        self.executions.fetch_add(1, Ordering::SeqCst);
        if self.wait_for_write.load(Ordering::SeqCst) {
            self.write_started.notify_one();
            self.release_write.notified().await;
        }
        ActionExecution::Executed {
            result_ref: Some("task-42".into()),
        }
    }
}

fn actor(source: ActorSource, id: &str) -> ActionActor {
    ActionActor {
        session_id: "voice-owner".into(),
        actor_id: id.into(),
        source,
    }
}

fn origin() -> ActionOrigin {
    ActionOrigin {
        session_id: "voice-owner".into(),
        source_attribution: Vec::new(),
    }
}

fn intent() -> ActionIntent {
    ActionIntent {
        action: ActionName::CreateTask,
        target: ActionTarget {
            kind: TargetKind::Board,
            id: "board-1".into(),
        },
        params: json!({"title": "sensitive raw action title", "priority": "high", "description": "task detail"}),
    }
}

fn confirmation(actor: &ActionActor, proposal: &ActionProposal, approve: bool) -> String {
    format!("confirmation-{}-{}-{approve}", proposal.id, actor.actor_id)
}

fn approval(actor: &ActionActor, proposal: &ActionProposal, approve: bool) -> ActionApproval {
    ActionApproval {
        proposal_id: proposal.id.clone(),
        params_hash: proposal.params_hash.clone(),
        confirmation_id: confirmation(actor, proposal, approve),
    }
}

#[tokio::test]
async fn approvals_receipts_denials_and_audit_survive_reopening_sqlite() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("voice.sqlite");
    let adapter = Arc::new(ActionFixture::default());
    let desktop = actor(ActorSource::Desktop, "main-window");
    let store = Arc::new(AuditStore::open(&path).unwrap());
    let broker = ActionBroker::new(store.clone(), adapter.clone());
    let proposed = broker.propose(&origin(), intent()).await.unwrap();
    let denied = broker.propose(&origin(), intent()).await.unwrap();
    assert_eq!(broker.list_proposals("voice-owner").unwrap().len(), 2);
    assert!(broker.list_proposals("other-owner").unwrap().is_empty());
    assert_eq!(adapter.executions.load(Ordering::SeqCst), 0);
    let forged = ActionApproval {
        confirmation_id: "guessed".into(),
        ..approval(&desktop, &proposed, true)
    };
    assert_eq!(
        broker
            .approve_and_execute(&desktop, forged)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    assert!(
        broker
            .get_receipt("voice-owner", &proposed.idempotency_key)
            .unwrap()
            .is_none()
    );
    drop(broker);
    drop(store);

    let store = Arc::new(AuditStore::open(&path).unwrap());
    let broker = ActionBroker::new(store.clone(), adapter.clone());
    let accepted = broker
        .approve_and_execute(&desktop, approval(&desktop, &proposed, true))
        .await
        .unwrap();
    assert_eq!(accepted.status, ReceiptStatus::Executed);
    assert_eq!(accepted.result_ref.as_deref(), Some("task-42"));
    assert_eq!(
        broker
            .deny(&desktop, approval(&desktop, &denied, false))
            .await
            .unwrap()
            .status,
        ReceiptStatus::Denied
    );
    assert_eq!(adapter.executions.load(Ordering::SeqCst), 1);
    drop(broker);
    drop(store);

    let store = Arc::new(AuditStore::open(&path).unwrap());
    let broker = ActionBroker::new(store.clone(), adapter.clone());
    assert_eq!(
        broker
            .get_receipt("voice-owner", &proposed.idempotency_key)
            .unwrap()
            .unwrap()
            .status,
        ReceiptStatus::Executed
    );
    assert_eq!(
        broker
            .get_receipt("voice-owner", &denied.idempotency_key)
            .unwrap()
            .unwrap()
            .status,
        ReceiptStatus::Denied
    );
    assert!(
        broker
            .get_receipt("other-owner", &proposed.idempotency_key)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        broker
            .approve_and_execute(&desktop, approval(&desktop, &proposed, true))
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    let audit = serde_json::to_string(&store.action_audit(0, 100).unwrap()).unwrap();
    assert!(audit.contains("dispatching"));
    assert!(audit.contains("denied"));
    assert!(!audit.contains("sensitive raw action title"));
    assert!(!audit.contains("confirmation-"));
    assert_eq!(adapter.executions.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn rejects_unpaired_devices_out_of_scope_targets_and_changed_reviews() {
    let adapter = Arc::new(ActionFixture::default());
    let broker = ActionBroker::new(Arc::new(AuditStore::in_memory().unwrap()), adapter.clone());
    let mut outside = intent();
    outside.target.id = "other-board".into();
    assert_eq!(
        broker.propose(&origin(), outside).await.unwrap_err().code,
        ErrorCode::Forbidden
    );
    let proposal = broker.propose(&origin(), intent()).await.unwrap();
    let mobile = actor(ActorSource::Mobile, "paired-iphone");
    assert_eq!(
        broker
            .approve_and_execute(&mobile, approval(&mobile, &proposal, true))
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    adapter.device_enrolled.store(true, Ordering::SeqCst);
    let mut modified = approval(&mobile, &proposal, true);
    modified.params_hash = "changed-hash".into();
    assert_eq!(
        broker
            .approve_and_execute(&mobile, modified)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Forbidden
    );
    adapter.target_changed.store(true, Ordering::SeqCst);
    let receipt = broker
        .approve_and_execute(&mobile, approval(&mobile, &proposal, true))
        .await
        .unwrap();
    assert_eq!(receipt.status, ReceiptStatus::Rejected);
    assert_eq!(receipt.reason, Some(ReceiptReason::TargetChanged));
    assert_eq!(adapter.executions.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn durable_claim_prevents_concurrent_redispatch_and_outlives_the_rpc() {
    let adapter = Arc::new(ActionFixture::default());
    adapter.wait_for_write.store(true, Ordering::SeqCst);
    let broker = ActionBroker::new(Arc::new(AuditStore::in_memory().unwrap()), adapter.clone());
    let proposal = broker.propose(&origin(), intent()).await.unwrap();
    let desktop = actor(ActorSource::Desktop, "main-window");
    let task = tokio::spawn({
        let (broker, desktop, approval) = (
            broker.clone(),
            desktop.clone(),
            approval(&desktop, &proposal, true),
        );
        async move { broker.approve_and_execute(&desktop, approval).await }
    });
    tokio::time::timeout(Duration::from_secs(2), adapter.write_started.notified())
        .await
        .unwrap();
    assert_eq!(
        broker
            .get_receipt("voice-owner", &proposal.idempotency_key)
            .unwrap()
            .unwrap()
            .status,
        ReceiptStatus::InProgress
    );
    assert_eq!(
        broker
            .approve_and_execute(&desktop, approval(&desktop, &proposal, true))
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    adapter.release_write.notify_one();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if broker
                .get_receipt("voice-owner", &proposal.idempotency_key)
                .unwrap()
                .unwrap()
                .status
                == ReceiptStatus::Executed
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(adapter.executions.load(Ordering::SeqCst), 1);
}

struct QueuedDispatcher {
    starts: mpsc::UnboundedSender<String>,
    release: Semaphore,
    cleanup_started: Notify,
    cleanup: Notify,
}

#[async_trait]
impl DiscussionDispatcher for QueuedDispatcher {
    async fn dispatch(
        &self,
        job: DiscussionJob,
        cancellation: Cancellation,
    ) -> CoreResult<DiscussionReply> {
        self.starts.send(job.id).unwrap();
        tokio::select! {
            () = cancellation.cancelled() => {
                self.cleanup_started.notify_one();
                self.cleanup.notified().await;
            },
            permit = self.release.acquire() => permit.unwrap().forget(),
        }
        Ok(DiscussionReply {
            text: job.text,
            speech: None,
        })
    }
}

fn job(id: &str, discussion: &str) -> DiscussionJob {
    DiscussionJob {
        id: id.into(),
        discussion_id: discussion.into(),
        kind: RunKind::Queue,
        language: "en".into(),
        text: "Test message".into(),
    }
}

#[tokio::test]
async fn queues_serialize_per_discussion_and_hold_admission_through_cancellation_cleanup() {
    let registry = Arc::new(RunRegistry::new(2));
    let (starts, mut next) = mpsc::unbounded_channel();
    let dispatcher = Arc::new(QueuedDispatcher {
        starts,
        release: Semaphore::new(0),
        cleanup_started: Notify::new(),
        cleanup: Notify::new(),
    });
    let runner = DiscussionQueueRunner::new(registry.clone(), dispatcher.clone());
    let first = runner.enqueue(job("first", "one")).unwrap();
    let second = runner.enqueue(job("second", "one")).unwrap();
    let pending = runner.enqueue(job("pending", "one")).unwrap();
    let another = runner.enqueue(job("another", "two")).unwrap();
    let a = tokio::time::timeout(Duration::from_secs(2), next.recv())
        .await
        .unwrap()
        .unwrap();
    let b = tokio::time::timeout(Duration::from_secs(2), next.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        a != b
            && ["first", "another"].contains(&a.as_str())
            && ["first", "another"].contains(&b.as_str())
    );
    assert_eq!(registry.active_count(), 2);
    assert!(
        registry
            .try_register("third", "over-capacity", RunKind::Chat)
            .is_err()
    );
    assert!(runner.cancel_run("one", "pending"));
    assert!(matches!(pending.wait().await, RunStatus::Cancelled));
    assert!(runner.cancel_run("one", "first"));
    tokio::time::timeout(
        Duration::from_secs(2),
        dispatcher.cleanup_started.notified(),
    )
    .await
    .unwrap();
    assert!(registry.is_busy("one"));
    assert!(matches!(second.status(), RunStatus::Queued));
    assert!(next.try_recv().is_err());
    dispatcher.cleanup.notify_one();
    assert!(matches!(first.wait().await, RunStatus::Cancelled));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), next.recv())
            .await
            .unwrap()
            .unwrap(),
        "second"
    );
    dispatcher.release.add_permits(2);
    assert!(matches!(second.wait().await, RunStatus::Completed { .. }));
    assert!(matches!(another.wait().await, RunStatus::Completed { .. }));
    runner.shutdown().await;
    assert_eq!(registry.active_count(), 0);
}

#[tokio::test]
async fn a_live_call_reserves_its_discussion_until_released() {
    let registry = Arc::new(RunRegistry::new(1));
    let (starts, mut next) = mpsc::unbounded_channel();
    let dispatcher = Arc::new(QueuedDispatcher {
        starts,
        release: Semaphore::new(1),
        cleanup_started: Notify::new(),
        cleanup: Notify::new(),
    });
    let runner = DiscussionQueueRunner::new(registry.clone(), dispatcher);
    let call = registry.try_register("one", "call", RunKind::Live).unwrap();
    let queued = runner.enqueue(job("queued", "one")).unwrap();
    assert!(registry.is_call_active("one"));
    assert!(
        registry
            .try_register("one", "other", RunKind::Live)
            .is_err()
    );
    assert!(matches!(queued.status(), RunStatus::Queued));
    assert!(next.try_recv().is_err());
    drop(call);
    assert!(!registry.is_call_active("one"));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), next.recv())
            .await
            .unwrap()
            .unwrap(),
        "queued"
    );
    assert!(matches!(queued.wait().await, RunStatus::Completed { .. }));
    runner.shutdown().await;
}

struct Reader(AtomicUsize);

#[async_trait]
impl ContextReader for Reader {
    fn source(&self) -> &str {
        "project-notes"
    }
    fn scopes(&self) -> &[ScopeKind] {
        &[ScopeKind::Discussion, ScopeKind::Workspace]
    }
    fn supports(&self, _: &ContextTool) -> bool {
        true
    }
    async fn candidates(
        &self,
        _: &ContextTool,
        _: &ContextScope,
        _: usize,
    ) -> CoreResult<Vec<ContextCandidate>> {
        Ok(vec![
            ContextCandidate {
                id: "other".into(),
                discussion_id: Some("elsewhere".into()),
                project_id: None,
            },
            ContextCandidate {
                id: "allowed".into(),
                discussion_id: Some("one".into()),
                project_id: None,
            },
        ])
    }
    async fn read(
        &self,
        candidate: &ContextCandidate,
        _: &ContextScope,
        _: Option<&str>,
    ) -> CoreResult<ContextPage> {
        assert_eq!(candidate.id, "allowed");
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(ContextPage {
            text: [
                "Approved notes\npassword: classified-value\n-----BEGIN ",
                "PRIVATE KEY-----\nkey-material\n-----END PRIVATE KEY-----\nMore notes",
            ]
            .concat(),
            next_cursor: Some("next".into()),
            truncated: false,
        })
    }
}

#[tokio::test]
async fn context_filters_membership_before_reading_and_audits_without_retaining_text() {
    let store = Arc::new(AuditStore::in_memory().unwrap());
    let broker = ContextBroker::new(store.clone(), None);
    let reader = Arc::new(Reader(AtomicUsize::new(0)));
    broker.register(reader.clone()).unwrap();
    let principal = ContextPrincipal {
        session_id: "voice-owner".into(),
        provider_id: "test-provider".into(),
        discussion_id: "one".into(),
        project_id: None,
    };
    let query: ContextRequest =
        serde_json::from_value(json!({"tool": "search_moshi_context", "query": "private query"}))
            .unwrap();
    let result = broker.query(&principal, &query, false).await.unwrap();
    assert_eq!(result.items.len(), 1);
    assert_eq!(
        result.items[0].text,
        "Approved notes\n[content omitted]\n[content omitted]\nMore notes"
    );
    let query: ContextRequest = serde_json::from_value(
        json!({"tool": "current_workspace_context", "scope": {"kind": "workspace"}}),
    )
    .unwrap();
    let denied = broker.query(&principal, &query, true).await.unwrap();
    assert!(denied.items.is_empty());
    assert_eq!(denied.unavailable_reason, Some("scope_denied"));
    assert_eq!(reader.0.load(Ordering::SeqCst), 1);
    let audit = serde_json::to_string(&store.context_audit_after(0, 100).unwrap()).unwrap();
    assert!(audit.contains("scope_denied"));
    assert!(!audit.contains("private query") && !audit.contains("Approved notes"));
}

struct Echo;
#[async_trait]
impl DiscussionDispatcher for Echo {
    async fn dispatch(&self, job: DiscussionJob, _: Cancellation) -> CoreResult<DiscussionReply> {
        Ok(parse_spoken_reply(&job.text))
    }
}

async fn rpc(module: &dyn CoreModule, method: &str, params: Value) -> RpcResponse {
    module
        .handle_rpc(RpcRequest {
            id: "rpc-id".into(),
            method: method.into(),
            params,
            timeout_ms: Some(2_000),
        })
        .await
}

#[tokio::test]
async fn core_module_dispatches_voice_routes_with_a_trusted_principal() {
    let directory = tempfile::tempdir().unwrap();
    let store = Arc::new(AuditStore::open(directory.path().join("voice.sqlite")).unwrap());
    let service =
        Arc::new(VoiceService::new(directory.path(), store.clone(), Arc::new(Echo)).unwrap());
    let actions = Arc::new(ActionBroker::new(
        store.clone(),
        Arc::new(ActionFixture::default()),
    ));
    let context = Arc::new(ContextBroker::new(store, None));
    let supervisor = Arc::new(SidecarSupervisor::new().unwrap());
    let principal = VoicePrincipal {
        actor: actor(ActorSource::Desktop, "main-window"),
        provider_id: "test-provider".into(),
        project_id: Some("proj".into()),
        manages_voice: true,
        proposes_actions: true,
        source_attribution: vec![],
    };
    let module = VoiceControlModule::new(
        principal.clone(),
        service.clone(),
        actions.clone(),
        context.clone(),
        supervisor.clone(),
    )
    .unwrap()
    .with_livekit(
        LiveKitConnection {
            url: "ws://127.0.0.1:7880".into(),
            api_key: "test-key".into(),
            api_secret: "secret".into(),
        },
        LocalTokenOptions::default(),
    );
    assert_eq!(module.domain_id(), DomainId::VoiceControl);
    let settings = rpc(
        &module,
        "voice.settings.set",
        json!({"language": "fr-FR", "writeActionsEnabled": true}),
    )
    .await;
    assert_eq!(settings.id, "rpc-id");
    assert_eq!(settings.result.unwrap()["language"], "fr-FR");
    let mut mobile = principal;
    mobile.actor.source = ActorSource::Mobile;
    let mobile =
        VoiceControlModule::new(mobile, service.clone(), actions, context, supervisor).unwrap();
    let forged = rpc(
        &mobile,
        "voice.settings.set",
        json!({"actorId": "main-window", "source": "desktop", "language": "en"}),
    )
    .await;
    assert_eq!(forged.error.unwrap().code, ErrorCode::Forbidden);

    let discussion = rpc(
        &module,
        "voice.discussion.create",
        json!({"title": "Test", "projectId": "proj"}),
    )
    .await
    .result
    .unwrap();
    let id = &discussion["id"];
    let token = rpc(
        &module,
        "voice.token.create",
        json!({"discussionId": id, "voice": "obsolete"}),
    )
    .await
    .result
    .unwrap();
    let jwt = verify(
        token["token"].as_str().unwrap(),
        "test-key",
        "secret",
        time::OffsetDateTime::now_utc().unix_timestamp(),
    )
    .unwrap();
    let metadata: Value =
        serde_json::from_str(&jwt.room_config.unwrap().agents[0].metadata).unwrap();
    assert_eq!(metadata["language"], "fr-FR");
    assert_eq!(metadata["voice"], "vivian");

    let active = rpc(
        &module,
        "voice.discussion.startCall",
        json!({"discussionId": id}),
    )
    .await
    .result
    .unwrap();
    assert_eq!(
        rpc(
            &module,
            "voice.discussion.isCallActive",
            json!({"discussionId": id})
        )
        .await
        .result
        .unwrap()["active"],
        true
    );
    let call = json!({"callId": active["callId"]});
    assert_eq!(
        rpc(&mobile, "voice.discussion.endCall", call.clone())
            .await
            .result
            .unwrap()["ended"],
        false
    );
    // A second authorized principal can cancel the discussion even though
    // the first one owns its call ID. This must release the shared slot.
    let params = json!({"discussionId": id});
    assert_eq!(
        rpc(&mobile, "voice.discussion.cancel", params.clone())
            .await
            .result
            .unwrap()["cancelled"],
        true
    );
    assert!(!service.is_call_active(id.as_str().unwrap()));
    let replacement = rpc(&module, "voice.discussion.startCall", params.clone())
        .await
        .result
        .unwrap();
    assert_eq!(
        rpc(&module, "voice.discussion.endCall", call)
            .await
            .result
            .unwrap()["ended"],
        false
    );
    assert_eq!(
        rpc(&module, "voice.discussion.endCall", replacement)
            .await
            .result
            .unwrap()["ended"],
        true
    );
    // Either ordering of concurrent RPCs is legal. A cancellation that
    // observed the registration must never leave a still-active lease.
    let (start, cancel) = tokio::join!(
        rpc(&module, "voice.discussion.startCall", params.clone()),
        rpc(&module, "voice.discussion.cancel", params),
    );
    let cancelled = cancel.result.unwrap()["cancelled"].as_bool().unwrap();
    assert_eq!(service.is_call_active(id.as_str().unwrap()), !cancelled);
    assert_eq!(
        rpc(&module, "voice.discussion.endCall", start.result.unwrap())
            .await
            .result
            .unwrap()["ended"],
        !cancelled
    );
    let run = rpc(
        &module,
        "voice.discussion.run",
        json!({"discussionId": id, "text": "<spoken_reply>Bonjour</spoken_reply>Un résultat."}),
    )
    .await;
    let result = run.result.unwrap();
    assert_eq!(result["outcome"]["reply"]["speech"], "Bonjour");
    let page = rpc(
        &module,
        "voice.discussion.runStatus",
        json!({"discussionId": id, "runId": result["runId"], "speechFrom": 0, "waitMs": 100}),
    )
    .await
    .result
    .unwrap();
    assert_eq!(
        page["speech"]["segments"],
        json!([{"sequence": 0, "speech":"Bonjour"}])
    );
    assert_eq!(page["speech"]["finished"], true);
    assert_eq!(page["outcome"], result["outcome"]);
    let p = rpc(
        &module,
        "voice.action.propose",
        serde_json::to_value(intent()).unwrap(),
    )
    .await
    .result
    .unwrap();
    let rejected = rpc(
        &module,
        "voice.action.approve",
        json!({"proposalId": p["id"], "paramsHash": p["paramsHash"], "confirmationId": "guess"}),
    )
    .await;
    assert_eq!(rejected.error.unwrap().code, ErrorCode::Forbidden);
    let missing = rpc(
        &module,
        "voice.gemini.status",
        json!({"sessionId": "missing"}),
    )
    .await;
    assert_eq!(missing.error.unwrap().code, ErrorCode::NotFound);
    let runtimes = rpc(&module, "voice.runtime.status", Value::Null)
        .await
        .result
        .unwrap();
    assert_eq!(runtimes.as_array().unwrap().len(), 3);
    assert_eq!(runtimes[0]["state"], "needs_download");
    assert_eq!(
        rpc(&module, "voice.character.get", Value::Null)
            .await
            .result,
        Some(Value::Null)
    );
    assert_eq!(
        rpc(&module, "voice.unknown", Value::Null)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::NotFound
    );
    module.shutdown().await.unwrap();
    assert_eq!(
        rpc(&module, "voice.settings.get", Value::Null)
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::Unavailable
    );
}

#[test]
fn unclosed_spoken_reply_is_visible_without_synthesizing_a_truncated_summary() {
    for (input, expected) in [
        ("<spoken_reply>结论。后续细节", "结论。后续细节"),
        ("正文\n<spoken_reply>补充", "正文\n补充"),
    ] {
        let reply = parse_spoken_reply(input);
        assert_eq!(reply.text, expected);
        assert!(reply.speech.is_none());
    }
}

#[test]
fn speaker_profile_controls_and_character_assets_keep_media_opaque() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path();
    let speakers =
        SpeakerProfileStore::with_paths(path.join("profile.json"), path.join("speaker.onnx"));
    assert!(!speakers.status().unwrap().enrolled);
    std::fs::write(path.join("speaker.onnx"), b"opaque model").unwrap();
    std::fs::write(
        path.join("profile.json"),
        json!({"version": 1, "embedding": vec![0.0; 64]}).to_string(),
    )
    .unwrap();
    assert!(speakers.status().unwrap().enabled);
    assert!(!speakers.control(SpeakerControl::Disable).unwrap().enabled);
    assert!(speakers.control(SpeakerControl::Enable).unwrap().enabled);
    assert!(!speakers.control(SpeakerControl::Delete).unwrap().enrolled);
    let service = VoiceService::new(
        path,
        Arc::new(AuditStore::in_memory().unwrap()),
        Arc::new(Echo),
    )
    .unwrap();
    let pack = path.join("voice-character");
    std::fs::create_dir(&pack).unwrap();
    let poster = b"\x89PNG\r\n\x1a\nopaque";
    std::fs::write(pack.join("poster.png"), poster).unwrap();
    for name in ["idle", "thinking", "listening", "speaking"] {
        std::fs::write(pack.join(format!("{name}.webm")), b"\x1a\x45\xdf\xa3opaque").unwrap();
    }
    assert_eq!(service.character().unwrap().unwrap().clips.len(), 4);
    assert_eq!(service.character_asset("poster.png").unwrap(), poster);
    assert!(service.character_asset("../profile.json").is_err());
    assert!(
        spoken_reply_instructions("fr-FR")
            .unwrap()
            .contains("fr-FR")
    );
    assert!(
        parse_spoken_reply(&"# Details\nLots of material. ".repeat(30))
            .speech
            .is_none()
    );
}

#[test]
fn imports_flat_legacy_voice_settings_and_persists_updates() {
    let directory = tempfile::tempdir().unwrap();
    let directory = directory.path();
    let database = directory.join("settings.sqlite");
    let legacy = directory.join("voice-feature-settings.json");
    std::fs::write(
        &legacy,
        json!({
            "version": 1, "legacyToggleMigrated": false, "realtimeVoiceEnabled": false,
            "geminiLiveEnabled": true, "crossSessionReadEnabled": true,
            "providerCrossSessionConsent": {"gemini-live": true}
        })
        .to_string(),
    )
    .unwrap();
    let service = VoiceService::new(
        directory,
        Arc::new(AuditStore::open(&database).unwrap()),
        Arc::new(Echo),
    )
    .unwrap();
    let initial = service.settings().unwrap();
    assert!(!initial.can_use_gemini_live());
    assert!(initial.can_read_across_sessions("gemini-live"));
    assert!(
        service
            .migrate_legacy_toggle(true)
            .unwrap()
            .can_use_gemini_live()
    );
    assert!(
        service
            .migrate_legacy_toggle(false)
            .unwrap()
            .can_use_gemini_live()
    );
    drop(service);

    std::fs::write(&legacy, r#"{"version":1,"geminiLiveEnabled":false}"#).unwrap();
    let service = VoiceService::new(
        directory,
        Arc::new(AuditStore::open(&database).unwrap()),
        Arc::new(Echo),
    )
    .unwrap();
    assert!(service.settings().unwrap().can_use_gemini_live());
}

#[tokio::test]
async fn a_subscriber_can_speak_before_the_answer_finishes() {
    struct Streaming(Notify);

    #[async_trait]
    impl DiscussionDispatcher for Streaming {
        async fn dispatch(&self, _: DiscussionJob, _: Cancellation) -> CoreResult<DiscussionReply> {
            unreachable!()
        }
        async fn dispatch_stream(
            &self,
            _: DiscussionJob,
            _: Cancellation,
            stream: SpeechStream,
        ) -> CoreResult<DiscussionReply> {
            stream.push("先告诉你第一个结果，这次测试已经通过。");
            self.0.notified().await;
            stream.push("后续说明");
            Ok(DiscussionReply {
                text: "完整回答".into(),
                speech: None,
            })
        }
    }
    let dispatcher = Arc::new(Streaming(Notify::new()));
    let runner = DiscussionQueueRunner::new(Arc::new(RunRegistry::default()), dispatcher.clone());
    let run = runner.enqueue(job("stream", "discussion")).unwrap();
    let first = run.speech_from(0, Duration::from_secs(2)).await;
    assert_eq!(
        first.segments[0].speech,
        "先告诉你第一个结果，这次测试已经通过。"
    );
    assert!(matches!(run.status(), RunStatus::Running));
    assert!(!first.gap && !first.finished);
    dispatcher.0.notify_one();
    let last = run
        .speech_from(first.next_sequence, Duration::from_secs(2))
        .await;
    assert_eq!(last.segments[0].speech, "后续说明");
    assert!(last.finished);
    assert!(matches!(run.wait().await, RunStatus::Completed { .. }));
    runner.shutdown().await;
}

#[test]
fn live_call_keeps_admission_when_background_work_is_saturated() {
    let registry = Arc::new(RunRegistry::default());
    let _runs: Vec<_> = (0..15)
        .map(|i| {
            registry
                .try_register(&format!("d{i}"), &format!("r{i}"), RunKind::Queue)
                .unwrap()
        })
        .collect();
    assert!(
        registry
            .try_register("extra", "extra", RunKind::Queue)
            .is_err()
    );
    let _live = registry
        .try_register("call", "call", RunKind::Live)
        .unwrap();
    assert_eq!(registry.active_count(), 16);
}

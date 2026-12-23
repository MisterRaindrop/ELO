use std::{
    collections::BTreeMap,
    io::Write,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use elo_knowledge::{
    CollectionHost, KnowledgeModule, KnowledgeOptions, Result,
    knowledge::{BudgetedCliModel, CliBudgetLimits, KnowledgeModel, ModelPurpose, ModelRequest},
    mcp::{KB_TOOL_NAMES, McpCallerInfo, McpScope, McpWriteAllowance},
    store::{self, RawStore},
};
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult},
    rpc::RpcRequest,
    traits::{
        CommandOutput, CommandRequest, CoreModule, RemoteCommandRunnerApi, RemoteEntry,
        RemoteReadResult, ShellServicesApi,
    },
};
use serde_json::{Value, json};
use tempfile::tempdir;

const ROOT: &str = "/test/.claude/projects";
const CODEX: &str = "/test/.codex/sessions";
const TRANSCRIPT: &str = "/test/.claude/projects/repo/session.jsonl";
const CHILD: &str = "/test/.claude/projects/repo/session/subagents/agent-child.jsonl";
const SESSION: &str = "host-a/claude/session";

#[derive(Clone)]
struct Transcript {
    text: String,
    mtime: i64,
    inode: u64,
}
#[derive(Default)]
struct Runner {
    files: Mutex<BTreeMap<(String, String), Transcript>>,
    reads: Mutex<Vec<(String, u64)>>,
}
impl Runner {
    fn set(&self, host: &str, path: &str, text: String, mtime: i64, inode: u64) {
        self.files.lock().unwrap().insert(
            (host.into(), path.into()),
            Transcript { text, mtime, inode },
        );
    }
}
#[async_trait]
impl RemoteCommandRunnerApi for Runner {
    async fn exec_command(&self, _: CommandRequest) -> CoreResult<CommandOutput> {
        panic!("Collection must use the file APIs");
    }
    async fn list_directory(
        &self,
        host: &str,
        root: &str,
        _: bool,
        since: Option<i64>,
        _: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        let files = self.files.lock().unwrap();
        Ok((
            files
                .iter()
                .filter(|((id, path), file)| {
                    id == host
                        && path.starts_with(root)
                        && since.is_none_or(|since| file.mtime >= since)
                })
                .map(|((_, path), file)| RemoteEntry {
                    path: path.clone(),
                    size: file.text.len() as u64,
                    mtime_ms: file.mtime,
                    inode: Some(file.inode),
                    is_dir: false,
                })
                .collect(),
            false,
        ))
    }
    async fn read_file_chunk(
        &self,
        host: &str,
        path: &str,
        offset: u64,
        max: usize,
    ) -> CoreResult<RemoteReadResult> {
        self.reads.lock().unwrap().push((path.into(), offset));
        let files = self.files.lock().unwrap();
        let file = files
            .get(&(host.into(), path.into()))
            .ok_or_else(|| CoreError::not_found("file"))?;
        let size = file.text.len();
        let start = (offset as usize).min(size);
        if !file.text.is_char_boundary(start) {
            return Err(CoreError::invalid_argument("Unaligned read offset"));
        }
        let end = file
            .text
            .floor_char_boundary((start + max.min(4096)).min(size));
        Ok(RemoteReadResult {
            data: file.text[start..end].into(),
            bytes_read: (end - start) as u64,
            size: size as u64,
            mtime_ms: file.mtime,
            inode: Some(file.inode),
            eof: end == size,
        })
    }
}

#[derive(Default)]
struct Shell {
    events: Mutex<Vec<(String, Value)>>,
    badge: AtomicU32,
}
#[async_trait]
impl ShellServicesApi for Shell {
    async fn show_notification(&self, _: &str, _: Option<&str>) -> CoreResult<()> {
        Ok(())
    }
    async fn set_badge(&self, scope: &str, count: u32) -> CoreResult<()> {
        assert_eq!(scope, "knowledge");
        self.badge.store(count, Ordering::Relaxed);
        Ok(())
    }
    async fn push_panel_event(&self, plugin: &str, event: &str, payload: Value) -> CoreResult<()> {
        assert_eq!(plugin, "knowledge");
        self.events.lock().unwrap().push((event.into(), payload));
        Ok(())
    }
    async fn request_ui_browser_action(&self, _: &str, _: Value, _: u32) -> CoreResult<Value> {
        panic!("Collection must not drive the browser")
    }
}

#[derive(Default)]
struct Model {
    purposes: Mutex<Vec<ModelPurpose>>,
}
#[async_trait]
impl KnowledgeModel for Model {
    async fn complete(&self, request: ModelRequest) -> Result<String> {
        self.purposes.lock().unwrap().push(request.purpose);
        let answer = match request.purpose {
            ModelPurpose::Summary => {
                r#"{"title":"Build verification","did":["Ran the checks"],"outcome":"success","problems":[],"keyCommands":["cargo test"]}"#
            }
            ModelPurpose::Experience => {
                r#"{"title":"Build workflow","problem":"Build failed","steps":["Test the fix"],"keywords":["cargo"]}"#
            }
            ModelPurpose::Skill => {
                r#"{"description":"Run the build workflow","name":"build-workflow","body":"Repeat the verified commands."}"#
            }
            ModelPurpose::Report => "## Overview\n\nCompleted build verification.",
        };
        Ok(answer.into())
    }
}

fn host(id: &str) -> CollectionHost {
    CollectionHost {
        id: id.into(),
        label: format!("Label {id}"),
        claude_root: ROOT.into(),
        codex_root: CODEX.into(),
        ..CollectionHost::default()
    }
}

fn caller(id: Option<&str>, cross: bool, min: Option<i64>) -> McpCallerInfo {
    McpCallerInfo {
        label: "agent".into(),
        scope: McpScope::KbRemote,
        host_id: id.map(str::to_owned),
        allow_cross_host_raw: cross,
        min_raw_at: min,
        mac_label: None,
    }
}

fn line(message: Value) -> String {
    format!("{message}\n")
}

fn timestamp() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn user(text: &str, ts: i64) -> String {
    line(
        json!({"type":"user","sessionId":"session","timestamp":ts,"cwd":"/repo","message":{"content":text}}),
    )
}

async fn rpc(module: &KnowledgeModule, method: &str, params: Value) -> Value {
    let result = module
        .handle_rpc(RpcRequest {
            id: "probe".into(),
            method: method.into(),
            params,
            timeout_ms: None,
        })
        .await;
    assert!(result.ok, "{method}: {:?}", result.error);
    assert_eq!(result.id, "probe");
    result.result.unwrap()
}

async fn finished_job(module: &KnowledgeModule, id: &Value) -> Value {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let jobs = rpc(module, "knowledge.jobs.list", json!({})).await;
            if let Some(job) = jobs["jobs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|job| job["jobId"] == *id && job["running"] == false)
            {
                return job.clone();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn core_collection_resumes_partial_lines_and_preserves_context_across_restarts() {
    let dir = tempdir().unwrap();
    let runner = Arc::new(Runner::default());
    let shell = Arc::new(Shell::default());
    let now = timestamp();
    let first = user("诊断编译问题 🦀", now);
    let call = line(
        json!({"type":"assistant","timestamp":now,"message":{"content":[{"type":"tool_use",
        "id":"compile","name":"Bash","input":{"command":"cargo test","description":"verify"}}]}}),
    );
    let partial = user(&format!("{}unfinished", "段".repeat(3000)), now);
    runner.set(
        "host-a",
        TRANSCRIPT,
        format!(
            "{first}{call}{}",
            &partial[..partial.floor_char_boundary(4200)]
        ),
        now,
        7,
    );
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a")];
    let module = KnowledgeModule::open(options, Some(runner.clone()), Some(shell.clone())).unwrap();
    assert_eq!(module.domain_id(), DomainId::Knowledge);
    let start = rpc(
        &module,
        "knowledge.panel.request",
        json!({"name":"collect.now","input":{}}),
    )
    .await;
    let completed = finished_job(&module, &start["jobId"]).await;
    assert!(completed["errorCode"].is_null(), "{completed}");
    assert_eq!(completed["result"]["errorCount"], 0);
    assert_eq!(completed["result"]["changedSessions"], 1);
    let session = rpc(&module, "knowledge.session.get", json!({"id":SESSION})).await;
    assert_eq!(session["records"].as_array().unwrap().len(), 2);
    assert_eq!(session["summary"]["hostId"], "Label host-a");
    module.shutdown().await.unwrap();
    drop(module);

    let result = line(
        json!({"type":"user","timestamp":now+1,"toolUseResult":{"interrupted":false},"message":{"content":[
        {"type":"tool_result","tool_use_id":"compile","content":"tests passed; password=hunter2"}]}}),
    );
    runner.set(
        "host-a",
        TRANSCRIPT,
        format!("{first}{call}{partial}{result}"),
        now + 1,
        7,
    );
    runner.set(
        "host-a",
        CHILD,
        user("subagent evidence", now + 1),
        now + 1,
        10,
    );
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a")];
    let module = KnowledgeModule::open(options, Some(runner.clone()), Some(shell.clone())).unwrap();
    assert_eq!(module.collect(None).await.unwrap()["errorCount"], 0);
    let session = rpc(&module, "knowledge.session.get", json!({"id":SESSION})).await;
    let records = session["records"].as_array().unwrap();
    assert_eq!(records.len(), 5, "{session}");
    let result = records
        .iter()
        .find(|record| record["role"] == "tool_result")
        .unwrap();
    assert_eq!(result["tool"], "Bash");
    assert_eq!(result["exitCode"], 0);
    assert!(
        result["text"]
            .as_str()
            .unwrap()
            .contains("[已脱敏:password:")
    );
    assert!(
        records
            .iter()
            .any(|record| record["subagent"] == "agent-child")
    );

    // A replacement with an identical prefix must not index that prefix a second time.
    runner.set("host-a",TRANSCRIPT,format!("{first}{call}{partial}{result_line}",result_line=line(json!({
        "type":"user","timestamp":now+1,"toolUseResult":{"interrupted":false},
        "message":{"content":[{"type":"tool_result","tool_use_id":"compile","content":"tests passed; password=hunter2"}]}
    }))),now+2,8);
    module.collect(None).await.unwrap();
    let session = rpc(&module, "knowledge.session.get", json!({"id":SESSION})).await;
    assert_eq!(session["records"].as_array().unwrap().len(), 5);
    let dashboard = rpc(
        &module,
        "knowledge.dashboard",
        json!({"section":"collection"}),
    )
    .await;
    assert_eq!(
        dashboard["collection"]["value"]["lastCollect"]["status"],
        "ok"
    );
    assert!(
        shell
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(event, payload)| event == "job.state" && payload["running"] == false)
    );
    assert!(
        runner
            .reads
            .lock()
            .unwrap()
            .iter()
            .any(|(path, offset)| path == TRANSCRIPT && *offset > 0)
    );
    module.shutdown().await.unwrap();
}

#[tokio::test]
async fn collects_and_compacts_quiet_sessions_then_generates_reports_with_purpose() {
    let dir = tempdir().unwrap();
    let runner = Arc::new(Runner::default());
    let model = Arc::new(Model::default());
    let now = timestamp();
    let stamp = now - 3_600_000;
    let written = line(
        json!({"type":"assistant","timestamp":stamp,"cwd":"/repo","message":{"content":[
        {"type":"tool_use","id":"write","name":"Write","input":{"file_path":"/repo/handoff.md","content":"Handoff password=hunter2"}}]}}),
    );
    let first = user("Check build status", stamp);
    runner.set("host-a", TRANSCRIPT, first.clone(), stamp, 4);
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a")];
    options.quiet_period = Duration::from_secs(7200);
    let initial = KnowledgeModule::open(options, Some(runner.clone()), None).unwrap();
    assert_eq!(initial.collect(None).await.unwrap()["errorCount"], 0);
    initial.shutdown().await.unwrap();
    drop(initial);
    let index = RawStore::open(dir.path().join("index.sqlite")).unwrap();
    let raw = store::session(index.connection(), SESSION, None, None)
        .unwrap()
        .unwrap();
    assert_eq!(raw.raw_members, 1);
    std::fs::OpenOptions::new()
        .append(true)
        .open(dir.path().join(&raw.raw_path))
        .unwrap()
        .write_all(&[0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00])
        .unwrap();
    drop(index);

    runner.set(
        "host-a",
        TRANSCRIPT,
        format!("{first}{written}"),
        stamp + 1,
        4,
    );
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a")];
    options.model = Some(model.clone());
    let module = KnowledgeModule::open(options, Some(runner), None).unwrap();
    assert_eq!(module.collect(None).await.unwrap()["errorCount"], 0);
    let index = RawStore::open(dir.path().join("index.sqlite")).unwrap();
    let compacted = store::session(index.connection(), SESSION, None, None)
        .unwrap()
        .unwrap();
    assert_eq!(compacted.raw_members, 1);
    assert_eq!(compacted.record_count, 2);
    assert_eq!(
        std::fs::metadata(dir.path().join(&raw.raw_path))
            .unwrap()
            .len(),
        compacted.raw_bytes
    );
    drop(index);
    let session = rpc(&module, "knowledge.session.get", json!({"id":SESSION})).await;
    assert_eq!(session["summary"]["title"], "Build verification");
    assert_eq!(session["summary"]["ended"], true);
    assert_eq!(session["summary"]["documents"].as_array().unwrap().len(), 1);
    let id = session["summary"]["documents"][0]["id"].clone();
    let doc = rpc(&module, "knowledge.document.get", json!({"id":id})).await;
    assert!(
        doc["document"]["content"]
            .as_str()
            .unwrap()
            .contains("Handoff password=[已脱敏:")
    );
    let report = module
        .invoke_mcp(
            "kb_generate_report",
            &json!({"from":stamp-1000,"to":now}),
            &McpCallerInfo::local("reporter"),
        )
        .await;
    assert!(!report.is_error, "{}", report.text);
    assert!(report.text.contains("Completed build verification."));
    assert_eq!(
        *model.purposes.lock().unwrap(),
        [ModelPurpose::Summary, ModelPurpose::Report]
    );
    assert_eq!(
        rpc(
            &module,
            "knowledge.knowledge.list",
            json!({"kind":"report"})
        )
        .await["total"],
        1
    );
    assert!(
        module
            .invoke_mcp(
                "kb_generate_report",
                &json!({"from":stamp,"to":now}),
                &caller(Some("host-a"), true, None)
            )
            .await
            .is_error
    );
    let index = module
        .invoke_mcp("kb_index", &json!({}), &caller(Some("host-a"), true, None))
        .await;
    assert!(!index.text.contains("reports/"));
    module.shutdown().await.unwrap();
}

#[tokio::test]
async fn mcp_scopes_raw_reads_and_attribution_even_with_a_cross_host_grant() {
    let dir = tempdir().unwrap();
    let runner = Arc::new(Runner::default());
    let at = timestamp();
    runner.set(
        "host-a",
        TRANSCRIPT,
        user("private alpha execution", at - 2000),
        at - 2000,
        1,
    );
    runner.set(
        "host-b",
        TRANSCRIPT,
        user("private bravo execution", at),
        at,
        2,
    );
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a"), host("host-b")];
    let module = KnowledgeModule::open(options, Some(runner), None).unwrap();
    module.collect(None).await.unwrap();
    let owner = caller(Some("host-a"), false, None);
    let host_b = "host-b/claude/session";
    let hit = module
        .invoke_mcp(
            "kb_raw_search",
            &json!({"query":"private","hostId":"host-b"}),
            &owner,
        )
        .await;
    assert!(!hit.is_error, "{}", hit.text);
    assert!(hit.text.contains(SESSION));
    assert!(!hit.text.contains(host_b));
    assert!(
        module
            .invoke_mcp("kb_raw_session", &json!({"id":host_b}), &owner)
            .await
            .is_error
    );
    let replacement = caller(Some("host-a"), false, Some(at - 1000));
    assert!(
        module
            .invoke_mcp("kb_read_session", &json!({"id":SESSION}), &replacement)
            .await
            .is_error
    );
    let cross = caller(Some("host-a"), true, Some(at - 1000));
    assert!(
        !module
            .invoke_mcp("kb_read_session", &json!({"id":host_b}), &cross)
            .await
            .is_error
    );
    for args in [
        json!({"title":"Unauthorized source","body":"lesson","sources":[host_b]}),
        json!({"title":"Old source","body":"lesson","sessionId":SESSION}),
        json!({"sessionId":host_b}),
    ] {
        assert!(
            module
                .invoke_mcp("kb_propose_entry", &args, &cross)
                .await
                .is_error
        );
    }
    assert!(
        module
            .invoke_mcp(
                "kb_save_document",
                &json!({"name":"test.md","content":"something","sessionId":host_b}),
                &cross
            )
            .await
            .is_error
    );
    assert!(
        module
            .invoke_mcp(
                "kb_save_document",
                &json!({"name":"test.md","content":"something","sessionId":SESSION}),
                &cross
            )
            .await
            .is_error
    );
    let saved = module
        .invoke_mcp(
            "kb_save_document",
            &json!({"name":"one.md","content":"phone: +44 7700 900123"}),
            &owner,
        )
        .await;
    let id = saved.text.split_whitespace().last().unwrap();
    let get = module
        .invoke_mcp("kb_get_document", &json!({"id":id}), &owner)
        .await;
    assert!(get.text.contains("[已脱敏:phone:"));
    assert!(
        module
            .invoke_mcp(
                "kb_get_document",
                &json!({"id":id}),
                &caller(Some("host-b"), false, None)
            )
            .await
            .is_error
    );
    let local_save = module
        .invoke_mcp(
            "kb_save_document",
            &json!({"name":"local.md","content":"this is unowned"}),
            &McpCallerInfo::local("local"),
        )
        .await;
    let local_doc = local_save.text.split_whitespace().last().unwrap();
    assert!(
        module
            .invoke_mcp("kb_get_document", &json!({"id":local_doc}), &cross)
            .await
            .is_error
    );
    assert!(
        module
            .invoke_mcp("kb_list_sessions", &json!({}), &caller(None, false, None))
            .await
            .is_error
    );
    assert_eq!(KB_TOOL_NAMES.len(), 11);
    module.shutdown().await.unwrap();
}

#[tokio::test]
async fn mcp_write_allowance_is_per_operation_and_batch_review_reports_each_item() {
    let dir = tempdir().unwrap();
    let shell = Arc::new(Shell::default());
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.search_include_pending = true;
    let module = KnowledgeModule::open(options, None, Some(shell.clone())).unwrap();
    let owner = caller(Some("host-a"), false, None);
    for index in 0..31 {
        let result = module
            .invoke_mcp(
                "kb_save_document",
                &json!({"name":"note.md","content":format!("note {index}")}),
                &owner,
            )
            .await;
        assert_eq!(result.is_error, index == 30, "{}", result.text);
        if index == 30 {
            assert!(result.text.contains("Hourly write limit"));
        }
    }
    for index in 0..31 {
        let result=module.invoke_mcp("kb_propose_entry",&json!({"title":format!("Lesson {index}"),"body":format!("Substantive lesson body {index}")}),&owner).await;
        assert_eq!(result.is_error, index == 30, "{}", result.text);
        if index == 30 {
            assert!(result.text.contains("Hourly write limit"));
        }
    }
    let result = module
        .invoke_mcp(
            "kb_save_document",
            &json!({"name":"different.md","content":"another host"}),
            &caller(Some("host-b"), false, None),
        )
        .await;
    assert!(!result.is_error);
    assert_eq!(shell.badge.load(Ordering::Relaxed), 30);
    let list = rpc(&module, "knowledge.pending.list", json!({})).await;
    let items = list["items"].as_array().unwrap();
    let a = &items[0]["id"];
    let b = &items[1]["id"];
    let pending = module
        .invoke_mcp(
            "kb_read_entry",
            &json!({"id":format!("draft:{}",a.as_str().unwrap())}),
            &McpCallerInfo::local("local"),
        )
        .await;
    assert!(pending.is_error);
    let started = rpc(
        &module,
        "knowledge.pending.approveBatch",
        json!({"items":[{"id":a,"expectedRevision":1},{"id":b,"expectedRevision":2}]}),
    )
    .await;
    let job = finished_job(&module, &started["jobId"]).await;
    assert_eq!(job["result"]["succeeded"], json!([a]));
    assert_eq!(
        job["result"]["failed"],
        json!([{"id":b,"errorCode":"conflict"}])
    );
    assert_eq!(shell.badge.load(Ordering::Relaxed), 29);
    let entries = rpc(&module, "knowledge.knowledge.list", json!({})).await;
    assert_eq!(entries["total"], 1);
    let entry = &entries["entries"][0]["id"];
    let approved = module
        .invoke_mcp("kb_get", &json!({"id":entry}), &owner)
        .await;
    assert!(!approved.is_error, "{}", approved.text);
    assert!(approved.text.contains("Substantive lesson body"));
    assert!(!approved.text.contains("[Pending review]"));
    module.shutdown().await.unwrap();
}

#[test]
fn rolling_window_expires_each_write_exactly_one_hour_after_it() {
    let limit = McpWriteAllowance::new(30);
    for index in 0..30 {
        assert!(limit.take_at("a", "kb_save_document", 1000 + index));
    }
    assert!(!limit.take_at("a", "kb_save_document", 3_600_999));
    assert!(limit.take_at("a", "kb_save_document", 3_601_000));
    assert!(!limit.take_at("a", "kb_save_document", 3_601_000));
    assert!(limit.take_at("a", "kb_propose_entry", 3_601_000));
    assert!(limit.take_at("b", "kb_save_document", 3_601_000));
}

#[tokio::test]
async fn cli_budget_persists_and_isolates_each_model_purpose() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("cli.sqlite");
    let model = Arc::new(Model::default());
    let day = || time::Date::from_calendar_date(2026, time::Month::December, 12).unwrap();
    let limits = CliBudgetLimits {
        summary: 1,
        experience: 1,
        skill: 0,
        report: 1,
    };
    let first = BudgetedCliModel::new(model.clone(), &db, "account", limits, day);
    let request = |purpose| ModelRequest {
        purpose,
        system: String::new(),
        prompt: String::new(),
        json: true,
        max_output_tokens: 10,
    };
    first
        .complete(request(ModelPurpose::Summary))
        .await
        .unwrap();
    let restarted = BudgetedCliModel::new(model.clone(), &db, "account", limits, day);
    let blocked = restarted.complete(request(ModelPurpose::Summary)).await;
    assert!(matches!(
        blocked,
        Err(elo_knowledge::Error::BudgetExhausted)
    ));
    assert!(matches!(
        restarted.complete(request(ModelPurpose::Skill)).await,
        Err(elo_knowledge::Error::BudgetExhausted)
    ));
    restarted
        .complete(request(ModelPurpose::Report))
        .await
        .unwrap();
    assert_eq!(
        restarted.status().await.unwrap()["cliFallback"]["budgets"]["report"]["remaining"],
        0
    );
    let next = BudgetedCliModel::new(model.clone(), &db, "account", limits, || {
        time::Date::from_calendar_date(2026, time::Month::December, 13).unwrap()
    });
    next.complete(request(ModelPurpose::Summary)).await.unwrap();
    assert_eq!(
        *model.purposes.lock().unwrap(),
        [
            ModelPurpose::Summary,
            ModelPurpose::Report,
            ModelPurpose::Summary
        ]
    );
}

#[tokio::test]
async fn background_collection_pushes_events_and_shutdown_stops_it() {
    let dir = tempdir().unwrap();
    let runner = Arc::new(Runner::default());
    let shell = Arc::new(Shell::default());
    let at = timestamp();
    runner.set("host-a", TRANSCRIPT, user("background test", at), at, 4);
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a")];
    options.collection_interval = Some(Duration::from_millis(10));
    let module = KnowledgeModule::open(options, Some(runner.clone()), Some(shell.clone())).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !shell
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(topic, _)| topic == "status.changed")
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    module.shutdown().await.unwrap();
    let db = RawStore::open(dir.path().join("index.sqlite")).unwrap();
    assert_eq!(
        store::session(db.connection(), SESSION, None, None)
            .unwrap()
            .unwrap()
            .record_count,
        1
    );
    assert!(
        module
            .invoke_mcp(
                "kb_list_sessions",
                &json!({}),
                &McpCallerInfo::local("local")
            )
            .await
            .is_error
    );
}

#[tokio::test]
async fn evicts_raw_data_and_resumes_at_the_committed_cursor_after_restart() {
    let dir = tempdir().unwrap();
    let runner = Arc::new(Runner::default());
    let at = timestamp() - 3_600_000;
    let first = user(
        "old transcript content cannot be searched after eviction",
        at,
    );
    runner.set("host-a", TRANSCRIPT, first.clone(), at, 4);
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a")];
    options.raw_disk_cap_bytes = 1;
    let module = KnowledgeModule::open(options, Some(runner.clone()), None).unwrap();
    module.collect(None).await.unwrap();
    let local = McpCallerInfo::local("local");
    let raw = module
        .invoke_mcp(
            "kb_raw_search",
            &json!({"query":"cannot be searched"}),
            &local,
        )
        .await;
    assert!(!raw.text.contains(SESSION));
    let session = rpc(&module, "knowledge.session.get", json!({"id":SESSION})).await;
    assert_eq!(session["summary"]["rawEvicted"], true);
    assert_eq!(session["records"], json!([]));
    module.shutdown().await.unwrap();
    drop(module);

    let at = timestamp();
    runner.set(
        "host-a",
        TRANSCRIPT,
        format!("{first}{}", user("new transcript content", at)),
        at,
        4,
    );
    let mut options = KnowledgeOptions::new(dir.path(), "fixture-key");
    options.collect_hosts = vec![host("host-a")];
    options.raw_disk_cap_bytes = 0;
    let module = KnowledgeModule::open(options, Some(runner), None).unwrap();
    assert_eq!(module.collect(None).await.unwrap()["errorCount"], 0);
    let session = rpc(&module, "knowledge.session.get", json!({"id":SESSION})).await;
    assert_eq!(session["summary"]["rawEvicted"], false);
    assert_eq!(session["summary"]["evictedBefore"], true);
    assert_eq!(session["records"].as_array().unwrap().len(), 1);
    assert_eq!(session["records"][0]["text"], "new transcript content");
    module.shutdown().await.unwrap();
}

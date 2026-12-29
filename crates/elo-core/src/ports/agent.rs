use std::collections::BTreeMap;
use std::sync::Arc;

use elo_agents::AgentsModule;
use elo_agents::harness::TurnRun;
use elo_agents::model::{Prompt, ThreadBackend};
use elo_autopilot::engine::{AgentTurn, AutopilotDriver, ReviewResult, TurnOutcome};
use elo_bots::auto_mode::AutoMode;
use elo_bots::policy::{ApprovalLevel, Permission};
use elo_bots::store::AcceptanceCheck;
use elo_bots::supervisor::{
    AgentCapability, AgentReply, AgentRunRequest, BotAgentRuntime, CheckResult,
};
use elo_core_infra::LOCAL_HOST_ID;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{CommandRequest, RemoteCommandRunnerApi};
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::BoxFuture;

fn codex_effort_args(effort: Option<&str>) -> Vec<String> {
    match effort {
        None | Some("auto") => vec![],
        Some(value) => vec!["-c".into(), format!("model_reasoning_effort={value}")],
    }
}

#[test]
fn shared_codex_effort_encoding() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/agent-selection-parity.json"
    ))
    .unwrap();
    for case in cases {
        assert_eq!(
            json!(codex_effort_args(case["expected"].as_str())),
            case["args"]
        );
    }
}

#[derive(Clone)]
pub(crate) struct CoreAgentRunner {
    agents: Arc<AgentsModule>,
    runner: Arc<dyn RemoteCommandRunnerApi>,
}

pub(super) struct CodexTurn<'a> {
    pub host_id: &'a str,
    pub cwd: Option<&'a str>,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub previous_session: Option<&'a str>,
    pub prompt: String,
    pub read_only: bool,
    pub env: BTreeMap<String, String>,
}

impl CoreAgentRunner {
    pub(crate) fn new(agents: Arc<AgentsModule>, runner: Arc<dyn RemoteCommandRunnerApi>) -> Self {
        Self { agents, runner }
    }

    pub(super) async fn codex(&self, turn: CodexTurn<'_>) -> CoreResult<AgentReply> {
        self.codex_stream(turn, None).await
    }

    pub(super) async fn codex_stream(
        &self,
        turn: CodexTurn<'_>,
        on_message: Option<&mut (dyn FnMut(&str) + Send)>,
    ) -> CoreResult<AgentReply> {
        let previous = turn.previous_session.filter(|id| valid_session_id(id));
        let thread = self.agents.harness().create_thread(
            ThreadBackend::Codex,
            "codex".into(),
            previous.map(str::to_owned),
            None,
        )?;
        let sandbox = if turn.read_only {
            "read-only"
        } else {
            "workspace-write"
        };
        let mut args = vec![
            "exec".into(),
            "--json".into(),
            "--skip-git-repo-check".into(),
            // An embedded turn must not inherit user MCP servers or hooks
            // which execute outside the CLI's filesystem sandbox.
            "--ignore-user-config".into(),
            "--ignore-rules".into(),
            "-c".into(),
            format!("sandbox_mode={sandbox}"),
            "-c".into(),
            "approval_policy=never".into(),
        ];
        if let Some(model) = turn.model.filter(|model| !model.trim().is_empty()) {
            args.push(format!("--model={model}"));
        }
        args.extend(codex_effort_args(turn.effort));
        if let Some(session) = previous {
            args.extend(["resume".into(), session.to_owned()]);
        }
        args.push("-".into());

        let (_, run) = self
            .agents
            .harness()
            .begin(&thread.id, Prompt::text(&turn.prompt))?;
        let mut active = ActiveTurn(Some(run.clone()));
        let command = CommandRequest {
            host_id: turn.host_id.to_owned(),
            executable: "codex".into(),
            args,
            cwd: turn.cwd.map(str::to_owned),
            env: turn.env,
            stdin: Some(turn.prompt.into_bytes()),
            timeout_ms: Some(60 * 60 * 1000),
        };
        let result = tokio::select! {
            biased;
            () = run.cancelled() => Err(cancelled()),
            reply = self.run_codex(command, on_message) => reply,
        };
        let run = active.0.take().expect("active turn");
        if let Ok(reply) = &result {
            run.append_text("reply", &reply.text, false);
        }
        run.finish(result.as_ref().map(|_| ()).map_err(Clone::clone));
        result
    }

    async fn run_codex(
        &self,
        request: CommandRequest,
        on_message: Option<&mut (dyn FnMut(&str) + Send)>,
    ) -> CoreResult<AgentReply> {
        let mut events = CodexEvents {
            voice: on_message.is_some(),
            ..Default::default()
        };
        let mut discard = |_: &str| {};
        let on_message = on_message.unwrap_or(&mut discard);
        let output = self
            .runner
            .exec_command_stream(request, &mut |chunk| events.consume(chunk, on_message))
            .await?;
        if output.timed_out {
            return Err(CoreError::new(ErrorCode::Timeout, "Codex turn timed out"));
        }
        if !events.line.is_empty() {
            events.consume(b"\n", on_message);
        }
        if output.exit_code != Some(0) {
            return Err(CoreError::new(
                ErrorCode::IoError,
                "Codex turn failed. Check the CLI installation and sign-in on the execution host.",
            ));
        }
        if !events.completed || events.messages.is_empty() {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Codex exited without a completed reply",
            ));
        }
        Ok(AgentReply {
            text: events.messages.join("\n\n"),
            session_id: events.session_id,
        })
    }
}

#[derive(Default)]
struct CodexEvents {
    voice: bool,
    line: Vec<u8>,
    messages: Vec<String>,
    session_id: Option<String>,
    completed: bool,
}

impl CodexEvents {
    fn consume(&mut self, chunk: &[u8], on_message: &mut dyn FnMut(&str)) {
        for part in chunk.split_inclusive(|&byte| byte == b'\n') {
            self.line.extend_from_slice(part);
            if !part.ends_with(b"\n") {
                continue;
            }
            let event = serde_json::from_slice::<Value>(&self.line);
            self.line.clear();
            let Ok(mut event) = event else {
                continue;
            };
            match event["type"].as_str() {
                Some("thread.started") => {
                    self.session_id = event["thread_id"]
                        .as_str()
                        .filter(|id| valid_session_id(id))
                        .map(str::to_owned);
                }
                Some("item.updated" | "item.completed")
                    if event["item"]["type"] == "agent_message" =>
                {
                    let complete = event["type"] == "item.completed";
                    let commentary = event["item"]["phase"] == "commentary";
                    if let Value::String(text) = event["item"]["text"].take()
                        && !text.trim().is_empty()
                    {
                        if !commentary {
                            on_message(&text);
                        }
                        if complete && (!commentary || !self.voice) {
                            self.messages.push(text);
                        }
                    }
                }
                Some("turn.completed") => self.completed = true,
                _ => {}
            }
        }
    }
}

fn valid_session_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn cancelled() -> CoreError {
    CoreError::new(ErrorCode::Cancelled, "Agent turn cancelled")
}

struct ActiveTurn(Option<TurnRun>);

impl Drop for ActiveTurn {
    fn drop(&mut self) {
        if let Some(run) = self.0.take() {
            run.finish(Err(cancelled()));
        }
    }
}

pub(crate) struct CoreBotAgentRuntime(pub CoreAgentRunner);

impl BotAgentRuntime for CoreBotAgentRuntime {
    fn available_agents<'a, 'b, 'f>(
        &'a self,
        host_id: &'b str,
    ) -> BoxFuture<'f, CoreResult<Vec<AgentCapability>>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let result = self
                .0
                .runner
                .exec_command(CommandRequest {
                    host_id: host_id.to_owned(),
                    executable: "codex".into(),
                    args: vec!["--version".into()],
                    cwd: None,
                    env: BTreeMap::new(),
                    stdin: None,
                    timeout_ms: Some(5_000),
                })
                .await;
            let available = match result {
                Ok(output) => output.exit_code == Some(0) && !output.timed_out,
                Err(error) if error.code == ErrorCode::IoError => false,
                Err(error) => return Err(error),
            };
            Ok(vec![AgentCapability {
                id: "codex".into(),
                available,
                enforces_read_only: true,
                model: None,
                effort: None,
            }])
        })
    }

    fn run<'a, 'f>(
        &'a self,
        request: AgentRunRequest,
        mut cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'f, CoreResult<AgentReply>>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let read_only = request.read_only() || request.approval_level == ApprovalLevel::Ask;
            tokio::select! {
                biased;
                _ = cancel.wait_for(|value| *value) => Err(cancelled()),
                reply = self.0.codex(CodexTurn {
                    host_id: &request.host_id,
                    cwd: request.cwd.as_deref(),
                    model: request.model.as_deref(),
                    effort: request.effort.as_deref(),
                    previous_session: request.session_id.as_deref(),
                    prompt: format!("{}\n\n{}", request.system_prompt, request.task_prompt),
                    read_only,
                    env: BTreeMap::new(),
                }) => reply,
            }
        })
    }

    fn run_check<'a, 'b, 'c, 'f>(
        &'a self,
        request: &'b AgentRunRequest,
        check: &'c AcceptanceCheck,
        mut cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'f, CoreResult<CheckResult>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let command = &check.command;
            if request.permission(
                &AutoMode::default(),
                "Bash",
                &json!({"command": command}),
                Some(command),
            ) != Permission::Allow
            {
                return Err(CoreError::forbidden(
                    "The acceptance command requires user approval",
                ));
            }
            let (executable, arg) = if cfg!(windows) && request.host_id == LOCAL_HOST_ID {
                ("cmd.exe", "/C")
            } else {
                ("sh", "-c")
            };
            let output = tokio::select! {
                biased;
                _ = cancel.wait_for(|value| *value) => return Err(cancelled()),
                output = self.0.runner.exec_command(CommandRequest {
                    host_id: request.host_id.clone(),
                    executable: executable.to_owned(),
                    args: vec![arg.into(), command.clone()],
                    cwd: request.cwd.clone(),
                    env: BTreeMap::new(),
                    stdin: None,
                    timeout_ms: Some(120_000),
                }) => output?,
            };
            if output.timed_out {
                return Err(CoreError::new(
                    ErrorCode::Timeout,
                    "The acceptance command timed out",
                ));
            }
            Ok(CheckResult {
                command: command.clone(),
                exit_code: output.exit_code.unwrap_or(-1),
                output: format!(
                    "{}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                ),
            })
        })
    }
}

pub(crate) struct CoreAutopilotDriver(pub CoreAgentRunner);

impl CoreAutopilotDriver {
    async fn turn(&self, turn: &AgentTurn, backend: &str, prompt: String) -> CoreResult<String> {
        if backend != "codex" {
            return Err(CoreError::invalid_argument(format!(
                "Unsupported Autopilot backend: {backend}"
            )));
        }
        if !turn.ssh_extra_args.is_empty() {
            return Err(CoreError::forbidden(
                "The SSH runner cannot forward the Autopilot control endpoint",
            ));
        }
        tokio::select! {
            biased;
            () = turn.cancellation.cancelled() => Err(cancelled()),
            reply = self.0.codex(CodexTurn {
                host_id: turn.worktree.location.host_id(),
                cwd: Some(&turn.worktree.work_path),
                model: turn.run["model"].as_str(),
                effort: turn.run["effort"].as_str(),
                previous_session: None,
                prompt,
                read_only: turn.read_only,
                env: turn.control_env.clone(),
            }) => Ok(reply?.text),
        }
    }
}

impl AutopilotDriver for CoreAutopilotDriver {
    fn execute<'a, 'b, 'c, 'f>(
        &'a self,
        turn: &'b AgentTurn,
        plan: &'c str,
    ) -> BoxFuture<'f, CoreResult<TurnOutcome>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let backend = turn.run["backend"].as_str().unwrap_or("codex");
            let summary = self.turn(turn, backend, plan.to_owned()).await?;
            Ok(TurnOutcome {
                summary,
                ..TurnOutcome::default()
            })
        })
    }

    fn review<'a, 'b, 'f>(&'a self, turn: &'b AgentTurn) -> BoxFuture<'f, CoreResult<ReviewResult>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let backend = turn.run["backend"].as_str().unwrap_or("codex");
            let prompt = format!(
                "Review the workspace changes for this goal:\n{}\nReturn only a JSON object with a boolean changesRequested and a string findings.",
                turn.prompt
            );
            let reply = self.turn(turn, backend, prompt).await?;
            let review: Value = serde_json::from_str(&reply)
                .map_err(|_| CoreError::invalid_argument("Invalid Autopilot review reply"))?;
            Ok(ReviewResult {
                backend: backend.to_owned(),
                changes_requested: review["changesRequested"].as_bool().ok_or_else(|| {
                    CoreError::invalid_argument("Missing Autopilot review verdict")
                })?,
                findings: super::required_str(&review, "findings")?.to_owned(),
            })
        })
    }

    fn worker<'a, 'b, 'c, 'f>(
        &'a self,
        turn: &'b AgentTurn,
        worker: &'c Value,
    ) -> BoxFuture<'f, CoreResult<String>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            self.turn(
                turn,
                super::required_str(worker, "backend")?,
                turn.prompt.clone(),
            )
            .await
        })
    }
}

#[cfg(test)]
mod stream_tests {
    use super::*;

    #[test]
    fn a_partial_answer_precedes_turn_completion_and_filters_tool_output() {
        let mut events = CodexEvents {
            voice: true,
            ..Default::default()
        };
        let mut messages = Vec::new();
        for event in [
            json!({"type":"item.completed","item":{"type":"command_execution","text":"tool"}}),
            json!({"type":"item.completed","item":{"type":"agent_message","phase":"commentary","text":"<spoken_reply>draft</spoken_reply>"}}),
            json!({"type":"item.updated","item":{"type":"agent_message","text":"这里是第一句。"}}),
        ] {
            for chunk in format!("{event}\n").as_bytes().chunks(2) {
                events.consume(chunk, &mut |s| messages.push(s.to_owned()));
            }
        }
        assert_eq!(messages, ["这里是第一句。"]);
        assert!(events.messages.is_empty() && !events.completed);
    }
}

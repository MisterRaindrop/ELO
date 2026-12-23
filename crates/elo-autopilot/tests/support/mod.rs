#![allow(dead_code)]

use std::path::Path;
use std::process::Stdio;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;

use async_trait::async_trait;
use elo_autopilot::config::Language;
use elo_autopilot::engine::{
    AgentTurn, AutopilotDriver, AutopilotEngine, CreateRun, EngineDependencies, TurnOutcome,
};
use elo_autopilot::{AutopilotDatabase, AutopilotStore};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::{
    CommandOutput, CommandRequest, RemoteCommandRunnerApi, RemoteEntry, RemoteReadResult,
    ShellServicesApi,
};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

pub struct LocalRunner;

#[async_trait]
impl RemoteCommandRunnerApi for LocalRunner {
    async fn exec_command(&self, req: CommandRequest) -> CoreResult<CommandOutput> {
        let mut cmd = Command::new(&req.executable);
        cmd.args(&req.args)
            .envs(req.env)
            .stdin(if req.stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(cwd) = req.cwd {
            cmd.current_dir(cwd);
        }
        let mut child = cmd.spawn().map_err(io)?;
        if let Some(input) = req.stdin {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(&input)
                .await
                .map_err(io)?;
        }
        let result = tokio::time::timeout(
            Duration::from_millis(req.timeout_ms.unwrap_or(30_000)),
            child.wait_with_output(),
        )
        .await;
        Ok(match result {
            Ok(result) => {
                let output = result.map_err(io)?;
                CommandOutput {
                    exit_code: output.status.code(),
                    stdout: output.stdout,
                    stderr: output.stderr,
                    timed_out: false,
                }
            }
            Err(_) => CommandOutput {
                exit_code: None,
                stdout: vec![],
                stderr: vec![],
                timed_out: true,
            },
        })
    }

    async fn list_directory(
        &self,
        _: &str,
        _: &str,
        _: bool,
        _: Option<i64>,
        _: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        Err(CoreError::internal("Unexpected directory request"))
    }

    async fn read_file_chunk(
        &self,
        _: &str,
        _: &str,
        _: u64,
        _: usize,
    ) -> CoreResult<RemoteReadResult> {
        Err(CoreError::internal("Unexpected file request"))
    }
}

fn io(error: std::io::Error) -> CoreError {
    CoreError::new(ErrorCode::IoError, error.to_string())
}

pub async fn git(path: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(path)
        .env("GIT_AUTHOR_NAME", "Fixture")
        .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
        .env("GIT_COMMITTER_NAME", "Fixture")
        .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .unwrap()
        .trim_end_matches(['\r', '\n'])
        .into()
}

pub async fn init_git(path: &Path) {
    git(path, &["init", "-q", "-b", "main"]).await;
    std::fs::write(path.join("tracked.txt"), "fixture").unwrap();
    std::fs::create_dir(path.join("nested")).unwrap();
    std::fs::write(path.join("nested/tracked.txt"), "nested").unwrap();
    std::fs::write(path.join("block"), "tracked parent").unwrap();
    std::fs::write(path.join(".gitignore"), "fixture.env\n").unwrap();
    git(path, &["add", "."]).await;
    let tree = git(path, &["write-tree"]).await;
    let initial = git(path, &["commit-tree", &tree, "-m", "Fixture"]).await;
    git(path, &["update-ref", "refs/heads/main", &initial]).await;
}

#[derive(Default)]
pub struct TestShell {
    pub calls: Mutex<Vec<(String, Value, u32)>>,
    pub hang: AtomicBool,
    pub request_dropped: AtomicUsize,
}

struct RequestLifetime<'a>(&'a AtomicUsize);
impl Drop for RequestLifetime<'_> {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

#[async_trait]
impl ShellServicesApi for TestShell {
    async fn show_notification(&self, _: &str, _: Option<&str>) -> CoreResult<()> {
        Ok(())
    }
    async fn set_badge(&self, _: &str, _: u32) -> CoreResult<()> {
        Ok(())
    }
    async fn push_panel_event(&self, _: &str, _: &str, _: Value) -> CoreResult<()> {
        Ok(())
    }
    async fn request_ui_browser_action(
        &self,
        action: &str,
        params: Value,
        timeout: u32,
    ) -> CoreResult<Value> {
        let _lifetime = RequestLifetime(&self.request_dropped);
        self.calls
            .lock()
            .unwrap()
            .push((action.into(), params.clone(), timeout));
        if self.hang.load(Ordering::SeqCst) {
            std::future::pending().await
        } else {
            Ok(match action {
                "open" => json!({"ok":true,"result":{"opened":true,"url":params["url"]}}),
                "inspect" => json!({"capture":capture()}),
                "screenshot" => json!({"dataUrl":"data:image/png;base64,aW1hZ2U="}),
                "close" => json!({"closed":true}),
                _ => panic!("Unexpected action {action}"),
            })
        }
    }
}

pub fn capture() -> Value {
    json!({
        "url":"http://127.0.0.1:4310/","selector":"button.primary","tagName":"BUTTON","textSnippet":"Submit",
        "outerHtml":"<button class='primary'>Submit</button>","computedStyles":{"color":"blue"},
        "boundingBox":{"x":20,"y":10,"width":100,"height":40},"capturedAt":"2026-12-12T12:00:00.000Z",
        "screenshotDataUrl":"data:image/png;base64,aW1hZ2U="
    })
}

pub struct StubDriver;

#[async_trait]
impl AutopilotDriver for StubDriver {
    async fn execute(&self, _: &AgentTurn, _: &str) -> CoreResult<TurnOutcome> {
        Ok(TurnOutcome {
            summary: "Work complete".into(),
            ..TurnOutcome::default()
        })
    }

    async fn worker(&self, _: &AgentTurn, worker: &Value) -> CoreResult<String> {
        Ok(format!(
            "Worker handled {}",
            worker["prompt"].as_str().unwrap()
        ))
    }
}

pub fn engine(
    path: &Path,
    shell: Arc<TestShell>,
    driver: Arc<dyn AutopilotDriver>,
    language: Language,
) -> AutopilotEngine {
    AutopilotEngine::new(EngineDependencies {
        store: AutopilotStore::new(AutopilotDatabase::in_memory().unwrap()),
        runner: Arc::new(LocalRunner),
        shell,
        driver,
        worktree_root: path.join("worktrees").to_str().unwrap().into(),
        language,
    })
}

pub fn run_input(project_id: &str, goal: &str) -> CreateRun {
    serde_json::from_value(json!({"projectId":project_id,"goal":goal})).unwrap()
}

pub async fn until(predicate: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(8), async {
        while !predicate() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("condition did not become true");
}

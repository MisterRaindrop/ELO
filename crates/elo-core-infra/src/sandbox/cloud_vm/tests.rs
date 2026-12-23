use std::collections::VecDeque;
use std::sync::Mutex;

use super::*;

#[derive(Debug)]
struct Invocation {
    executable: String,
    args: Vec<String>,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
    timeout: Duration,
}

#[derive(Default)]
struct RecordingRunner {
    calls: Mutex<Vec<Invocation>>,
    outputs: Mutex<VecDeque<CommandOutput>>,
}

impl RecordingRunner {
    fn with_outputs(outputs: impl IntoIterator<Item = CommandOutput>) -> Self {
        Self {
            outputs: Mutex::new(outputs.into_iter().collect()),
            ..Self::default()
        }
    }
}

#[async_trait]
impl VmCommandRunner for RecordingRunner {
    async fn run(
        &self,
        executable: &str,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> CoreResult<CommandOutput> {
        self.calls.lock().unwrap().push(Invocation {
            executable: executable.into(),
            args: args.to_vec(),
            cwd: cwd.to_owned(),
            env: env.clone(),
            timeout,
        });
        Ok(self
            .outputs
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected command"))
    }
}

fn output(status: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        exit_code: Some(status),
        stdout: stdout.as_bytes().into(),
        stderr: Vec::new(),
        timed_out: false,
    }
}

fn recipe() -> EnvironmentRecipe {
    let mut recipe = builtin_environment_recipe_templates().remove(0);
    recipe.lifecycle = EnvironmentLifecycle {
        create: LifecycleCommand::Config(LifecycleCommandConfig {
            command: "create".into(),
            timeout_seconds: Some(20),
            env_allowlist: vec!["ELO_WORKSPACE_ID".into()],
        }),
        suspend: Some(LifecycleCommand::Shell("suspend".into())),
        resume: Some(LifecycleCommand::Shell("resume".into())),
        destroy: LifecycleCommand::Shell("destroy".into()),
        doctor: None,
    };
    recipe
}

const CONTAINER: &str = "build finished\n{\"containerId\":\"first-id\"}\n";

#[tokio::test]
async fn complete_lifecycle_survives_reopening() {
    let state = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let manager = CloudVmManager::new(
        state.path(),
        RecordingRunner::with_outputs([output(0, "feature/branch\n"), output(0, CONTAINER)]),
    );
    let ready = manager
        .create("workspace", root.path(), &recipe())
        .await
        .unwrap();
    assert_eq!(ready.state, VmLifecycleState::Running);
    assert_eq!(
        ready.connection_info.container_id.as_deref(),
        Some("first-id")
    );
    assert_eq!(manager.record("workspace").unwrap(), Some(ready));
    {
        let calls = manager.runner.calls.lock().unwrap();
        assert_eq!(calls[0].executable, "git");
        let create = &calls[1];
        assert_eq!(create.executable, "sh");
        assert_eq!(create.args, ["-c", "create"]);
        assert_eq!(create.cwd, root.path());
        assert_eq!(create.timeout, Duration::from_secs(20));
        assert_eq!(create.env["ELO_WORKSPACE_ID"], "workspace");
        assert_eq!(create.env["ELO_BRANCH"], "feature/branch");
        assert_eq!(create.env["ELO_REPO_ROOT"], root.path().to_str().unwrap());
        assert_eq!(
            create.env["ELO_WORKTREE_PATH"],
            root.path().to_str().unwrap()
        );
        assert!(!create.env.contains_key("HOME"));
    }

    let reopened = CloudVmManager::new(
        state.path(),
        RecordingRunner::with_outputs([
            output(0, "stopped"),
            output(0, r#"{"containerId":"second-id"}"#),
            output(0, ""),
        ]),
    );
    assert_eq!(
        reopened.resume("workspace").await.unwrap_err().code,
        ErrorCode::Conflict
    );
    let suspended = reopened.suspend("workspace").await.unwrap();
    assert_eq!(suspended.state, VmLifecycleState::Suspended);
    assert_eq!(
        reopened.suspend("workspace").await.unwrap_err().code,
        ErrorCode::Conflict
    );
    let resumed = reopened.resume("workspace").await.unwrap();
    assert_eq!(resumed.state, VmLifecycleState::Running);
    assert_eq!(
        resumed.connection_info.container_id.as_deref(),
        Some("second-id")
    );
    let destroyed = reopened.destroy("workspace").await.unwrap();
    assert_eq!(destroyed.state, VmLifecycleState::Unprovisioned);
    assert_eq!(destroyed.connection_info, ConnectionInfo::default());
    assert_eq!(reopened.destroy("workspace").await.unwrap(), destroyed);
    let calls = reopened.runner.calls.lock().unwrap();
    assert_eq!(calls[0].env["ELO_CONTAINER_ID"], "first-id");
    assert_eq!(calls[2].env["ELO_CONTAINER_ID"], "second-id");
}

#[tokio::test]
async fn failure_cleans_up_and_persists_both_errors_when_rollback_fails() {
    for (provision, cleanup_ok, receipt) in [
        (output(5, CONTAINER), true, "first-id"),
        (output(0, "missing receipt"), true, ""),
        (output(5, CONTAINER), false, "first-id"),
    ] {
        let state = tempfile::tempdir().unwrap();
        let manager = CloudVmManager::new(
            state.path(),
            RecordingRunner::with_outputs([
                provision,
                output(if cleanup_ok { 0 } else { 7 }, ""),
                output(0, ""),
            ]),
        );
        let paths = WorkspaceEnvironmentPaths {
            repo_root: "/repo".into(),
            worktree_path: "/worktree".into(),
            branch: "topic".into(),
        };
        assert!(
            manager
                .create_in_worktree("workspace", paths.clone(), &recipe())
                .await
                .is_err()
        );
        let record = manager.record("workspace").unwrap().unwrap();
        assert_eq!(record.state, VmLifecycleState::Error);
        assert_eq!(
            record.last_error.unwrap().contains("cleanup failed"),
            !cleanup_ok
        );
        {
            let calls = manager.runner.calls.lock().unwrap();
            assert_eq!(calls[1].args, ["-c", "destroy"]);
            assert_eq!(calls[1].env["ELO_CONTAINER_ID"], receipt);
            assert_eq!(calls[1].env["ELO_WORKTREE_PATH"], "/worktree");
        }
        if !cleanup_ok {
            assert_eq!(
                manager
                    .create_in_worktree("workspace", paths, &recipe())
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::Conflict
            );
        }
        assert_eq!(
            manager.destroy("workspace").await.unwrap().state,
            VmLifecycleState::Unprovisioned
        );
    }
}

#[tokio::test]
async fn diagnoses_cli_and_user_command_failures_and_locks_each_workspace() {
    let state = tempfile::tempdir().unwrap();
    let manager = CloudVmManager::new(
        state.path(),
        RecordingRunner::with_outputs([output(0, ""), output(3, "")]),
    );
    let other = CloudVmManager::new(state.path(), RecordingRunner::default());
    let mut recipe = recipe();
    assert!(manager.doctor(&recipe).await[0].passed);
    recipe.lifecycle.doctor = Some(LifecycleCommand::Shell("check".into()));
    let checks = manager.doctor(&recipe).await;
    assert!(!checks[0].passed);
    assert!(checks[0].message.contains("status 3"));
    let guard = manager.lock("one").unwrap();
    assert!(other.lock("two").is_ok());
    assert_eq!(
        other.destroy("one").await.unwrap_err().code,
        ErrorCode::Conflict
    );
    drop(guard);
    assert!(other.lock("one").is_ok());
    assert!(manager.record("../escape").is_err());
    let calls = manager.runner.calls.lock().unwrap();
    assert_eq!(calls[0].executable, "docker");
    assert_eq!(calls[0].args, ["--version"]);
    assert_eq!(calls[1].args, ["-c", "check"]);
}

#[tokio::test]
async fn cancelled_create_keeps_running_through_cleanup() {
    use tokio::sync::Notify;

    #[derive(Default)]
    struct InterruptedCreate {
        started: Notify,
        finish: Notify,
        cleanup: Notify,
    }

    #[async_trait]
    impl VmCommandRunner for InterruptedCreate {
        async fn run(
            &self,
            _program: &str,
            args: &[String],
            _cwd: &Path,
            _env: &BTreeMap<String, String>,
            _timeout: Duration,
        ) -> CoreResult<CommandOutput> {
            match args[1].as_str() {
                "create" => {
                    self.started.notify_one();
                    self.finish.notified().await;
                    Ok(output(1, ""))
                }
                "destroy" => {
                    self.cleanup.notify_one();
                    Ok(output(0, ""))
                }
                _ => panic!("Unexpected command"),
            }
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let manager = CloudVmManager::new(dir.path(), InterruptedCreate::default());
    let worker = manager.worker();
    let request = tokio::spawn(async move {
        worker
            .create_in_worktree(
                "id",
                WorkspaceEnvironmentPaths {
                    repo_root: "/repo".into(),
                    worktree_path: "/worktree".into(),
                    branch: "main".into(),
                },
                &recipe(),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), manager.runner.started.notified())
        .await
        .unwrap();
    assert_eq!(
        manager.record("id").unwrap().unwrap().state,
        VmLifecycleState::Creating
    );
    assert_eq!(
        manager.destroy("id").await.unwrap_err().code,
        ErrorCode::Conflict
    );
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    manager.runner.finish.notify_one();
    tokio::time::timeout(Duration::from_secs(2), manager.runner.cleanup.notified())
        .await
        .unwrap();
    assert_eq!(
        manager.record("id").unwrap().unwrap().state,
        VmLifecycleState::Error
    );
    assert_eq!(
        manager.destroy("id").await.unwrap().state,
        VmLifecycleState::Unprovisioned
    );
}

#[test]
fn parses_receipts_by_connection_and_rejects_invalid_fields() {
    for (receipt, connection) in [
        (CONTAINER, EnvironmentConnection::DockerExec),
        (
            r#"{"sshHost":"2001:db8::1","sshPort":2222,"sshUser":"dev"}"#,
            EnvironmentConnection::Ssh,
        ),
        (
            r#"{"serveUrl":"https://example.com/workspace"}"#,
            EnvironmentConnection::EloServe,
        ),
    ] {
        assert!(
            parse_connection_receipt(receipt.as_bytes(), connection).is_ok(),
            "{receipt}"
        );
    }
    for receipt in [
        "{}",
        "{\n\"containerId\":\"cid\"\n}",
        r#"{"containerId":"--flag"}"#,
        r#"{"containerId":"cid","sshPort":0}"#,
    ] {
        assert!(
            parse_connection_receipt(receipt.as_bytes(), EnvironmentConnection::DockerExec)
                .is_err(),
            "{receipt}"
        );
    }
}

#[test]
fn parses_named_contract_sections_and_preserves_legacy_defaults() {
    let source = r#"version: 1
name: Test
workspace:
  setupCommands: [install tools]
environments:
  Docker.local:
    label: Docker
    provider: docker
    connection: docker-exec
    lifecycle:
      create:
        command: 'docker run # literal'
        timeoutSeconds: 120
        envAllowlist:
          - DOCKER_HOST
          - 'HOME'
      destroy: docker rm
    default: true
hibernation:
  enabled: true
  idleMinutes: 9999
"#;
    let parsed = parse_project_environment_settings(source).unwrap();
    let recipe = &parsed.environments["Docker.local"];
    assert_eq!(recipe.id, "Docker.local");
    assert_eq!(recipe.lifecycle.create.script(), "docker run # literal");
    assert_eq!(recipe.lifecycle.create.timeout_seconds(), 120);
    assert_eq!(
        recipe.lifecycle.create.env_allowlist(),
        ["DOCKER_HOST", "HOME"]
    );
    assert!(recipe.default);
    assert_eq!(
        parsed.hibernation,
        ProjectHibernationSettings {
            enabled: true,
            idle_minutes: 1440
        }
    );
    assert_eq!(
        parse_project_environment_settings("version: 1\nname: Legacy\n").unwrap(),
        ProjectEnvironmentSettings::default()
    );
    for invalid in [
        source.replace("Docker.local:", "\"invalid/id\":"),
        source.replace("label: Docker", "id: mismatched\n    label: Docker"),
        source.replace("      destroy: docker rm\n", ""),
        source.replace("docker rm", "\"bad\\tcommand\""),
        source.replace("- DOCKER_HOST", "- KEY=value"),
        source.replace("timeoutSeconds: 120", "timeoutSeconds: 0"),
    ] {
        assert!(
            parse_project_environment_settings(&invalid).is_err(),
            "{invalid}"
        );
    }
}

#[test]
fn builtin_recipes_use_executable_single_line_commands() {
    let presets = builtin_environment_recipe_templates();
    assert_eq!(
        presets
            .iter()
            .map(|recipe| recipe.id.as_str())
            .collect::<Vec<_>>(),
        ["docker", "devcontainer", "modal", "fly", "ssh"]
    );
    for recipe in presets {
        recipe.validate().unwrap();
    }
}

use super::{
    EnvironmentConnection, EnvironmentLifecycle, EnvironmentProvider, EnvironmentRecipe,
    LifecycleCommand, LifecycleCommandConfig,
};

fn command(script: &str, env: &[&str]) -> LifecycleCommand {
    LifecycleCommand::Config(LifecycleCommandConfig {
        command: script.into(),
        timeout_seconds: None,
        env_allowlist: env.iter().map(|name| (*name).into()).collect(),
    })
}

fn docker_env() -> &'static [&'static str] {
    &[
        "HOME",
        "DOCKER_HOST",
        "DOCKER_CONTEXT",
        "DOCKER_CONFIG",
        "DOCKER_TLS_VERIFY",
        "DOCKER_CERT_PATH",
    ]
}

fn container_lifecycle(create: &str, doctor: &str) -> EnvironmentLifecycle {
    let env = docker_env();
    EnvironmentLifecycle {
        create: command(create, env),
        suspend: Some(command(
            r#"docker stop -- "${ELO_CONTAINER_ID:?}" >&2"#,
            env,
        )),
        resume: Some(command(
            r#"docker start -- "${ELO_CONTAINER_ID:?}" >&2"#,
            env,
        )),
        destroy: command(
            r#"ids=$(docker ps -aq --filter "label=elo.workspace.id=$ELO_WORKSPACE_ID") && for id in $ids; do docker rm -f -- "$id" >&2 || exit; done"#,
            env,
        ),
        doctor: Some(command(doctor, env)),
    }
}

/// Copy a preset into the project's environment recipes. The cloud presets use
/// the operator's existing app, image and credentials:
///
/// - Modal: `MODAL_APP`, `MODAL_IMAGE`, and optionally `MODAL_SERVE_PORT`.
///   The image provides `/usr/local/bin/start-elo-serve`, serving authenticated
///   traffic on the selected port (default 8080).
/// - Fly.io: `FLY_APP`, `FLY_IMAGE`, and optionally `FLY_SSH_USER`.
///   The image runs sshd and the host has a route to the Fly private network.
/// - Plain SSH: `SSH_HOST`, with optional `SSH_USER` and `SSH_PORT`.
///   Destroy detaches the workspace from the external server.
pub fn builtin_environment_recipe_templates() -> Vec<EnvironmentRecipe> {
    use EnvironmentConnection::{DockerExec, EloServe};
    use EnvironmentProvider::{Devcontainer, Docker, Fly, Modal, Ssh};

    let docker = container_lifecycle(
        r#"id=$(docker run -d --name "elo-$ELO_WORKSPACE_ID" --label "elo.workspace.id=$ELO_WORKSPACE_ID" --mount "type=bind,source=$ELO_WORKTREE_PATH,target=/workspace" -w /workspace alpine:3 sleep infinity) && printf '{"containerId":"%s"}\n' "$id""#,
        "docker info",
    );
    let devcontainer = container_lifecycle(
        r#"devcontainer up --workspace-folder "$ELO_WORKTREE_PATH" --id-label "elo.workspace.id=$ELO_WORKSPACE_ID""#,
        "devcontainer --version && docker info",
    );

    let modal_env = [
        "HOME",
        "MODAL_TOKEN_ID",
        "MODAL_TOKEN_SECRET",
        "MODAL_PROFILE",
        "MODAL_ENVIRONMENT",
        "MODAL_APP",
        "MODAL_IMAGE",
        "MODAL_SERVE_PORT",
    ];
    let modal = EnvironmentLifecycle {
        create: command(
            r#"python3 -c 'import json, os, modal; app = modal.App.lookup(os.environ["MODAL_APP"]); port = int(os.getenv("MODAL_SERVE_PORT", "8080")); sb = modal.Sandbox.create("/usr/local/bin/start-elo-serve", app=app, image=modal.Image.from_registry(os.environ["MODAL_IMAGE"]), name="elo-" + os.environ["ELO_WORKSPACE_ID"], encrypted_ports=[port], readiness_probe=modal.Probe.with_tcp(port)); sb.wait_until_ready(); print(json.dumps({"serveUrl": sb.tunnels()[port].url}))'"#,
            &modal_env,
        ),
        suspend: None,
        resume: None,
        destroy: command(
            r#"python3 -c 'import os, modal; exec("try:\n sb = modal.Sandbox.from_name(os.environ[\"MODAL_APP\"], \"elo-\" + os.environ[\"ELO_WORKSPACE_ID\"])\nexcept modal.exception.NotFoundError:\n pass\nelse:\n sb.terminate()")'"#,
            &modal_env,
        ),
        doctor: Some(command(
            r#"python3 -c 'import os, modal; modal.App.lookup(os.environ["MODAL_APP"]); assert os.environ["MODAL_IMAGE"]'"#,
            &modal_env,
        )),
    };

    let fly_env = [
        "HOME",
        "FLY_API_TOKEN",
        "FLY_APP",
        "FLY_IMAGE",
        "FLY_SSH_USER",
    ];
    let fly_machine = r#"machines=$(flyctl machine list -a "${FLY_APP:?}" --json) && id=$(printf '%s\n' "$machines" | jq -r --arg name "elo-$ELO_WORKSPACE_ID" '.[] | select(.name == $name) | .id')"#;
    let fly = EnvironmentLifecycle {
        create: command(
            &format!(
                r#"flyctl machine run -a "${{FLY_APP:?}}" --name "elo-$ELO_WORKSPACE_ID" -- "${{FLY_IMAGE:?}}" >&2 && {fly_machine} && test -n "$id" && flyctl machine status "$id" -a "$FLY_APP" --json | jq -ce --arg user "${{FLY_SSH_USER:-root}}" 'select(.private_ip != null) | {{sshHost: .private_ip, sshUser: $user}}'"#
            ),
            &fly_env,
        ),
        suspend: Some(command(
            &format!(
                r#"{fly_machine} && test -n "$id" && flyctl machine stop "$id" -a "$FLY_APP" >&2"#
            ),
            &fly_env,
        )),
        resume: Some(command(
            &format!(
                r#"{fly_machine} && test -n "$id" && flyctl machine start "$id" -a "$FLY_APP" >&2"#
            ),
            &fly_env,
        )),
        destroy: command(
            &format!(
                r#"{fly_machine} && {{ test -z "$id" || flyctl machine destroy "$id" -a "$FLY_APP" --force >&2; }}"#
            ),
            &fly_env,
        ),
        doctor: Some(command(
            r#"command -v jq && test -n "${FLY_IMAGE:?}" && flyctl machine list -a "${FLY_APP:?}" --json"#,
            &fly_env,
        )),
    };

    let ssh_env = ["HOME", "SSH_AUTH_SOCK", "SSH_HOST", "SSH_USER", "SSH_PORT"];
    let ssh = EnvironmentLifecycle {
        create: command(
            r#"dest="${SSH_USER:+$SSH_USER@}${SSH_HOST:?}"; ssh -o BatchMode=yes -o ConnectTimeout=8 -p "${SSH_PORT:-22}" -- "$dest" true >&2 && python3 -c 'import json, os; print(json.dumps({"sshHost": os.environ["SSH_HOST"], "sshUser": os.getenv("SSH_USER"), "sshPort": int(os.getenv("SSH_PORT", "22"))}))'"#,
            &ssh_env,
        ),
        suspend: None,
        resume: None,
        destroy: LifecycleCommand::Shell(":".into()),
        doctor: Some(command("ssh -V && command -v python3", &ssh_env)),
    };

    [
        ("docker", "Docker", Docker, DockerExec, docker),
        (
            "devcontainer",
            "DevContainer",
            Devcontainer,
            DockerExec,
            devcontainer,
        ),
        ("modal", "Modal", Modal, EloServe, modal),
        ("fly", "Fly.io", Fly, EnvironmentConnection::Ssh, fly),
        ("ssh", "Plain SSH", Ssh, EnvironmentConnection::Ssh, ssh),
    ]
    .into_iter()
    .map(
        |(id, label, provider, connection, lifecycle)| EnvironmentRecipe {
            id: id.into(),
            label: label.into(),
            provider,
            connection,
            lifecycle,
            auto_suspend_idle_minutes: None,
            default: false,
        },
    )
    .collect()
}

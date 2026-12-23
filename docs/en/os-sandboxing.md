# OS sandboxing

[Home](../../README.md) · [Simplified Chinese](../zh-CN/os-sandboxing.md)

ELO's OS sandbox engine prepares commands for execution on the host that runs the task. On macOS it uses Seatbelt. On Linux it uses bubblewrap. It can also route execution to an explicitly selected, already running Dev Container. The engine is available to launchers through `src/main/sandbox/index.ts`. Policy selection in the desktop UI and wiring into session and Bot launchers are Wave 2 integration work.

## Policy

Pass a `SandboxProfile` to `wrapCommand()`. This example allows the command to build inside the workspace with networking disabled.

```ts
const profile: SandboxProfile = {
  mode: "workspace-write",
  backend: "auto",
  required: true,
  workspaceRoot: "/path/to/worktree",
  additionalReadPaths: ["/path/to/toolchain"],
  denyReadPaths: [".env.local"],
  networkAccess: "none",
  envAllowlist: ["PATH", "HOME", "LANG", "TMPDIR"],
};
```

| Field | Behavior |
| --- | --- |
| `mode` | `off` returns the original command. `read-only` grants no host writes in the workspace. `workspace-write` enables workspace writes and explicit write grants. |
| `backend` | `auto` selects a usable host OS sandbox. `seatbelt` and `bubblewrap` select a specific host backend. `devcontainer` selects container-managed execution. `none` disables wrapping. |
| `required` | Use `true` when sandboxing is mandatory. Disabled or unavailable OS isolation fails before the command launches. An optional `auto` policy can return `backend: "none"` with a `fallbackReason`. An unavailable explicit backend raises an error. |
| `workspaceRoot` | Existing workspace directory. Relative roots resolve against the launcher's working directory. |
| `additionalReadPaths`, `additionalWritePaths` | Extend access to named paths. Relative grants resolve against the workspace, and `~/` expands to the host user's home directory. Write grants apply in `workspace-write` mode. Linux bind sources must exist. |
| `denyReadPaths` | Adds exclusions to `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, `~/.config/gh`, and `~/.kube`. Exclusions take precedence over OS backend grants. |
| `networkAccess` | `none` is the default for an active OS sandbox. Use `loopback` for a local MCP endpoint or proxy and `full` when the task needs unrestricted networking. |
| `envAllowlist` | Filters the environment supplied to the launcher by exact variable name. An empty list forwards no inherited values. If omitted, the launcher environment is inherited. |

## macOS Seatbelt

The engine probes `/usr/bin/sandbox-exec` by applying a profile to a short-lived process. The generated SBPL starts with `(deny default)` and allows reads of system tools and libraries, the workspace and declared paths. Credential exclusions also block writes and executable mappings in excluded paths. In `workspace-write` mode, the engine allocates a private temporary directory and grants writes there, in the workspace and in explicitly writable paths. In `read-only` mode, it emits no file write grants.

`loopback` allows localhost IP endpoints on the Mac. `full` enables host networking. Availability depends on macOS and the process that launches ELO. A parent sandbox can prevent Seatbelt profile application even when the executable is present.

## Linux bubblewrap

Install `bwrap` on the execution host. The probe tests namespace and sandbox setup instead of relying on a version string. The host must permit unprivileged user namespaces and provide a bubblewrap build that supports `--disable-userns`.

The sandbox uses read-only mounts for `/usr`, `/bin`, `/lib`, `/lib64` and `/etc` as present, plus its own `/tmp`, `/proc` and `/dev`. Linux installations that link `/bin` and library directories into `/usr` retain those symlinks in the sandbox. The workspace is mounted read-only or read/write according to the policy. The engine overlays exposed denied files and directories inside the mount namespace. Temporary files in the private `/tmp` are available in both modes.

`none` uses a separate network namespace and blocks network socket creation with seccomp. `loopback` uses that namespace and allows IP sockets within it, so an MCP endpoint or proxy must run inside the same namespace. `full` shares the host network namespace. Restricted networking currently supports native Linux x64 and arm64 processes.

## Dev Container

Install the Dev Container CLI, then start a trusted development container separately. ELO looks for `.devcontainer/devcontainer.json` followed by `.devcontainer.json`, accepts JSONC comments and trailing commas, and uses `devcontainer exec --workspace-folder`. If the launcher supplies `containerId`, ELO checks that the Docker target is running and uses `docker exec`.

The running container defines its mounts, network, user, and container environment. To opt in through the manager, use `backend: "devcontainer"`, `mode: "workspace-write"`, `networkAccess: "full"`, and `required: false`, with no host path overrides. The environment allowlist applies to the host CLI process. Container variables still come from the container and its configuration.

## Threat model

OS profiles limit filesystem access and networking for a launched process and its children. Use `required: true` where an unsandboxed launch would violate the task policy. The process can consume any credential data already present in allowed files, approved environment variables, or inherited descriptors. File exclusions apply to paths. Separate copies and hard links to the same contents under another allowed name remain readable. Configure paths and mount sources from trusted launcher state and keep them stable between preparation and execution. A reachable proxy can act with its own permissions.

A Dev Container inherits the privileges of the running container. Review its image, startup configuration, writable host mounts, runtime socket mounts and network before using it for a task. These wrappers provide no resource quotas or VM isolation.

## Launcher integration

Run `detectCapabilities()` on the execution host. Pass `wrapCommand()` a command and argument array, then launch its returned `command`, `args`, `cwd` and `env` directly. Append any `extraStdio` entries after stdin, stdout and stderr. The restricted Linux backend passes a seccomp filter at descriptor 3. Invoke `cleanup()` after exit or if launch fails. Treat a wrapper startup error as a launch failure, and surface `fallbackReason` if an optional policy returns an unwrapped command.

The macOS test invokes the real Seatbelt binary and checks that a write inside a workspace succeeds, a write to its sibling fails, and read-only mode denies workspace writes. It skips on non-macOS hosts and when the parent sandbox blocks even a permissive Seatbelt probe.

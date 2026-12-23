# Project contract

Commit `elo.yaml` at the repository root to share ELO project settings with contributors and CI. ELO looks for the closest file from the current directory and stops at the Git checkout root, including linked worktrees.

## Create and check a contract

```sh
elo init
elo validate
elo validate --json
elo doctor
elo diagnose --out elo-diagnostics.md
elo run --headless
```

`elo init` creates a commented contract in the current Git checkout. It writes to the current directory outside Git. Use `--force` to replace an existing contract. `elo validate [path]` accepts a contract file or directory and reports the line and field for invalid input.

The CLI runs under Node.js 24 or later. When working from a source checkout, run `npm ci` and `npm run build:app`, then substitute `node /path/to/checkout/out/main/moshi-cli.js` for `elo` in the examples.

## Version 1 example

```yaml
version: 1
name: Example service
description: Shared setup and checks for the service

workspace:
  defaultBranch: main
  setupCommands:
    - npm ci
  worktreeCopyFiles:
    - config/example.json

agents:
  default: codex
  allowed: [codex, claude, example.local]
  custom: [example.local]

verify:
  commands:
    - npm run typecheck
    - npm test
  timeoutSeconds: 120

sandbox:
  mode: off
  network: full
  additionalReadPaths: []
  additionalWritePaths: []

mcp:
  servers:
    local-tools:
      transport: stdio
      command: node
      args: [tools/mcp-server.js]
      env:
        SERVICE_TOKEN: "${SERVICE_TOKEN}"
    local-http:
      transport: http
      url: http://127.0.0.1:3000/mcp
      headers:
        Authorization: "Bearer ${MCP_AUTH_TOKEN}"
```

| Field | Meaning |
| --- | --- |
| `version`, `name`, `description` | The version must be the integer `1`, the name is required, and the description is optional. |
| `workspace` | Setup shell commands, worktree copy paths relative to the repository, and the project's default branch. |
| `agents` | The preferred agent, optional allowlist, and IDs of custom agents already registered in the runtime. Include the preferred agent in the allowlist when one is set. |
| `verify` | Ordered verification shell commands and an optional per-command timeout in seconds. The timeout defaults to 600 and accepts integers from 1 to 86400. |
| `sandbox` | A filesystem mode of `off`, `read-only`, or `workspace-write` and a network mode of `none`, `loopback`, or `full`. Additional read and write paths describe exceptions for consumers that enforce the policy. |
| `mcp.servers` | A map from server ID to a local `stdio` process or an `http` endpoint. |

All top-level sections other than `version` and `name` are optional. The YAML subset supports space-indented mappings, scalar lists in block or bracket form, comments, single- and double-quoted strings, and empty lists and maps. Quote strings that could be read as numbers, booleans, or YAML syntax. Duplicate keys, unknown fields, aliases, anchors, tags, block scalars, and multiple documents produce validation errors.

## MCP credentials

Use `${ENV_VAR}` references for stdio `env` values, HTTP `headers` values, and credential-bearing command arguments. HTTP headers may prefix a reference with `Bearer ` or `Basic `. HTTP endpoint URLs must use HTTP or HTTPS and exclude user info, query strings, and fragments. Inject credentials through the environment of the process that consumes the contract. Validation checks reference syntax without expanding it or reading credential values.

## Headless verification and diagnostics

`elo run --headless [path]` runs only `verify.commands` from the contract's directory. It stops at the first failed check and exits with that check's status. A timed-out check exits with status 124. Run shell commands only from a contract you trust. Headless verification uses host permissions and rejects sandbox settings that require enforcement. Project setup, agent selection, and MCP configuration are available as declarations in the loaded contract.

`elo doctor` reports Node, Git, agents found on `PATH`, the host sandbox probe, and contract validity. It exits nonzero for unsupported Node, missing Git, or an invalid contract. Missing optional tools or a missing contract are reported in the results. With `--json`, read `result.healthy` from the response.

`elo diagnose` prints a Markdown report to stdout. Pass `--out <file>` to write it, or choose a `.json` filename for a JSON file. Existing files are protected against overwrites. The report contains environment versions, language, sandbox status, contract status, and up to 100 sanitized lines from a recent daemon log. Logs larger than 1 MiB are omitted. Inspect the report before attaching it to an issue.

import { useMemo, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { environmentRecipeSchema, type EnvironmentRecipe } from "../../../shared/project-contract";
import { SettingsGroupCard } from "./orca-settings-controls";
import "./cloud-vm-settings.css";

export type EnvironmentProvider = EnvironmentRecipe["provider"];
export type EnvironmentConnection = EnvironmentRecipe["connection"];
export type LifecycleCommand = EnvironmentRecipe["lifecycle"]["create"];

export interface CloudVmRecipeEntry extends Omit<EnvironmentRecipe, "id"> {
  id: string;
}

export interface EnvironmentDiagnostic {
  check: string;
  passed: boolean;
  message: string;
}

export interface CloudVmTemplatePreset {
  recipe: CloudVmRecipeEntry;
  requiredEnv: readonly string[];
  note: Record<Language, string>;
}

export type CloudVmInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export interface CloudVmEnvironmentsSectionProps {
  language: Language;
  /** Configured `elo.yaml` `environments` recipes (record keyed by recipe ID or array). */
  recipes?: Readonly<Record<string, EnvironmentRecipe>> | readonly CloudVmRecipeEntry[];
  workspaceRoot?: string;
  invoke?: CloudVmInvoke;
  /** Optional custom doctor runner (overrides IPC `cloudVm:doctor`). */
  onRunDoctor?: (recipe: CloudVmRecipeEntry) => Promise<EnvironmentDiagnostic[]>;
}

export const CLOUD_VM_CHANNELS = {
  doctor: "cloudVm:doctor",
  clipboardWriteText: "clipboard:write-text",
} as const;

const DOCKER_ENV_ALLOWLIST = [
  "HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
];

const MODAL_ENV_ALLOWLIST = [
  "HOME",
  "MODAL_TOKEN_ID",
  "MODAL_TOKEN_SECRET",
  "MODAL_PROFILE",
  "MODAL_ENVIRONMENT",
  "MODAL_APP",
  "MODAL_IMAGE",
  "MODAL_SERVE_PORT",
];

const FLY_ENV_ALLOWLIST = [
  "HOME",
  "FLY_API_TOKEN",
  "FLY_APP",
  "FLY_IMAGE",
  "FLY_SSH_USER",
];

const SSH_ENV_ALLOWLIST = [
  "HOME",
  "SSH_AUTH_SOCK",
  "SSH_HOST",
  "SSH_USER",
  "SSH_PORT",
];

const FLY_MACHINE_LOOKUP =
  `machines=$(flyctl machine list -a "\${FLY_APP:?}" --json) && id=$(printf '%s\\n' "$machines" | jq -r --arg name "elo-$ELO_WORKSPACE_ID" '.[] | select(.name == $name) | .id')`;

/** Built-in BYO Cloud VM & DevContainer presets mirroring `crates/elo-core-infra/src/sandbox/cloud_vm/templates.rs`. */
export const BUILTIN_CLOUD_VM_TEMPLATES: readonly CloudVmTemplatePreset[] = [
  {
    recipe: {
      id: "docker",
      label: "Docker",
      provider: "docker",
      connection: "docker-exec",
      lifecycle: {
        create: {
          command: `id=$(docker run -d --name "elo-$ELO_WORKSPACE_ID" --label "elo.workspace.id=$ELO_WORKSPACE_ID" --mount "type=bind,source=$ELO_WORKTREE_PATH,target=/workspace" -w /workspace alpine:3 sleep infinity) && printf '{"containerId":"%s"}\\n' "$id"`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        suspend: {
          command: `docker stop -- "\${ELO_CONTAINER_ID:?}" >&2`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        resume: {
          command: `docker start -- "\${ELO_CONTAINER_ID:?}" >&2`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        destroy: {
          command: `ids=$(docker ps -aq --filter "label=elo.workspace.id=$ELO_WORKSPACE_ID") && for id in $ids; do docker rm -f -- "$id" >&2 || exit; done`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        doctor: {
          command: "docker info",
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
      },
      autoSuspendIdleMinutes: 30,
      default: false,
    },
    requiredEnv: ["DOCKER_HOST (optional)"],
    note: {
      en: "Mounts the active worktree into a local or remote Docker container and connects over docker exec.",
      "zh-CN": "将当前工作树挂载到本地或远程 Docker 容器，并通过 docker exec 连接。",
    },
  },
  {
    recipe: {
      id: "devcontainer",
      label: "DevContainer",
      provider: "devcontainer",
      connection: "docker-exec",
      lifecycle: {
        create: {
          command: `devcontainer up --workspace-folder "$ELO_WORKTREE_PATH" --id-label "elo.workspace.id=$ELO_WORKSPACE_ID"`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        suspend: {
          command: `docker stop -- "\${ELO_CONTAINER_ID:?}" >&2`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        resume: {
          command: `docker start -- "\${ELO_CONTAINER_ID:?}" >&2`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        destroy: {
          command: `ids=$(docker ps -aq --filter "label=elo.workspace.id=$ELO_WORKSPACE_ID") && for id in $ids; do docker rm -f -- "$id" >&2 || exit; done`,
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
        doctor: {
          command: "devcontainer --version && docker info",
          envAllowlist: DOCKER_ENV_ALLOWLIST,
        },
      },
      autoSuspendIdleMinutes: 30,
      default: false,
    },
    requiredEnv: ["devcontainer CLI", "Docker daemon"],
    note: {
      en: "Builds and boots the repository's .devcontainer/devcontainer.json using the DevContainer CLI.",
      "zh-CN": "使用 DevContainer CLI 构建并启动仓库中的 .devcontainer/devcontainer.json 环境。",
    },
  },
  {
    recipe: {
      id: "modal",
      label: "Modal",
      provider: "modal",
      connection: "elo-serve",
      lifecycle: {
        create: {
          command: `python3 -c 'import json, os, modal; app = modal.App.lookup(os.environ["MODAL_APP"]); port = int(os.getenv("MODAL_SERVE_PORT", "8080")); sb = modal.Sandbox.create("/usr/local/bin/start-elo-serve", app=app, image=modal.Image.from_registry(os.environ["MODAL_IMAGE"]), name="elo-" + os.environ["ELO_WORKSPACE_ID"], encrypted_ports=[port], readiness_probe=modal.Probe.with_tcp(port)); sb.wait_until_ready(); print(json.dumps({"serveUrl": sb.tunnels()[port].url}))'`,
          envAllowlist: MODAL_ENV_ALLOWLIST,
        },
        destroy: {
          command: `python3 -c 'import os, modal; exec("try:\\n sb = modal.Sandbox.from_name(os.environ[\\"MODAL_APP\\"], \\"elo-\\" + os.environ[\\"ELO_WORKSPACE_ID\\"])\\nexcept modal.exception.NotFoundError:\\n pass\\nelse:\\n sb.terminate()")'`,
          envAllowlist: MODAL_ENV_ALLOWLIST,
        },
        doctor: {
          command: `python3 -c 'import os, modal; modal.App.lookup(os.environ["MODAL_APP"]); assert os.environ["MODAL_IMAGE"]'`,
          envAllowlist: MODAL_ENV_ALLOWLIST,
        },
      },
      default: false,
    },
    requiredEnv: ["MODAL_APP", "MODAL_IMAGE", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"],
    note: {
      en: "Spins up a Modal Sandbox running /usr/local/bin/start-elo-serve and connects over an encrypted elo-serve tunnel.",
      "zh-CN": "启动运行 /usr/local/bin/start-elo-serve 的 Modal Sandbox，并通过加密 elo-serve 隧道连接。",
    },
  },
  {
    recipe: {
      id: "fly",
      label: "Fly.io",
      provider: "fly",
      connection: "ssh",
      lifecycle: {
        create: {
          command: `flyctl machine run -a "\${FLY_APP:?}" --name "elo-$ELO_WORKSPACE_ID" -- "\${FLY_IMAGE:?}" >&2 && ${FLY_MACHINE_LOOKUP} && test -n "$id" && flyctl machine status "$id" -a "$FLY_APP" --json | jq -ce --arg user "\${FLY_SSH_USER:-root}" 'select(.private_ip != null) | {sshHost: .private_ip, sshUser: $user}'`,
          envAllowlist: FLY_ENV_ALLOWLIST,
        },
        suspend: {
          command: `${FLY_MACHINE_LOOKUP} && test -n "$id" && flyctl machine stop "$id" -a "$FLY_APP" >&2`,
          envAllowlist: FLY_ENV_ALLOWLIST,
        },
        resume: {
          command: `${FLY_MACHINE_LOOKUP} && test -n "$id" && flyctl machine start "$id" -a "$FLY_APP" >&2`,
          envAllowlist: FLY_ENV_ALLOWLIST,
        },
        destroy: {
          command: `${FLY_MACHINE_LOOKUP} && { test -z "$id" || flyctl machine destroy "$id" -a "$FLY_APP" --force >&2; }`,
          envAllowlist: FLY_ENV_ALLOWLIST,
        },
        doctor: {
          command: `command -v jq && test -n "\${FLY_IMAGE:?}" && flyctl machine list -a "\${FLY_APP:?}" --json`,
          envAllowlist: FLY_ENV_ALLOWLIST,
        },
      },
      autoSuspendIdleMinutes: 30,
      default: false,
    },
    requiredEnv: ["FLY_API_TOKEN", "FLY_APP", "FLY_IMAGE", "FLY_SSH_USER (optional)"],
    note: {
      en: "Provisions a Fly Machine with private-network SSH and supports full stop/start suspend and resume.",
      "zh-CN": "创建带私有网络 SSH 的 Fly Machine，支持完整的暂停与恢复生命周期。",
    },
  },
  {
    recipe: {
      id: "ssh",
      label: "Plain SSH",
      provider: "ssh",
      connection: "ssh",
      lifecycle: {
        create: {
          command: `dest="\${SSH_USER:+$SSH_USER@}\${SSH_HOST:?}"; ssh -o BatchMode=yes -o ConnectTimeout=8 -p "\${SSH_PORT:-22}" -- "$dest" true >&2 && python3 -c 'import json, os; print(json.dumps({"sshHost": os.environ["SSH_HOST"], "sshUser": os.getenv("SSH_USER"), "sshPort": int(os.getenv("SSH_PORT", "22"))}))'`,
          envAllowlist: SSH_ENV_ALLOWLIST,
        },
        destroy: ":",
        doctor: {
          command: "ssh -V && command -v python3",
          envAllowlist: SSH_ENV_ALLOWLIST,
        },
      },
      default: false,
    },
    requiredEnv: ["SSH_HOST", "SSH_USER (optional)", "SSH_PORT (optional)"],
    note: {
      en: "Attaches a worktree to an existing SSH server. Destroy safely detaches without deleting the remote machine.",
      "zh-CN": "将工作树绑定到已有 SSH 服务器；销毁操作仅解除绑定，不会删除远程机器。",
    },
  },
];

const PROVIDER_LABELS: Record<EnvironmentProvider, Record<Language, string>> = {
  docker: { en: "Docker", "zh-CN": "Docker" },
  devcontainer: { en: "DevContainer", "zh-CN": "DevContainer" },
  modal: { en: "Modal", "zh-CN": "Modal" },
  fly: { en: "Fly.io", "zh-CN": "Fly.io" },
  ssh: { en: "Plain SSH", "zh-CN": "Plain SSH" },
  custom: { en: "Custom", "zh-CN": "自定义" },
};

const CONNECTION_LABELS: Record<EnvironmentConnection, string> = {
  "docker-exec": "docker-exec",
  "elo-serve": "elo-serve",
  ssh: "ssh",
};

const LIFECYCLE_PHASES = ["create", "suspend", "resume", "destroy", "doctor"] as const;
type LifecyclePhase = (typeof LIFECYCLE_PHASES)[number];

export function formatLifecycleCommand(
  cmd: LifecycleCommand | undefined,
): { command: string; timeoutSeconds?: number; envAllowlist?: string[] } | null {
  if (!cmd) return null;
  if (typeof cmd === "string") return { command: cmd };
  return {
    command: cmd.command,
    ...(cmd.timeoutSeconds !== undefined ? { timeoutSeconds: cmd.timeoutSeconds } : {}),
    ...(cmd.envAllowlist?.length ? { envAllowlist: cmd.envAllowlist } : {}),
  };
}

export function normalizeRecipeList(
  recipes?: Readonly<Record<string, EnvironmentRecipe>> | readonly CloudVmRecipeEntry[],
): CloudVmRecipeEntry[] {
  if (!recipes) return [];
  if (Array.isArray(recipes)) {
    return recipes.map((recipe) => ({ ...recipe, id: recipe.id }));
  }
  return Object.entries(recipes).map(([id, recipe]) => ({
    ...recipe,
    id: recipe.id ?? id,
  }));
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function appendLifecycleYaml(lines: string[], phase: LifecyclePhase, cmd: LifecycleCommand | undefined): void {
  if (!cmd) return;
  if (typeof cmd === "string") {
    lines.push(`      ${phase}: ${yamlScalar(cmd)}`);
    return;
  }
  const hasExtras = cmd.timeoutSeconds !== undefined || Boolean(cmd.envAllowlist?.length);
  if (!hasExtras) {
    lines.push(`      ${phase}: ${yamlScalar(cmd.command)}`);
    return;
  }
  lines.push(`      ${phase}:`);
  lines.push(`        command: ${yamlScalar(cmd.command)}`);
  if (cmd.timeoutSeconds !== undefined) {
    lines.push(`        timeoutSeconds: ${cmd.timeoutSeconds}`);
  }
  if (cmd.envAllowlist && cmd.envAllowlist.length > 0) {
    lines.push(`        envAllowlist: [${cmd.envAllowlist.join(", ")}]`);
  }
}

/** Generate a valid, ready-to-paste `elo.yaml` `environments` snippet for a recipe. */
export function formatEnvironmentRecipeYaml(recipe: CloudVmRecipeEntry): string {
  const lines: string[] = [
    "environments:",
    `  ${recipe.id}:`,
    `    label: ${yamlScalar(recipe.label)}`,
    `    provider: ${recipe.provider}`,
    `    connection: ${recipe.connection}`,
  ];
  if (recipe.autoSuspendIdleMinutes !== undefined) {
    lines.push(`    autoSuspendIdleMinutes: ${recipe.autoSuspendIdleMinutes}`);
  }
  if (recipe.default) {
    lines.push("    default: true");
  }
  lines.push("    lifecycle:");
  for (const phase of LIFECYCLE_PHASES) {
    appendLifecycleYaml(lines, phase, recipe.lifecycle[phase]);
  }
  return `${lines.join("\n")}\n`;
}

const bridgeInvoke: CloudVmInvoke = async (channel, payload) => window.moshi.invoke(channel, payload);

function resolveInvoke(invoke?: CloudVmInvoke): CloudVmInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
    return bridgeInvoke;
  }
  return undefined;
}

function isDiagnosticList(value: unknown): value is EnvironmentDiagnostic[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof (item as EnvironmentDiagnostic).check === "string" &&
        typeof (item as EnvironmentDiagnostic).passed === "boolean" &&
        typeof (item as EnvironmentDiagnostic).message === "string",
    )
  );
}

function errorText(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

const copy = {
  en: {
    title: "Cloud VM & DevContainer environments",
    description:
      "Bring your own Docker, DevContainer, Modal, Fly.io, or SSH environment recipes in elo.yaml and run preflight doctor checks.",
    configuredTitle: "Configured elo.yaml recipes",
    noConfigured:
      "No environment recipes loaded yet. Validate a workspace's elo.yaml above to list its environments, or pick a template below.",
    defaultBadge: "Default",
    autoSuspend: (minutes: number) => `Auto-suspend ${minutes}m`,
    providerPrefix: "Provider",
    connectionPrefix: "Connection",
    addTemplateTitle: "Add recipe from template",
    addTemplateDesc: "Pick a built-in provider preset to inspect lifecycle commands and copy an elo.yaml snippet.",
    templatePickerLabel: "Environment recipe templates",
    requiredEnv: "Required environment",
    lifecyclePreview: "Lifecycle commands",
    notConfigured: "Not supported by this recipe",
    yamlSnippet: "Ready-to-paste elo.yaml snippet",
    copySnippet: "Copy snippet",
    copied: "Copied",
    copyFailed: "Copy failed",
    runDoctor: "Run Doctor",
    runningDoctor: "Running Doctor…",
    doctorResultsTitle: (label: string) => `Doctor diagnostics · ${label}`,
    passed: "Pass",
    failed: "Fail",
    allPassed: "All checks passed",
    someFailed: "Checks require attention",
    localValidationPass: "Recipe schema matches elo.yaml v1 contract.",
    doctorUnavailable: "Host cloudVm:doctor RPC unavailable; local schema check completed.",
  },
  "zh-CN": {
    title: "云端 VM 与 DevContainer 环境",
    description:
      "在 elo.yaml 中自带 Docker、DevContainer、Modal、Fly.io 或 SSH 环境配方，并运行预检诊断。",
    configuredTitle: "已配置的 elo.yaml 环境配方",
    noConfigured:
      "尚未加载环境配方。请在上方校验工作区的 elo.yaml 以读取 environments，或从下方内置模板开始。",
    defaultBadge: "默认",
    autoSuspend: (minutes: number) => `空闲 ${minutes} 分钟自动挂起`,
    providerPrefix: "提供方",
    connectionPrefix: "连接方式",
    addTemplateTitle: "从模板添加配方",
    addTemplateDesc: "选择内置提供方模板，预览生命周期命令并复制可直接粘贴的 elo.yaml 片段。",
    templatePickerLabel: "环境配方模板",
    requiredEnv: "所需环境变量",
    lifecyclePreview: "生命周期命令预览",
    notConfigured: "此配方未配置",
    yamlSnippet: "可直接粘贴的 elo.yaml 片段",
    copySnippet: "复制片段",
    copied: "已复制",
    copyFailed: "复制失败",
    runDoctor: "运行诊断",
    runningDoctor: "正在诊断…",
    doctorResultsTitle: (label: string) => `诊断结果 · ${label}`,
    passed: "通过",
    failed: "失败",
    allPassed: "全部检查通过",
    someFailed: "存在未通过的检查",
    localValidationPass: "配方结构符合 elo.yaml v1 契约规范。",
    doctorUnavailable: "主机 cloudVm:doctor RPC 未就绪，已完成本地契约校验。",
  },
} as const;

export function CloudVmEnvironmentsSection({
  language,
  recipes,
  workspaceRoot,
  invoke,
  onRunDoctor,
}: CloudVmEnvironmentsSectionProps): React.JSX.Element {
  const c = copy[language];
  const caller = resolveInvoke(invoke);
  const configuredRecipes = useMemo(() => normalizeRecipeList(recipes), [recipes]);

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(BUILTIN_CLOUD_VM_TEMPLATES[0]!.recipe.id);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [runningDoctorFor, setRunningDoctorFor] = useState<string | null>(null);
  const [doctorReport, setDoctorReport] = useState<{
    recipeId: string;
    recipeLabel: string;
    diagnostics: EnvironmentDiagnostic[];
  } | null>(null);

  const selectedTemplate = useMemo(
    () =>
      BUILTIN_CLOUD_VM_TEMPLATES.find((preset) => preset.recipe.id === selectedTemplateId) ??
      BUILTIN_CLOUD_VM_TEMPLATES[0]!,
    [selectedTemplateId],
  );

  const yamlSnippet = useMemo(
    () => formatEnvironmentRecipeYaml(selectedTemplate.recipe),
    [selectedTemplate],
  );

  const handleCopySnippet = async (): Promise<void> => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(yamlSnippet);
      } else if (caller) {
        await caller(CLOUD_VM_CHANNELS.clipboardWriteText, { text: yamlSnippet });
      } else {
        throw new Error("Clipboard unavailable");
      }
      setCopyStatus("copied");
      window.setTimeout(() => setCopyStatus((cur) => (cur === "copied" ? "idle" : cur)), 2000);
    } catch {
      setCopyStatus("failed");
    }
  };

  const runDoctor = async (recipe: CloudVmRecipeEntry): Promise<void> => {
    if (runningDoctorFor) return;
    setRunningDoctorFor(recipe.id);
    try {
      if (onRunDoctor) {
        const diagnostics = await onRunDoctor(recipe);
        setDoctorReport({ recipeId: recipe.id, recipeLabel: recipe.label, diagnostics });
        return;
      }
      if (caller) {
        try {
          const result = await caller<unknown>(CLOUD_VM_CHANNELS.doctor, {
            recipeId: recipe.id,
            recipe,
            ...(workspaceRoot ? { workspaceRoot } : {}),
          });
          if (isDiagnosticList(result)) {
            setDoctorReport({ recipeId: recipe.id, recipeLabel: recipe.label, diagnostics: result });
            return;
          }
        } catch (reason) {
          const msg = errorText(reason);
          if (!/No handler registered/iu.test(msg)) {
            setDoctorReport({
              recipeId: recipe.id,
              recipeLabel: recipe.label,
              diagnostics: [{ check: "doctor", passed: false, message: msg }],
            });
            return;
          }
        }
      }
      const parsed = environmentRecipeSchema.safeParse(recipe);
      const diagnostics: EnvironmentDiagnostic[] = parsed.success
        ? [
            { check: "recipe", passed: true, message: c.localValidationPass },
            { check: "doctor", passed: false, message: c.doctorUnavailable },
          ]
        : [
            {
              check: "recipe",
              passed: false,
              message: parsed.error.issues.map((issue) => issue.message).join("; "),
            },
          ];
      setDoctorReport({ recipeId: recipe.id, recipeLabel: recipe.label, diagnostics });
    } catch (reason) {
      setDoctorReport({
        recipeId: recipe.id,
        recipeLabel: recipe.label,
        diagnostics: [{ check: "doctor", passed: false, message: errorText(reason) }],
      });
    } finally {
      setRunningDoctorFor(null);
    }
  };

  const allDoctorPassed =
    doctorReport !== null &&
    doctorReport.diagnostics.length > 0 &&
    doctorReport.diagnostics.every((item) => item.passed);

  return (
    <div className="cloud-vm-section" role="region" aria-label={c.title}>
      <SettingsGroupCard title={c.title} description={c.description}>
        <div className="orca-settings-subhead">
          <h4>{c.configuredTitle}</h4>
        </div>

        <div className="orca-settings-block">
          {configuredRecipes.length === 0 ? (
            <p className="settings-hint">{c.noConfigured}</p>
          ) : (
            <div className="cloud-vm-recipes" role="list" aria-label={c.configuredTitle}>
              {configuredRecipes.map((recipe) => {
                const isRunning = runningDoctorFor === recipe.id;
                return (
                  <div key={recipe.id} className="cloud-vm-recipe-card" role="listitem">
                    <div className="cloud-vm-recipe-card__head">
                      <div className="cloud-vm-recipe-card__title">
                        <strong>{recipe.label}</strong>
                        <code className="mono phase2-agent-row__id">{recipe.id}</code>
                        {recipe.default ? (
                          <span className="settings-chip settings-chip--ok">{c.defaultBadge}</span>
                        ) : null}
                      </div>
                      <div className="cloud-vm-recipe-card__actions">
                        <button
                          type="button"
                          className="settings-button settings-button--small"
                          disabled={Boolean(runningDoctorFor)}
                          aria-label={`${c.runDoctor}: ${recipe.label}`}
                          onClick={() => void runDoctor(recipe)}
                        >
                          {isRunning ? c.runningDoctor : c.runDoctor}
                        </button>
                      </div>
                    </div>
                    <div className="cloud-vm-recipe-card__meta">
                      <span className="settings-chip">
                        {c.providerPrefix}: {PROVIDER_LABELS[recipe.provider][language]}
                      </span>
                      <span className="settings-chip mono">
                        {c.connectionPrefix}: {CONNECTION_LABELS[recipe.connection]}
                      </span>
                      {recipe.autoSuspendIdleMinutes !== undefined ? (
                        <span className="settings-chip">
                          {c.autoSuspend(recipe.autoSuspendIdleMinutes)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="orca-settings-subhead">
          <h4>{c.addTemplateTitle}</h4>
        </div>

        <div className="orca-settings-block">
          <p className="settings-hint">{c.addTemplateDesc}</p>
          <div
            className="cloud-vm-template-picker"
            role="group"
            aria-label={c.templatePickerLabel}
          >
            {BUILTIN_CLOUD_VM_TEMPLATES.map((preset) => {
              const selected = preset.recipe.id === selectedTemplate.recipe.id;
              return (
                <button
                  key={preset.recipe.id}
                  type="button"
                  className="cloud-vm-template-btn"
                  aria-pressed={selected}
                  onClick={() => {
                    setSelectedTemplateId(preset.recipe.id);
                    setCopyStatus("idle");
                  }}
                >
                  {PROVIDER_LABELS[preset.recipe.provider][language]}
                </button>
              );
            })}
          </div>

          <div className="cloud-vm-recipe-card cloud-vm-recipe-card--selected">
            <div className="cloud-vm-recipe-card__head">
              <div className="cloud-vm-recipe-card__title">
                <strong>{selectedTemplate.recipe.label}</strong>
                <span className="settings-chip">
                  {PROVIDER_LABELS[selectedTemplate.recipe.provider][language]}
                </span>
                <span className="settings-chip mono">
                  {CONNECTION_LABELS[selectedTemplate.recipe.connection]}
                </span>
                {selectedTemplate.recipe.autoSuspendIdleMinutes !== undefined ? (
                  <span className="settings-chip">
                    {c.autoSuspend(selectedTemplate.recipe.autoSuspendIdleMinutes)}
                  </span>
                ) : null}
              </div>
              <div className="cloud-vm-recipe-card__actions">
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  disabled={Boolean(runningDoctorFor)}
                  onClick={() => void runDoctor(selectedTemplate.recipe)}
                >
                  {runningDoctorFor === selectedTemplate.recipe.id ? c.runningDoctor : c.runDoctor}
                </button>
              </div>
            </div>

            <p className="settings-hint">{selectedTemplate.note[language]}</p>

            {selectedTemplate.requiredEnv.length > 0 ? (
              <div className="cloud-vm-recipe-card__meta">
                <span>{c.requiredEnv}:</span>
                {selectedTemplate.requiredEnv.map((envVar) => (
                  <code key={envVar} className="settings-chip mono">
                    {envVar}
                  </code>
                ))}
              </div>
            ) : null}

            <div className="cloud-vm-snippet">
              <div className="cloud-vm-snippet__head">
                <span className="phase2-diagnostics-summary__label">{c.lifecyclePreview}</span>
              </div>
              <ul className="cloud-vm-lifecycle-grid" aria-label={c.lifecyclePreview}>
                {LIFECYCLE_PHASES.map((phase) => {
                  const formatted = formatLifecycleCommand(selectedTemplate.recipe.lifecycle[phase]);
                  return (
                    <li key={phase} className="cloud-vm-lifecycle-row">
                      <span className="cloud-vm-lifecycle-row__phase">{phase}</span>
                      {formatted ? (
                        <code className="cloud-vm-lifecycle-row__cmd">{formatted.command}</code>
                      ) : (
                        <span className="cloud-vm-lifecycle-row__missing">{c.notConfigured}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="cloud-vm-snippet">
              <div className="cloud-vm-snippet__head">
                <span className="phase2-diagnostics-summary__label">{c.yamlSnippet}</span>
                <button
                  type="button"
                  className="settings-button settings-button--small settings-button--primary"
                  onClick={() => void handleCopySnippet()}
                >
                  {copyStatus === "copied"
                    ? c.copied
                    : copyStatus === "failed"
                      ? c.copyFailed
                      : c.copySnippet}
                </button>
              </div>
              <pre className="cloud-vm-snippet__pre" data-testid="cloud-vm-yaml-snippet">
                <code>{yamlSnippet}</code>
              </pre>
            </div>
          </div>

          {doctorReport ? (
            <div className="cloud-vm-doctor" role="status" aria-live="polite">
              <div className="cloud-vm-doctor__head">
                <strong>{c.doctorResultsTitle(doctorReport.recipeLabel)}</strong>
                <span className={`settings-chip ${allDoctorPassed ? "settings-chip--ok" : "settings-chip--error"}`}>
                  {allDoctorPassed ? c.allPassed : c.someFailed}
                </span>
              </div>
              <ul className="cloud-vm-doctor__list" role="list" aria-label={c.doctorResultsTitle(doctorReport.recipeLabel)}>
                {doctorReport.diagnostics.map((diag, idx) => (
                  <li key={`${diag.check}-${idx}`} className="cloud-vm-doctor__row" role="listitem">
                    <span className={`settings-chip ${diag.passed ? "settings-chip--ok" : "settings-chip--error"}`}>
                      {diag.passed ? c.passed : c.failed}
                    </span>
                    <span className="cloud-vm-doctor__check">{diag.check}</span>
                    <span className="cloud-vm-doctor__msg">{diag.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}

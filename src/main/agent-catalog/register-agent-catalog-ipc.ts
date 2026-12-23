import { spawn } from "node:child_process";
import { ipcMain } from "electron";
import { isTerminalAgentId, terminalAgent } from "../../shared/agent-catalog";
import { agentCatalogChannels, type AgentDetection } from "../../shared/agent-launch-defaults";
import { loginEnvironment } from "../login-environment";
import type { AgentDetectionService } from "./AgentDetectionService";
import type { AgentLaunchDefaultsStore } from "./AgentLaunchDefaultsStore";

type LaunchDefaultsForIpc = Pick<AgentLaunchDefaultsStore, "getMasked" | "setMasked">;

function runLocalInstallCommand(command: string): Promise<{ ok: boolean; output: string; error?: string }> {
  return loginEnvironment().then((env) => new Promise((resolve) => {
    const child = spawn("/bin/zsh", ["-lc", command], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const append = (chunk: Buffer): void => { output = (output + chunk.toString("utf8")).slice(-8_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ ok: false, output, error: "安装超时（5 分钟）" });
    }, 5 * 60_000);
    child.on("error", (err) => { clearTimeout(timer); resolve({ ok: false, output, error: err.message }); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true, output });
      else resolve({ ok: false, output, error: output.trim().split("\n").slice(-3).join("\n") || `退出码 ${code}` });
    });
  }));
}

/** The window's calls for the Agent catalog: a host's installed Agents, and 设置 › Agent 启动. */
export function agentCatalogHandlers(detection: Pick<AgentDetectionService, "detect">, defaults: LaunchDefaultsForIpc) {
  return {
    [agentCatalogChannels.detect]: (value: unknown): Promise<AgentDetection> => {
      const input = value && typeof value === "object" ? value as { hostId?: unknown; refresh?: unknown } : {};
      if (typeof input.hostId !== "string" || !input.hostId || input.hostId.length > 200) throw new Error("请选择主机");
      return detection.detect(input.hostId, input.refresh === true);
    },
    [agentCatalogChannels.install]: async (value: unknown): Promise<{ ok: boolean; error?: string }> => {
      const input = value && typeof value === "object" ? value as { agentId?: unknown; hostId?: unknown } : {};
      if (!isTerminalAgentId(input.agentId)) throw new Error("不支持的 Agent");
      const spec = terminalAgent(input.agentId);
      if (!spec.install) throw new Error(`${spec.label} 暂不支持自动安装，请前往官网查看安装说明`);
      const result = await runLocalInstallCommand(spec.install);
      if (result.ok && typeof input.hostId === "string" && input.hostId) {
        await detection.detect(input.hostId, true).catch(() => undefined);
      }
      return { ok: result.ok, ...(result.error ? { error: result.error } : {}) };
    },
    [agentCatalogChannels.defaultsGet]: () => defaults.getMasked(),
    [agentCatalogChannels.defaultsSet]: (value: unknown) => defaults.setMasked(value),
  };
}

/** Desktop only: never in the phone's command registry (a launch default runs on every Agent start). */
export function registerAgentCatalogIpc(
  detection: Pick<AgentDetectionService, "detect">,
  defaults: LaunchDefaultsForIpc,
  trustedSender: (event: Electron.IpcMainInvokeEvent) => boolean,
): () => void {
  const handlers = agentCatalogHandlers(detection, defaults);
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input) => {
      if (event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) throw new Error("Untrusted Agent catalog request");
      return handler(input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}

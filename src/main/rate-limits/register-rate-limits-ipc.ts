import { isTerminalAgentId } from "../../shared/agent-catalog";
import {
  rateLimitChannels,
  type RateLimitsRefreshInput,
  type RateLimitsSnapshot,
} from "../../shared/rate-limits";

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export interface RateLimitsIpcService {
  getSnapshot(): RateLimitsSnapshot | Promise<RateLimitsSnapshot>;
  refresh(input: RateLimitsRefreshInput, source: "manual"): Promise<RateLimitsSnapshot>;
}

/** Uses the general registrar's trusted-window checks, disposal, and desktop-only channel policy. */
export function registerRateLimitsIpc(
  handle: Handle,
  dependencies: { rateLimits?: RateLimitsIpcService },
): void {
  const rateLimits = (): RateLimitsIpcService => {
    if (!dependencies.rateLimits) throw new Error("这个版本没有额度查询服务");
    return dependencies.rateLimits;
  };

  const parseRefreshInput = (value: unknown): RateLimitsRefreshInput => {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new Error("无效的额度刷新参数");
    }
    const input = value as { provider?: unknown; force?: unknown };
    const parsed: RateLimitsRefreshInput = {};
    if (input.provider !== undefined) {
      if (!isTerminalAgentId(input.provider)) {
        throw new Error("无效的额度提供方");
      }
      parsed.provider = input.provider;
    }
    if (input.force !== undefined) {
      if (typeof input.force !== "boolean") {
        throw new Error("无效的强制刷新参数");
      }
      parsed.force = input.force;
    }
    return parsed;
  };

  handle(rateLimitChannels.get, async () => rateLimits().getSnapshot());
  handle(rateLimitChannels.refresh, async (_event, value: unknown) =>
    rateLimits().refresh(parseRefreshInput(value), "manual"),
  );
}

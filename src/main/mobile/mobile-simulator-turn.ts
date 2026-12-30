import { createHash } from "node:crypto";
import { Agent, request } from "node:https";
import { PinnedTLSAgent } from "./relay/pinned-tls-agent";
import type { RelayConnectionConfig } from "./relay/relay-transport";

interface IceServer { urls: string[]; username: string; credential: string }
export interface TurnProvider {
  issue(sessionId: string, device: string): Promise<{ mac: IceServer; iphone: IceServer } | undefined>;
  release(sessionId: string): Promise<void>;
}

function iceServer(server: IceServer, expires: number): IceServer {
  if (!Array.isArray(server.urls) || !server.urls.length || server.urls.length > 8 ||
      !server.urls.every((url) => typeof url === "string" && url.length <= 320 &&
        /^turns?:(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[1-9]\d{0,4})?(?:\?transport=(?:udp|tcp))?$/u.test(url)) ||
      typeof server.username !== "string" || !server.username.startsWith(expires + ":") ||
      !/^\d+:[a-f0-9]{64}$/u.test(server.username) || typeof server.credential !== "string" ||
      !/^[a-zA-Z0-9+/]{1,128}={0,2}$/u.test(server.credential)) throw Error();
  return { urls: server.urls, username: server.username, credential: server.credential };
}

// The authenticated relay's configured URL list is authoritative. Never take
// server addresses or credentials from a phone, SDP, or native helper response.
export function relayTurnProvider(config: RelayConnectionConfig): TurnProvider {
  async function call(sessionId: string, device?: string) {
    const agent = config.fingerprint ? new PinnedTLSAgent(config.fingerprint, 2000)
      : new Agent({ minVersion: "TLSv1.3", maxCachedSessions: 0 });
    try {
      const url = new URL(config.url);
      url.protocol = "https:";
      url.pathname = device ? "/v1/turn/credentials" : "/v1/turn/sessions/" + encodeURIComponent(sessionId);
      if (!device) url.searchParams.set("serverId", config.serverId);
      const body = device && JSON.stringify({ serverId: config.serverId, sessionId,
        deviceAlias: createHash("sha256").update(device).digest("hex") });
      return await new Promise<string | undefined>((resolve, reject) => {
        const req = request(url, {
          agent, method: device ? "POST" : "DELETE", signal: AbortSignal.timeout(2_000),
          headers: { Authorization: "Bearer " + config.serverSecret, "Content-Type": "application/json" },
        }, (res) => {
          let text = "";
          res.on("error", reject).on("data", (chunk) => {
            text += chunk;
            if (text.length > 8192) req.destroy(new Error());
          });
          res.on("end", () => {
            // A legacy relay or a busy slot still permits direct-only ICE.
            if ([204, 404, 409, 429].includes(res.statusCode ?? 0)) resolve(undefined);
            else if (res.statusCode === 200) resolve(text);
            else reject(new Error());
          });
        });
        req.on("error", reject).end(body);
      });
    } finally { agent.destroy(); }
  }
  return {
    async issue(sessionId, device) {
      const text = await call(sessionId, device);
      if (!text) return;
      const { expiresAt, mac, iphone } = JSON.parse(text);
      const ttl = expiresAt - Math.floor(Date.now() / 1000);
      if (!Number.isSafeInteger(expiresAt) || ttl <= 0 || ttl > 600) throw Error();
      return { mac: iceServer(mac, expiresAt), iphone: iceServer(iphone, expiresAt) };
    },
    async release(sessionId) { await call(sessionId); },
  };
}

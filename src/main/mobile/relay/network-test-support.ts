import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import type { Server } from "node:net";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

export async function listenOnLoopback(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Missing loopback address");
  return address.port;
}

export function testCertificate() {
  const dir = mkdtempSync(resolve(tmpdir(), "moshi-relay-cert-"));
  try {
    const result = spawnSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", resolve(dir, "key.pem"), "-out", resolve(dir, "cert.pem"),
    ], { encoding: "utf8" });
    if (result.status !== 0) throw result.error ?? new Error(result.stderr);
    const key = readFileSync(resolve(dir, "key.pem"));
    const cert = readFileSync(resolve(dir, "cert.pem"));
    const pin = new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase();
    return { key, cert, pin };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

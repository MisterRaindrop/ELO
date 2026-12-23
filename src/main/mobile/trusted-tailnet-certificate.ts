import { createPublicKey, X509Certificate } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export interface TrustedTailnetCertificate {
  publicHost: string;
  certificate: string;
  privateKey: string;
}

const tailnetHost = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ts\.net$/u;
const execute = promisify(execFile);
async function verifySystemTrust(certificatePath: string, publicHost: string): Promise<void> {
  await execute("/usr/bin/security", ["verify-cert", "-c", certificatePath, "-p", "ssl", "-n", publicHost, "-q"], { timeout: 15_000 });
}

// The hostname file is an explicit opt-in. A broken opt-in must not silently
// fall back to a different identity and issue a QR code for the wrong server.
export async function loadTrustedTailnetCertificate(directory: string, now = Date.now(), verify = verifySystemTrust): Promise<TrustedTailnetCertificate | undefined> {
  let publicHost: string;
  try { publicHost = (await readFile(join(directory, "trusted-hostname.txt"), "utf8")).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!tailnetHost.test(publicHost)) throw new Error("手机连接的 Tailscale HTTPS 域名无效。");
  const certificatePath = join(directory, "trusted-server-cert.pem");
  const keyPath = join(directory, "trusted-server-key.pem");
  const [certificatePEM, keyPEM, keyStat] = await Promise.all([
    readFile(certificatePath, "utf8"), readFile(keyPath, "utf8"), stat(keyPath),
  ]);
  if (!keyStat.isFile() || (keyStat.mode & 0o077) !== 0) throw new Error("手机连接的 Tailscale HTTPS 私钥权限过宽。");
  const certificate = new X509Certificate(certificatePEM);
  if (certificate.checkHost(publicHost, { subject: "never", wildcards: false }) !== publicHost
      || Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) < now + 24 * 60 * 60_000
      || certificate.subject === certificate.issuer) throw new Error("手机连接的 Tailscale HTTPS 证书无效或即将过期。");
  const key = createPublicKey(keyPEM).export({ format: "der", type: "spki" });
  const expected = certificate.publicKey.export({ format: "der", type: "spki" });
  if (!key.equals(expected)) throw new Error("手机连接的 Tailscale HTTPS 证书与私钥不匹配。");
  try { await verify(certificatePath, publicHost); }
  catch { throw new Error("手机连接的 Tailscale HTTPS 证书未获系统信任。"); }
  return { publicHost, certificate: certificatePEM, privateKey: keyPEM };
}

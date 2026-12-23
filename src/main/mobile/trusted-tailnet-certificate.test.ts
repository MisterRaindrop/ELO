import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTrustedTailnetCertificate } from "./trusted-tailnet-certificate";

describe("explicit Tailscale HTTPS certificate", () => {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "moshi-tailnet-tls-test-")); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  async function writeSignedCertificate(): Promise<void> {
    const run = (...args: string[]) => execFileSync("/usr/bin/openssl", args, { cwd: directory, stdio: "ignore" });
    run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2", "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=Temporary Test CA");
    run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=temporary.tailnet.ts.net");
    await writeFile(join(directory, "leaf.conf"), "subjectAltName=DNS:temporary.tailnet.ts.net\nextendedKeyUsage=serverAuth\n");
    run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.crt", "-days", "2", "-sha256", "-extfile", "leaf.conf");
    await writeFile(join(directory, "trusted-hostname.txt"), "temporary.tailnet.ts.net\n");
    await writeFile(join(directory, "trusted-server-cert.pem"), await readFile(join(directory, "leaf.crt")));
    await writeFile(join(directory, "trusted-server-key.pem"), await readFile(join(directory, "leaf.key")), { mode: 0o600 });
    await chmod(join(directory, "trusted-server-key.pem"), 0o600);
  }

  it("keeps the self-signed mode until a hostname is explicitly configured", async () => {
    expect(await loadTrustedTailnetCertificate(directory)).toBeUndefined();
  });

  it("accepts only a matching signed certificate and protected private key", async () => {
    await writeSignedCertificate();
    const identity = await loadTrustedTailnetCertificate(directory, Date.now(), async (path, host) => {
      expect(path).toBe(join(directory, "trusted-server-cert.pem"));
      expect(host).toBe("temporary.tailnet.ts.net");
    });
    expect(identity?.publicHost).toBe("temporary.tailnet.ts.net");
    expect(identity?.certificate).toContain("BEGIN CERTIFICATE");
  });

  it("rejects a certificate that the operating system does not trust", async () => {
    await writeSignedCertificate();
    await expect(loadTrustedTailnetCertificate(directory, Date.now(), async () => { throw new Error("untrusted test CA"); }))
      .rejects.toThrow("未获系统信任");
  });

  it("rejects an unexpected DNS name and a readable private key", async () => {
    await writeSignedCertificate();
    await writeFile(join(directory, "trusted-hostname.txt"), "other.tailnet.ts.net");
    await expect(loadTrustedTailnetCertificate(directory, Date.now(), async () => undefined)).rejects.toThrow("证书无效");
    await writeFile(join(directory, "trusted-hostname.txt"), "temporary.tailnet.ts.net");
    await chmod(join(directory, "trusted-server-key.pem"), 0o644);
    await expect(loadTrustedTailnetCertificate(directory, Date.now(), async () => undefined)).rejects.toThrow("权限过宽");
  });

  it("does not silently fall back when an opt-in identity is incomplete", async () => {
    await writeFile(join(directory, "trusted-hostname.txt"), "temporary.tailnet.ts.net");
    await expect(loadTrustedTailnetCertificate(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

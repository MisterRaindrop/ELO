import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectDiagnosticBundle, exportDiagnosticBundle, formatDiagnosticBundle, redactDiagnosticText,
} from "./DiagnosticBundleService";

describe("DiagnosticBundleService", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "elo-diagnostics-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("sanitizes report output in both formats before keeping the recent log lines", async () => {
    const logFile = join(root, "test.log");
    const projectFile = join(root, "elo.yaml");
    const secrets = [
      "fake-api-1234", "fake-bearer-1234", "dXNlcjpwYXNz", "fake-webhook-1234",
      "example-opaque-secret", "example-pem-content", "fake-mcp-key",
      "10.4.3.2", "192.168.0.2", "172.31.12.99", "fd12:3456:789a::1", "::ffff:192.168.1.2", "fe80::1%en0",
      homedir(),
    ];
    await writeFile(projectFile, "version: 1\nname: Demo\nmcp:\n  servers:\n    demo:\n      transport: stdio\n      command: node\n      env:\n        API_KEY: fake-mcp-key\n");
    await writeFile(logFile, [
      "old diagnostic event",
      ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
      ...Array.from({ length: 110 }, () => "example-pem-content"),
      ["-----END", "OPENSSH PRIVATE KEY-----"].join(" "),
      "API_KEY=fake-api-1234",
      "Authorization: Bearer fake-bearer-1234",
      '{"Authorization":"Basic dXNlcjpwYXNz"}',
      "endpoint https://example.test/mcp?sig=fake-webhook-1234",
      "connection at http://10.4.3.2:8080, 192.168.0.2. (172.31.12.99)",
      "IPv6 [fd12:3456:789a::1]:8080, ::ffff:192.168.1.2 and fe80::1%en0",
      "logged value example-opaque-secret",
      ...Array.from({ length: 90 }, (_, index) => `event ${index}`),
      `Processed ${homedir()}/project/elo.yaml`,
      "",
    ].join("\n"));
    const env = { PATH: "", EXAMPLE_API_KEY: "example-opaque-secret" };
    const bundle = await collectDiagnosticBundle({ cwd: root, dataDirectory: root, logFile, language: "zh-CN", env });
    expect(bundle).toMatchObject({ version: 1, environment: { language: "zh-CN" }, projectContract: "invalid", log: { status: "included" } });
    expect(bundle.log.tail).toHaveLength(100);
    expect(bundle.log.tail.at(-1)).toBe("Processed ~/project/elo.yaml");
    for (const format of ["json", "markdown"] as const) {
      const result = formatDiagnosticBundle(bundle, format);
      expect(result).toContain("event 89");
      expect(result).toContain("[ip]");
      for (const secret of secrets) expect(result).not.toContain(secret);
      expect(result).toBe(formatDiagnosticBundle(await collectDiagnosticBundle({
        cwd: root, dataDirectory: root, logFile, language: "zh-CN", env,
      }), format));
    }
  });

  it("scrubs encoded and Windows home paths, IP literals and multiline values", () => {
    const home = "C:\\Users\\Jane Doe";
    const output = redactDiagnosticText([
      `loaded ${home}\\private\\workspace`,
      'loaded C:\\\\Users\\\\Jane Doe\\\\private',
      "loaded file:///c:/users/Jane%20Doe/private",
      "server=100.64.0.1 and [fe80::cafe%wlan0]",
      "Authorization:",
      "  Basic YWRtaW46cGFzcw==",
      "Bearer\tvalue-without-header",
      "reset proof first-value",
      "reset proof second-value",
    ].join("\n"), { MY_TOKEN: "first-value\nsecond-value" }, home);
    for (const id of ["Jane", "100.64.0.1", "fe80::", "YWRtaW46cGFzcw==", "value-without-header", "first-value", "second-value"]) {
      expect(output).not.toContain(id);
    }
    expect(output).toContain("file:///~/private");
  });

  it("reads the newest default daemon log, honors the active language and exports safely", async () => {
    await mkdir(join(root, "daemon"));
    await writeFile(join(root, "language.json"), '{"language":"zh-CN"}');
    await writeFile(join(root, "daemon", "moshi-v1-0.18.0+rust.log"), "Application started\nConnecting with custom-value\n");
    await writeFile(join(root, "elo.yaml"), [
      "version: 1", "name: Demo", "mcp:", "  servers:", "    example:", "      transport: stdio",
      "      command: example", "      env:", "        SERVER_AUTH: ${CUSTOM_INPUT}", "",
    ].join("\n"));
    const bundle = await collectDiagnosticBundle({ cwd: root, dataDirectory: root, env: { PATH: "", CUSTOM_INPUT: "custom-value" } });
    expect(bundle).toMatchObject({
      environment: { language: "zh-CN" },
      projectContract: "valid",
      log: { status: "included", tail: ["Application started", "Connecting with [redacted]"] },
    });
    for (const [extension, format] of [["json", "json"], ["md", "markdown"]] as const) {
      const path = join(root, `diagnostic.${extension}`);
      await exportDiagnosticBundle(bundle, path);
      expect(await readFile(path, "utf8")).toBe(formatDiagnosticBundle(bundle, format));
      if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
      await expect(exportDiagnosticBundle(bundle, path)).rejects.toMatchObject({ code: "EEXIST" });
    }
  });

  it("omits oversized logs and reports missing logs without disclosing file paths", async () => {
    const logFile = join(root, "test.log");
    const options = { cwd: root, dataDirectory: root, logFile, env: { PATH: "" } };
    await expect(collectDiagnosticBundle(options)).resolves.toMatchObject({
      projectContract: "missing", log: { status: "missing", tail: [] },
    });
    await writeFile(logFile, "x".repeat(1024 * 1024 + 1));
    await expect(collectDiagnosticBundle(options)).resolves.toMatchObject({ log: { status: "too-large", tail: [] } });
  });
});

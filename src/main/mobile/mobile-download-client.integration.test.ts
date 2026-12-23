import { expect, it } from "vitest";
import { createServer } from "node:https";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { FOLDER_CONTENT_TYPE, packFolder } from "./folder-bundle";

// Fault injection for the real iOS URLSession client. Every byte, token and
// certificate belongs to this temporary loopback service, never a user host.
it.runIf(process.env.MOSHI_DOWNLOAD_IOS_PROJECT)("rejects interrupted downloads with the native iPhone client and cleans partial output", async () => {
  const project = process.env.MOSHI_DOWNLOAD_IOS_PROJECT!;
  const root = await mkdtemp(join(tmpdir(), "moshi-download-client-"));
  const fixture = join(project, "MoshiTests", "DownloadFixture.json");
  const code = randomBytes(32).toString("base64url"); const token = randomBytes(32).toString("base64url");
  const seen = new Set<string>(); let cancelled = false; let ownsFixture = false;
  const bytes = Buffer.from([0, 1, 2, 255]);
  await mkdir(join(root, "folder")); await writeFile(join(root, "folder", "payload.bin"), bytes);
  await packFolder(join(root, "folder"), join(root, "folder.bundle"));
  const bundle = await readFile(join(root, "folder.bundle"));
  await writeFile(join(root, "cert.conf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Temporary Download\n[v3]\nsubjectAltName=IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", join(root, "key.pem"), "-out", join(root, "cert.pem"), "-days", "1", "-config", join(root, "cert.conf")], { stdio: "ignore" });
  const cert = await readFile(join(root, "cert.pem"));
  const server = createServer({ cert, key: await readFile(join(root, "key.pem")) }, (req, res) => {
    void (async () => {
      const url = new URL(req.url!, "https://127.0.0.1");
      if (url.pathname === "/v1/pair" && req.method === "POST") {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
        if (JSON.parse(Buffer.concat(chunks).toString()).code !== code) { res.writeHead(401).end(); return; }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ token, deviceId: "temporary", name: "Temporary Downloads", protocol: 1 })); return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
      if (url.pathname !== "/v1/files/download" || req.method !== "GET" || url.searchParams.get("hostId") !== "temporary") { res.writeHead(404).end(); return; }
      const path = url.searchParams.get("path")!; const folder = url.searchParams.get("kind") === "directory";
      seen.add(`${folder ? "folder" : "file"}:${path}`);
      let body = folder ? bundle : bytes;
      res.setHeader("Content-Type", folder ? FOLDER_CONTENT_TYPE : "application/octet-stream");
      if (path === "/error.bin") { res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Synthetic download failure" })); return; }
      if (path === "/empty-response.bin") { res.writeHead(204).end(); return; }
      if (path === "/partial.bin" || path === "/partial-folder") res.statusCode = 206;
      if (path === "/empty.bin") body = Buffer.alloc(0);
      if (path === "/invalid-folder") body = Buffer.from("invalid synthetic folder");
      if (path === "/broken.bin" || path === "/broken-folder" || path === "/slow.bin") {
        res.setHeader("Content-Length", body.length + 1_024); res.write(body);
        const timer = setTimeout(() => res.destroy(), path === "/slow.bin" ? 10_000 : 75);
        res.once("close", () => { clearTimeout(timer); if (path === "/slow.bin") cancelled = true; }); return;
      }
      res.setHeader("Content-Length", body.length); res.end(body);
    })().catch(() => res.destroy());
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing loopback port");
    const invitation = `moshi://pair?${new URLSearchParams({ url: `https://127.0.0.1:${address.port}`, fingerprint: createHash("sha256").update(new X509Certificate(cert).raw).digest("hex"), code })}`;
    await writeFile(fixture, JSON.stringify({ invitation }), { flag: "wx", mode: 0o600 });
    ownsFixture = true;
    await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    const logPath = process.env.MOSHI_DOWNLOAD_IOS_LOG ?? "/private/tmp/moshi-download-client-native.log";
    const log = createWriteStream(logPath);
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-parallel-testing-enabled", "NO", "-only-testing:MoshiTests/DownloadRecoveryTests", "test"], { cwd: project, timeout: 300_000 });
        child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
        child.on("error", reject); child.on("close", (status) => status === 0 ? resolve() : reject(new Error(`Native download test failed (${status}); see ${logPath}`)));
      });
    } finally { await new Promise<void>((resolve) => log.end(resolve)); }
    for (const key of ["file:/ok.bin", "file:/empty.bin", "folder:/ok-folder", "file:/broken.bin", "folder:/broken-folder", "file:/partial.bin", "folder:/partial-folder", "file:/empty-response.bin", "file:/slow.bin"]) expect(seen.has(key), key).toBe(true);
    expect(cancelled).toBe(true);
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    if (ownsFixture) {
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
    await rm(root, { recursive: true, force: true });
  }
}, 330_000);

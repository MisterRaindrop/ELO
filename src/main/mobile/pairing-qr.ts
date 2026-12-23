import { app } from "electron";
import { spawn } from "node:child_process";
import { join } from "node:path";

/** The one-time invitation goes to a local Core Image helper over stdin, never argv or disk. */
export function pairingQRCodePNG(invitation: string): Promise<Buffer> {
  const executable = app.isPackaged
    ? join(process.resourcesPath, "mobile-pairing-qr")
    : join(app.getAppPath(), "build", "mobile-pairing-qr");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
    const chunks: Buffer[] = [];
    let length = 0;
    let settled = false;
    const fail = () => { if (!settled) { settled = true; reject(new Error("无法生成配对二维码，请重新安装 ELO。")); } };
    child.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 1_000_000) { child.kill(); fail(); }
      else chunks.push(chunk);
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0 || length < 8) { fail(); return; }
      const png = Buffer.concat(chunks);
      if (!png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) { fail(); return; }
      settled = true;
      resolve(png);
    });
    child.stdin.on("error", fail);
    child.stdin.end(invitation);
  });
}

// The packaged app on a clean Mac: start, quit, kill and start again, always the same terminal.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { expect, it } from "vitest";
// @ts-expect-error Shared CLI plan has no declaration file.
import { buildPlan } from "../../scripts/e2e/build-qa-mac.mjs";
import { Lab } from "./lab";

const sh = promisify(execFile);
// Electron doubles as Node there: a clean Mac has none.
const node = "ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/Electron.app/Contents/MacOS/Electron";

it("keeps its terminal through quit and crash on a clean Mac", { timeout: 400_000 }, async () => {
  const { app } = buildPlan() as { app: string };
  if (!existsSync(app)) throw new Error("No packaged app: run `npm run lab:build-mac-app`.");
  const lab = await Lab.open(["mac"]);
  try {
    const [{ record, run }] = lab.hosts;
    const ssh = `'${lab.ssh}' -p ${record.sshPort} -i '${lab.key}' ${record.username}@127.0.0.1`;
    const skip = "--exclude node_modules/.cache --exclude node_modules/@anthropic-ai";
    const files = `package.json scripts/e2e tests/harness/drivers node_modules -C '${app}/..' '${app.split("/").at(-1)}'`;
    await sh("/bin/bash", [
      "-o",
      "pipefail",
      "-c",
      `tar -cf - ${skip} ${files} | ${ssh} 'mkdir elo && tar -xf - -C elo'`,
    ]);
    const output = await run(
      `cd ~/elo && ${node} scripts/e2e/qa-package-smoke.mjs --app 'ELO QA.app' --allow-user "$(whoami)" || true`,
    );
    const row = JSON.parse(output.split("\n").at(-1)!) as { status: string; failedAssertion: string | null };
    expect(row).toMatchObject({ status: "passed", failedAssertion: null, executedCount: 1 });
  } finally {
    await lab.close();
  }
});

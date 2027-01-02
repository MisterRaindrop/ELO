// A simulator of our own that runs one UI test of the real phone app against this lab.
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const derived = resolve(".lab/ios");

async function simctl(...args: string[]): Promise<string> {
  return (await exec("xcrun", ["simctl", ...args], { maxBuffer: 32 << 20, timeout: 240_000 })).stdout.trim();
}

/** Steps the phone test asks the lab to take while it runs, e.g. cut a cable or look at a file. */
export type Steps = Record<string, () => Promise<unknown>>;

export class Phone {
  private constructor(
    readonly udid: string,
    private readonly tests: string,
  ) {}

  static async open(model = "iPhone-17-Pro"): Promise<Phone> {
    const products = join(derived, "Build/Products");
    const tests = existsSync(products) && readdirSync(products).find((name) => name.endsWith(".xctestrun"));
    if (!tests) throw new Error("The phone app is not built. Run: npm run lab:build-phone");
    // Ours alone: never boot, reset or install into a simulator somebody is using.
    const name = `elo-lab-${model}`;
    const listed = JSON.parse(await simctl("list", "devices", "-j")) as {
      devices: Record<string, { name: string; udid: string; state: string; isAvailable: boolean }[]>;
    };
    const found = Object.values(listed.devices)
      .flat()
      .find((device) => device.name === name && device.isAvailable);
    const udid = found?.udid ?? (await simctl("create", name, `com.apple.CoreSimulator.SimDeviceType.${model}`));
    if (found?.state !== "Booted") await simctl("boot", udid);
    await simctl("bootstatus", udid, "-b");
    return new Phone(udid, join(products, tests));
  }

  /** Runs one UI test. `values` is its fixture, `steps` what it may ask for over the control address. */
  async run(test: string, fixture: string, values: Record<string, string>, steps: Steps = {}): Promise<void> {
    const artifacts = resolve(".lab/phone", test.replaceAll("/", "-"));
    await rm(artifacts, { recursive: true, force: true });
    await mkdir(artifacts, { recursive: true });
    // A pairing from an earlier run survives in the keychain.
    await simctl("uninstall", this.udid, "com.misterraindrop.moshi.ios.dev");
    await simctl("keychain", this.udid, "reset");
    const failures: string[] = [];
    const control = createServer((request, response) => {
      const name = decodeURIComponent(request.url!.slice(1));
      const step = steps[name];
      const started = Date.now();
      (step ? step() : Promise.reject(new Error(`The lab has no step "${name}"`))).then(
        (value) => {
          console.log(`[lab] ${name}: ${Date.now() - started} ms`);
          response.end(typeof value === "string" ? value : "ok");
        },
        (error: unknown) => {
          const causes = error instanceof AggregateError ? [error, ...error.errors] : [error];
          failures.push(`${name}: ${causes.map(String).join("; ")}`);
          response.writeHead(500).end(failures.at(-1));
        },
      );
    });
    await new Promise<void>((done) => control.listen(0, "127.0.0.1", done));
    try {
      const { port } = control.address() as AddressInfo;
      await writeFile(
        join(artifacts, `${fixture}.json`),
        JSON.stringify({ ...values, control: `http://127.0.0.1:${port}` }),
        { mode: 0o600 },
      );
      const output = await new Promise<{ code: number | null; text: string }>((done) => {
        const child = spawn(
          "xcodebuild",
          [
            "test-without-building",
            "-xctestrun",
            this.tests,
            "-destination",
            `id=${this.udid}`,
            "-parallel-testing-enabled",
            "NO",
            `-only-testing:MoshiUITests/${test}`,
            "-resultBundlePath",
            join(artifacts, "result.xcresult"),
          ],
          // xcodebuild hands TEST_RUNNER_ variables to the test without the prefix.
          { env: { ...process.env, TEST_RUNNER_MOSHI_UI_FIXTURES: artifacts }, stdio: ["ignore", "pipe", "pipe"] },
        );
        let text = "";
        for (const stream of [child.stdout, child.stderr])
          stream.on("data", (chunk: Buffer) => {
            text += chunk.toString();
          });
        child.once("close", (code) => done({ code, text }));
      });
      await writeFile(join(artifacts, "xcodebuild.log"), output.text);
      // A skipped or missing test also exits 0.
      const passed = /Test Case '.*' passed/u.test(output.text);
      if (output.code !== 0 || !passed || failures.length) {
        const reasons = output.text.split("\n").filter((line) => /error: |skipped|Test Case .* failed/u.test(line));
        throw new Error(
          `${test} did not pass on the phone (${join(artifacts, "xcodebuild.log")})\n${[...failures, ...reasons.slice(0, 12)].join("\n")}`,
        );
      }
    } finally {
      control.closeAllConnections();
      control.close();
    }
  }

  async close(): Promise<void> {
    if (!process.env.ELO_LAB_KEEP) await simctl("shutdown", this.udid);
  }
}

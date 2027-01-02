import { lstat, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect } from "vitest";
import { ipcChannels, type AppSnapshot, type TaskRecord } from "../../src/shared/contracts";
import type { AppDriver } from "./app-driver";

export async function invokeMoshi<T>(page: Page, channel: string, payload?: unknown): Promise<T> {
  return page.evaluate(({ channel, payload }) => {
    const { moshi } = globalThis as unknown as { moshi: { invoke<T>(channel: string, payload?: unknown): Promise<T> } };
    return moshi.invoke<T>(channel, payload);
  }, { channel, payload });
}

export function assertHealthy(driver: Pick<AppDriver, "getErrors">): void {
  const errors = driver.getErrors().filter((event) =>
    event.source !== "main-stderr" &&
    (event.source !== "process-exit" || event.exitCode !== 0 || Boolean(event.signal)),
  );
  expect(errors).toEqual([]);
}

export async function assertFirstScreen(page: Page, selector: string): Promise<AppSnapshot> {
  await assertViewportControls(page, [selector]);
  const snapshot = await invokeMoshi<AppSnapshot>(page, ipcChannels.snapshotGet);
  expect(snapshot.tasks).toBeInstanceOf(Array);
  expect(snapshot.hosts).toBeInstanceOf(Array);
  expect(snapshot.stages.length).toBeGreaterThan(0);
  return snapshot;
}

export async function assertViewportControls(page: Page, selectors: readonly string[]): Promise<void> {
  for (const selector of selectors) {
    const control = page.locator(selector);
    await control.waitFor({ state: "visible" });
    await expect.poll(() => control.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const document = element.ownerDocument;
      const view = document.defaultView!;
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return {
        inViewport: rect.width > 0 && rect.height > 0
          && rect.left >= 0 && rect.top >= 0 && rect.right <= view.innerWidth && rect.bottom <= view.innerHeight,
        receivesPointer: Boolean(hit && element.contains(hit)),
      };
    }), { message: selector }).toEqual({ inViewport: true, receivesPointer: true });
    await control.click({ trial: true });
  }
}

export async function readProfileJson<T>(driver: AppDriver, dataFile: string): Promise<T | undefined> {
  // Tests pass a file name from a specific product store, scoped to this driver's userData.
  if (!/^[a-z0-9_.-]+\.json$/iu.test(dataFile)) throw new Error("Invalid profile data filename");
  try {
    return JSON.parse(await readFile(join(driver.getIsolationRoot(), "userData", dataFile), "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function assertTaskPersisted(driver: AppDriver, expected: Pick<TaskRecord, "id" | "title" | "stage">): Promise<void> {
  await expect.poll(() => readProfileJson<{ version: number; tasks: TaskRecord[] }>(driver, "tasks.json"))
    .toMatchObject({ version: 1, tasks: expect.arrayContaining([expect.objectContaining(expected)]) });
}

export async function hostMoshiStamp(): Promise<{ ino: bigint; mtimeNs: bigint } | undefined> {
  try {
    const { ino, mtimeNs } = await lstat(join(userInfo().homedir, ".moshi"), { bigint: true });
    return { ino, mtimeNs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

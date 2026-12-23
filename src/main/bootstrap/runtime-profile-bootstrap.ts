import { app, dialog, type BrowserWindow } from "electron";
import { appendFileSync, mkdirSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CommandExecutionError, type ExecFileRunner } from "../hosts";
import { isolatedTestEnvironment, resolveProductIdentity, resolveRuntimeProfile, resolveTestProfileId, testProfileRoot } from "../runtime-profile";

export function bootstrapRuntimeProfile() {
  const testRoot = testProfileRoot();
  const productIdentity = resolveProductIdentity({ appPath: app.getAppPath() });
  const runtimeProfile = resolveRuntimeProfile(
    testRoot ? undefined : process.env.ELECTRON_RENDERER_URL,
    process.env.MOSHI_HUB_DEV_SLOT,
    app.getVersion(),
    testRoot ? resolveTestProfileId(testRoot, process.env.MOSHI_TEST_PROFILE_ID) : undefined,
    productIdentity,
  );

  if (testRoot) {
    const env = isolatedTestEnvironment(testRoot, process.env);
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(env, key)) delete process.env[key];
    }
    Object.assign(process.env, env);
    for (const directory of [env.HOME, env.TMPDIR, env.XDG_RUNTIME_DIR, join(testRoot, "workspaces")]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    app.setName(runtimeProfile.appName);
    const paths = {
      home: env.HOME,
      temp: env.TMPDIR,
      appData: join(testRoot, "appData"),
      userData: join(testRoot, "userData"),
      sessionData: join(testRoot, "sessionData"),
      documents: join(env.HOME, "Documents"),
      downloads: join(env.HOME, "Downloads"),
      desktop: join(env.HOME, "Desktop"),
      crashDumps: join(testRoot, "crashDumps"),
      logs: join(testRoot, "logs"),
    } as const;
    for (const [key, directory] of Object.entries(paths)) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      app.setPath(key as keyof typeof paths, directory);
    }
    app.commandLine.appendSwitch("use-mock-keychain");
    app.commandLine.appendSwitch("disable-background-networking");
    app.commandLine.appendSwitch("no-proxy-server");
    installTestDialogs(testRoot, env.MOSHI_TEST_DIALOG_PATH);
  } else if (runtimeProfile.development || !productIdentity.official) {
    app.setName(runtimeProfile.appName);
    app.setPath("userData", join(app.getPath("appData"), runtimeProfile.userDataDirectoryName));
  }

  const testRuntimeLog = testRoot && process.env.MOSHI_TEST_MODE === "1"
    ? join(testRoot, "test-runtime-state.jsonl")
    : undefined;
  function recordTestRuntime(event: string, detail?: string): void {
    if (!testRuntimeLog) return;
    try {
      appendFileSync(testRuntimeLog, `${JSON.stringify({ event, pid: process.pid, detail, time: Date.now() })}\n`, { mode: 0o600 });
    } catch (error) {
      console.error("Unable to write test runtime event", error);
    }
  }
  if (testRuntimeLog) {
    process.on("uncaughtExceptionMonitor", (error) => recordTestRuntime("main-exception", error.stack ?? error.message));
    app.on("quit", (_event, code) => recordTestRuntime("quit", String(code)));
  }

  function logWindow(window: BrowserWindow): void {
    if (!testRuntimeLog) return;
    recordTestRuntime("window-created");
    window.webContents.on("console-message", (details) => {
      if (details.level === "error") recordTestRuntime("renderer-console-error", details.message);
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      if (details.reason !== "clean-exit") recordTestRuntime("renderer-gone", JSON.stringify(details));
    });
  }

  return { testRoot, runtimeProfile, productIdentity, recordTestRuntime, logWindow };
}

function installTestDialogs(root: string, selectedPath?: string): void {
  // All main-process IPC modules share Electron's dialog object.
  dialog.showOpenDialog = async (first: BrowserWindow | Electron.OpenDialogOptions, second?: Electron.OpenDialogOptions) => {
    const options = second ?? (first as Electron.OpenDialogOptions);
    if (selectedPath) {
      try {
        const path = await realpath(resolve(root, selectedPath));
        const fromRoot = relative(await realpath(root), path);
        const entry = await stat(path);
        const inside = fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
        if (inside && (entry.isDirectory() ? options.properties?.includes("openDirectory") : entry.isFile() && options.properties?.includes("openFile"))) {
          return { canceled: false, filePaths: [path] };
        }
      } catch {
        // A missing fixture is indistinguishable from a canceled picker.
      }
    }
    return { canceled: true, filePaths: [] };
  };
  dialog.showSaveDialog = async () => ({ canceled: true, filePath: "" });
  dialog.showMessageBox = async (first: Electron.BaseWindow | Electron.MessageBoxOptions, second?: Electron.MessageBoxOptions) =>
    ({ response: (second ?? (first as Electron.MessageBoxOptions)).cancelId ?? 0, checkboxChecked: false });
  dialog.showErrorBox = (title, content) => console.error(title, content);
}

export function createTestKeychainRunner(): ExecFileRunner {
  const secrets = new Map<string, string>();
  return {
    async run(_file, [command, , account, , service], secret) {
      const key = JSON.stringify([service, account]);
      if (command === "add-generic-password" && secret !== undefined) {
        secrets.set(key, secret);
      } else if (command === "find-generic-password" && secrets.has(key)) {
        return { stdout: secrets.get(key)!, stderr: "" };
      } else if (!(command === "delete-generic-password" && secrets.delete(key))) {
        throw new CommandExecutionError("Test credential not found", 44);
      }
      return { stdout: "", stderr: "" };
    },
  };
}

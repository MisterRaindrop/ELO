/** Executable and process environment for a local daemon, independent of its endpoint. */
export type LaunchTarget =
  | { kind: "node"; engine: "node"; executable: string; entryPath: string; env?: NodeJS.ProcessEnv }
  | { kind: "rust"; engine: "rust"; binaryPath: string; args?: string[]; env?: NodeJS.ProcessEnv };

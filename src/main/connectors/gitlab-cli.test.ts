// glab is a fake throughout: nothing here runs glab or reaches GitLab.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { failed, ok } from "./connectors.test-support";
import { GLAB_ENV, GitLabCli, glabArgv, parseGlabConfigYaml } from "./gitlab-cli";

const { home } = vi.hoisted(() => ({ home: "/fixture-home" }));
vi.mock("node:os", () => ({ homedir: () => home }));
vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));

const MULTI_HOST_CONFIG = `git_protocol: ssh
editor: vim
check_update: false
hosts:
    gitlab.com:
        token: test-gitlab-gitlabcomtoken123456
        api_protocol: https
        api_host: gitlab.com
        user: alice
    "gitlab.example.com":
        token: "test-gitlab-tokentoken12345" # inline comment
        api_protocol: https
        user: example-user
    gitlab.internal:8443:
        token: test-gitlab-porttoken1234567890
        api_protocol: https
other_section:
    nested: ignored
`;

describe("parseGlabConfigYaml", () => {
  it("parses multiple hosts including ports and quoted hostnames", () => {
    expect(parseGlabConfigYaml(MULTI_HOST_CONFIG)).toEqual([
      {
        host: "gitlab.com",
        baseUrl: "https://gitlab.com",
        webBaseUrl: "https://gitlab.com",
        apiHost: "gitlab.com",
        subfolder: null,
        token: "test-gitlab-gitlabcomtoken123456",
        isOAuth2: null,
        user: "alice",
      },
      {
        host: "gitlab.example.com",
        baseUrl: "https://gitlab.example.com",
        webBaseUrl: "https://gitlab.example.com",
        apiHost: "gitlab.example.com",
        subfolder: null,
        token: "test-gitlab-tokentoken12345",
        isOAuth2: null,
        user: "example-user",
      },
      {
        host: "gitlab.internal:8443",
        baseUrl: "https://gitlab.internal:8443",
        webBaseUrl: "https://gitlab.internal:8443",
        apiHost: "gitlab.internal:8443",
        subfolder: null,
        token: "test-gitlab-porttoken1234567890",
        isOAuth2: null,
        user: null,
      },
    ]);
  });

  it("supports api_host, subfolder, OAuth2 fields, quoted values with # inside, and inline comments", () => {
    const yaml = `hosts:
  code.example.com:
    api_host: api.example.com # separate API host
    api_protocol: https
    subfolder: /gitlab/ # leading and trailing slashes stripped
    token: 'oauth2#token#with#hashes' # comment after single-quoted token
    is_oauth2: true
    oauth2_refresh_token: "refresh-token-value-123"
    client_id: "client-id-abc"
    user: "dev-user"
    custom_headers:
      X-Ignored: should-not-override
`;
    expect(parseGlabConfigYaml(yaml)).toEqual([
      {
        host: "code.example.com",
        baseUrl: "https://api.example.com/gitlab",
        webBaseUrl: "https://code.example.com/gitlab",
        apiHost: "api.example.com",
        subfolder: "gitlab",
        token: "oauth2#token#with#hashes",
        isOAuth2: true,
        user: "dev-user",
      },
    ]);
  });

  it("rejects hosts with non-https api_protocol or http:// api_host before any network call", () => {
    const yaml = `hosts:
  insecure.example.com:
    token: test-gitlab-insecuretoken123456
    api_protocol: http
  scheme.example.com:
    token: test-gitlab-schemetoken12345678
    api_host: http://scheme.example.com
  secure.example.com:
    token: test-gitlab-securetoken12345678
    api_protocol: https
    subfolder: gitlab
`;
    expect(parseGlabConfigYaml(yaml)).toEqual([
      {
        host: "secure.example.com",
        baseUrl: "https://secure.example.com/gitlab",
        webBaseUrl: "https://secure.example.com/gitlab",
        apiHost: "secure.example.com",
        subfolder: "gitlab",
        token: "test-gitlab-securetoken12345678",
        isOAuth2: null,
        user: null,
      },
    ]);
  });

  it("ignores masked *** tokens so keyring fallback can resolve them", () => {
    const yaml = `hosts:
  keyring.example.com:
    token: "**************************"
    api_protocol: https
`;
    expect(parseGlabConfigYaml(yaml)).toEqual([
      {
        host: "keyring.example.com",
        baseUrl: "https://keyring.example.com",
        webBaseUrl: "https://keyring.example.com",
        apiHost: "keyring.example.com",
        subfolder: null,
        token: null,
        isOAuth2: null,
        user: null,
      },
    ]);
  });
});

describe("GitLabCli", () => {
  const mac = { id: "mac" } as HostRecord;

  it("builds argv with BSD env -u flags before KEY=VAL assignments, unsetting GITLAB_HOST, GLAB_DEBUG_HTTP, and token envs", () => {
    const argv = glabArgv(["config", "get", "token", "--host", "gitlab.example.com"]);
    expect(argv).toEqual([
      "env",
      "-u",
      "GLAB_DEBUG_HTTP",
      "-u",
      "GITLAB_HOST",
      "-u",
      "GITLAB_TOKEN",
      "-u",
      "GITLAB_ACCESS_TOKEN",
      "-u",
      "OAUTH_TOKEN",
      "NO_PROMPT=1",
      "GLAB_CHECK_UPDATE=false",
      "NO_COLOR=1",
      "CLICOLOR=0",
      "DEBUG=0",
      "glab",
      "config",
      "get",
      "token",
      "--host",
      "gitlab.example.com",
    ]);

    // Every `-u` option must appear before the first `KEY=VAL` assignment for macOS/BSD `env`.
    const firstAssignment = argv.findIndex((item) => item.includes("="));
    const lastUnset = argv.lastIndexOf("-u");
    expect(lastUnset).toBeGreaterThan(0);
    expect(lastUnset + 1).toBeLessThan(firstAssignment);
  });

  it("does not expose network-calling glab api or authStatus methods", () => {
    const cli = new GitLabCli({ commands: { run: vi.fn() }, host: () => mac });
    expect("api" in cli).toBe(false);
    expect("authStatus" in cli).toBe(false);
  });

  it("discover() runs 100% offline, reads inline & keyring tokens + OAuth2 metadata, and never calls auth status or api", async () => {
    const yaml = `hosts:
  gitlab.com:
    token: test-gitlab-inline1234567890
    is_oauth2: false
    user: alice
  keyring.example.com:
    api_protocol: https
    subfolder: gitlab
  insecure.example.com:
    token: test-gitlab-neverused12345678
    api_protocol: http
`;
    const run = vi.fn(async (_host: HostRecord, opts: { argv: readonly string[] }) => {
      const args = opts.argv.slice(GLAB_ENV.length + 1);
      if (args[0] === "--version") return ok("glab version 1.50.0\n");
      if (args.join(" ") === "config get token --host keyring.example.com") return ok("oauth2-keyring-token-xyz\n");
      if (args.join(" ") === "config get is_oauth2 --host keyring.example.com") return ok("true\n");
      if (args.join(" ") === "config get oauth2_refresh_token --host keyring.example.com") return ok("rt-keyring-refresh-123\n");
      if (args.join(" ") === "config get client_id --host keyring.example.com") return ok("cid-keyring-456\n");
      return failed("key not found", 1);
    });

    const cli = new GitLabCli({
      commands: { run },
      host: () => mac,
      readConfigFile: async () => yaml,
      env: {},
    });

    const result = await cli.discover();
    expect(result).toEqual({
      glabAvailable: true,
      hosts: [
        {
          host: "gitlab.com",
          baseUrl: "https://gitlab.com",
          user: "alice",
          source: "glab",
          credential: { token: "test-gitlab-inline1234567890", kind: "private-token" },
        },
        {
          host: "keyring.example.com",
          baseUrl: "https://keyring.example.com/gitlab",
          user: null,
          source: "glab",
          credential: {
            token: "oauth2-keyring-token-xyz",
            kind: "bearer",
          },
        },
      ],
      error: null,
    });

    // Strictly offline: never calls `auth status` or `api`.
    for (const [, opts] of run.mock.calls) {
      const subcommand = opts.argv[GLAB_ENV.length + 1];
      expect(["--version", "config"]).toContain(subcommand);
      expect(opts.argv).not.toContain("auth");
      expect(opts.argv).not.toContain("api");
    }
  });

  it("discover() includes GITLAB_TOKEN env host (HTTPS only) and avoids duplicates", async () => {
    const run = vi.fn(async () => ok("glab version 1.50.0\n"));
    const cli = new GitLabCli({
      commands: { run },
      host: () => mac,
      readConfigFile: async () => null,
      env: { GITLAB_TOKEN: "test-gitlab-envtoken1234567890", GITLAB_HOST: "https://env.example.com/gitlab" },
    });

    const result = await cli.discover();
    expect(result).toEqual({
      glabAvailable: true,
      hosts: [
        {
          host: "env.example.com",
          baseUrl: "https://env.example.com/gitlab",
          user: null,
          source: "env",
          credential: { token: "test-gitlab-envtoken1234567890", kind: "private-token" },
        },
      ],
      error: null,
    });

    // Rejects http:// GITLAB_HOST without leaking or adding it.
    const insecureCli = new GitLabCli({
      commands: { run },
      host: () => mac,
      readConfigFile: async () => null,
      env: { GITLAB_TOKEN: "test-gitlab-envtoken1234567890", GITLAB_HOST: "http://insecure.example.com" },
    });
    const insecureResult = await insecureCli.discover();
    expect(insecureResult.hosts).toEqual([]);
    expect(insecureResult.error).toContain("glab auth login");
  });

  it("discover() reports missing glab clearly on exitCode 127", async () => {
    const run = vi.fn(async () => failed("zsh: command not found: glab", 127));
    const cli = new GitLabCli({
      commands: { run },
      host: () => mac,
      readConfigFile: async () => null,
      env: {},
    });
    const result = await cli.discover();
    expect(result.glabAvailable).toBe(false);
    expect(result.hosts).toEqual([]);
    expect(result.error).toContain("glab");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(mac, expect.objectContaining({ cwd: "/", login: true, argv: [...GLAB_ENV, "glab", "--version"] }));
  });

  it("discover() preserves glabAvailable=true and redacts secrets on transient runner errors", async () => {
    const fakePat = `glpat-${"testtoken".repeat(2)}`;
    const run = vi.fn(async () => { throw new Error(`command timed out with token ${fakePat}`); });
    const cli = new GitLabCli({
      commands: { run },
      host: () => mac,
      readConfigFile: async () => null,
      env: {},
    });
    const result = await cli.discover();
    expect(result.glabAvailable).toBe(true);
    expect(result.hosts).toEqual([]);
    expect(result.error).not.toContain(fakePat);
    expect(result.error).toContain("***");
  });

  it("tokenFor() works 100% offline across config.yml, glab config get, and env fallback without ever calling auth status", async () => {
    const run = vi.fn();
    const yaml = `hosts:
  insecure.example.com:
    token: test-gitlab-blocked1234567890
    api_protocol: http
`;
    const cli = new GitLabCli({
      commands: { run },
      host: () => mac,
      readConfigFile: async () => yaml,
      env: { GITLAB_ACCESS_TOKEN: "test-gitlab-envfallback123456", GITLAB_HOST: "env.example.com" },
    });

    // Rejects invalid hostnames and http-configured hosts without invoking glab.
    expect(await cli.tokenFor("")).toBeNull();
    expect(await cli.tokenFor("--evil")).toBeNull();
    expect(await cli.tokenFor("bad host")).toBeNull();
    expect(await cli.tokenFor("https://code.example.com/gitlab")).toBeNull();
    expect(await cli.tokenFor("http://code.example.com")).toBeNull();
    expect(await cli.tokenFor("insecure.example.com")).toBeNull();
    expect(run).not.toHaveBeenCalled();

    // Standard private-token from offline glab config get.
    run
      .mockResolvedValueOnce(ok("test-gitlab-configtoken123456\n"))
      .mockResolvedValueOnce(ok("false\n"));
    expect(await cli.tokenFor("code.example.com")).toEqual({ token: "test-gitlab-configtoken123456", kind: "private-token" });
    expect(run).toHaveBeenNthCalledWith(1, mac, expect.objectContaining({ argv: [...GLAB_ENV, "glab", "config", "get", "token", "--host", "code.example.com"] }));
    expect(run).toHaveBeenNthCalledWith(2, mac, expect.objectContaining({ argv: [...GLAB_ENV, "glab", "config", "get", "is_oauth2", "--host", "code.example.com"] }));

    // OAuth2 bearer token from offline glab config get (never reads/rotates refresh_token).
    run
      .mockResolvedValueOnce(ok("oauth2-bearer-token-98765\n"))
      .mockResolvedValueOnce(ok("true\n"));
    expect(await cli.tokenFor("gitlab.com")).toEqual({
      token: "oauth2-bearer-token-98765",
      kind: "bearer",
    });

    // Masked *** token from config get is ignored, falling back to env if matching host or null otherwise.
    run.mockResolvedValueOnce(ok("**************************\n"));
    expect(await cli.tokenFor("missing.example.com")).toBeNull();

    run.mockResolvedValueOnce(failed("key not found", 1));
    expect(await cli.tokenFor("env.example.com")).toEqual({ token: "test-gitlab-envfallback123456", kind: "private-token" });

    // Confirm no call ever ran `auth` or `api`.
    for (const [, opts] of run.mock.calls) {
      expect(opts.argv).not.toContain("auth");
      expect(opts.argv).not.toContain("api");
    }
  });
});

it("handles repeated hosts sections and escaped scalars without accepting malformed host keys", () => {
  const yaml = String.raw`hosts: {}
hosts:
  "gitlab\x.example.com":
    token: "opaque\"#quoted"
    user: "multi\nline\rwith\ttabs"
  'gitlab''bad.example.com':
    token: unused
  "unterminated.example.com:
    token: ignored
hosts:
    alternate.example.com:
      token: 'opaque''rest'
      user: "alice"
`;
  expect(parseGlabConfigYaml(yaml)).toMatchObject([
    { host: "gitlabx.example.com", token: 'opaque"#quoted', user: null },
    { host: "alternate.example.com", token: "opaque'rest", user: "alice" },
  ]);
});

it("does not use an environment token when the configured GitLab path is invalid", async () => {
  const yaml = `hosts:
  gitlab.example.com:
    token: previously-valid
  gitlab.example.com:
    subfolder: gitlab?untrusted=yes
`;
  const run = vi.fn().mockResolvedValue(ok("glab 1.50"));
  const cli = new GitLabCli({
    commands: { run }, host: () => ({ id: "mac" }) as HostRecord, readConfigFile: async () => yaml,
    env: { GITLAB_TOKEN: "fixture-env-token", GITLAB_HOST: "gitlab.example.com" },
  });
  expect(parseGlabConfigYaml(yaml)).toEqual([]);
  await expect(cli.tokenFor("gitlab.example.com")).resolves.toBeNull();
  await expect(cli.discover()).resolves.toMatchObject({ glabAvailable: true, hosts: [] });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith({ id: "mac" }, expect.objectContaining({ argv: glabArgv(["--version"]) }));
});

it("checks explicit and XDG glab directories before home directories and resolves API host aliases", async () => {
  const env = { GLAB_CONFIG_DIR: " /fixture-glab ", XDG_CONFIG_HOME: "/fixture-xdg" };
  const read = vi.mocked(readFile).mockReset().mockRejectedValue(new Error("config missing"));
  const run = vi.fn().mockResolvedValue(failed("", 2));
  const cli = new GitLabCli({ commands: { run }, host: () => ({ id: "mac" }) as HostRecord, env });
  const candidates = [
    join("/fixture-glab", "config.yml"),
    join("/fixture-xdg", "glab-cli", "config.yml"),
    join(home, ".config", "glab-cli", "config.yml"),
    join(home, "Library", "Application Support", "glab-cli", "config.yml"),
  ];
  try {
    await expect(cli.discover()).resolves.toEqual({
      glabAvailable: true, hosts: [], error: "glab --version failed (2)",
    });
    expect(read.mock.calls).toEqual(candidates.map((path) => [path, "utf8"]));

    read.mockClear().mockImplementation(async (path) => {
      if (path !== candidates[1]) throw new Error("config missing");
      return `hosts:
  gitlab.example.com:
    api_host: api.example.com
    token: fixture-config-token
    is_oauth2: true
`;
    });
    await expect(cli.tokenFor("API.EXAMPLE.COM")).resolves.toEqual({ token: "fixture-config-token", kind: "bearer" });
    expect(read.mock.calls).toEqual(candidates.slice(0, 2).map((path) => [path, "utf8"]));
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    read.mockReset();
  }
});

it("falls back to a matching environment token when the host runner rejects a keyring lookup", async () => {
  const run = vi.fn().mockRejectedValue(new Error("keyring locked"));
  const cli = new GitLabCli({
    commands: { run }, host: () => ({ id: "mac" }) as HostRecord, readConfigFile: async () => null,
    env: { GITLAB_TOKEN: "fixture-fallback-token" },
  });
  await expect(cli.tokenFor("gitlab.com")).resolves.toEqual({ token: "fixture-fallback-token", kind: "private-token" });
  await expect(cli.tokenFor("other.example.com")).resolves.toBeNull();
  expect(run.mock.calls.map(([, options]) => options.argv)).toEqual([
    glabArgv(["config", "get", "token", "--host", "gitlab.com"]),
    glabArgv(["config", "get", "token", "--host", "other.example.com"]),
  ]);
});

import { describe, expect, it } from "vitest";
import { describeGhFailure } from "./GitHubCliService";

const failed = (stderr: string, exitCode = 1) => ({ exitCode, stdout: "", stderr, truncated: false });

describe("describeGhFailure", () => {
  it("says a repository whose remotes are not on GitHub is not on GitHub, though gh mentions gh auth login", () => {
    // What gh 2.x prints for a repository whose only remote is a local bare repository.
    const message = "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`";
    expect(describeGhFailure(failed(message), "读取 PR")).toBe("未识别这个仓库的 GitHub 或 GitLab 远端。自建 GitLab 可在设置的 GitLab 连接器中添加主机。");
  });

  it("still says gh is not logged in when it is not", () => {
    expect(describeGhFailure(failed("To get started with GitHub CLI, please run:  gh auth login"), "读取 PR")).toContain("还没有登录 GitHub");
    expect(describeGhFailure(failed("HTTP 401: Bad credentials (https://api.github.com/graphql)"), "读取 PR")).toContain("还没有登录 GitHub");
  });

  it("says gh is missing", () => {
    expect(describeGhFailure(failed("sh: gh: command not found", 127), "读取 PR")).toContain("没有安装 GitHub CLI");
  });
});

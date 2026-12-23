# 操作系统沙箱

[首页](../../README.zh-CN.md) · [English](../en/os-sandboxing.md)

ELO 的操作系统沙箱引擎在实际执行任务的主机上封装命令。macOS 使用 Seatbelt，Linux 使用 bubblewrap。也可显式选择在已运行的 Dev Container 内执行命令。启动器可通过 `src/main/sandbox/index.ts` 调用引擎。桌面端的策略选择，以及会话和 Bot 启动器接入，属于 Wave 2 集成工作。

## 策略

调用 `wrapCommand()` 时传入 `SandboxProfile`。以下示例允许命令在工作区内构建，并禁用网络。

```ts
const profile: SandboxProfile = {
  mode: "workspace-write",
  backend: "auto",
  required: true,
  workspaceRoot: "/path/to/worktree",
  additionalReadPaths: ["/path/to/toolchain"],
  denyReadPaths: [".env.local"],
  networkAccess: "none",
  envAllowlist: ["PATH", "HOME", "LANG", "TMPDIR"],
};
```

| 字段 | 行为 |
| --- | --- |
| `mode` | `off` 返回原命令。`read-only` 禁止写入主机上的工作区。`workspace-write` 允许写入工作区和显式授权的路径。 |
| `backend` | `auto` 选择可用的主机操作系统沙箱。`seatbelt` 和 `bubblewrap` 指定后端。`devcontainer` 采用容器自身的执行配置。`none` 关闭封装。 |
| `required` | 必须启用沙箱时设为 `true`。沙箱被关闭或不可用时，命令启动前报错。可选的 `auto` 策略可返回 `backend: "none"` 和 `fallbackReason`。显式指定的后端不可用时会报错。 |
| `workspaceRoot` | 已存在的工作区目录。相对路径以启动器的工作目录为基准。 |
| `additionalReadPaths`、`additionalWritePaths` | 扩展读写权限。相对路径以工作区为基准，`~/` 展开为主机用户的家目录。写权限只在 `workspace-write` 模式生效。Linux 的绑定源路径必须已存在。 |
| `denyReadPaths` | 在默认排除的 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/Library/Keychains`、`~/.config/gh`、`~/.kube` 基础上追加路径。排除项优先于操作系统后端的授权。 |
| `networkAccess` | 启用操作系统沙箱时默认为 `none`。访问本地 MCP 服务或代理时可选 `loopback`，任务需要完整网络访问时可选 `full`。 |
| `envAllowlist` | 按变量名精确匹配，过滤传给启动进程的环境变量。空列表表示不传递继承值，省略该字段则沿用启动环境。 |

## macOS Seatbelt

引擎调用 `/usr/bin/sandbox-exec` 为短生命周期进程应用策略，以验证后端可用性。生成的 SBPL 从 `(deny default)` 开始，允许读取系统工具、库、工作区和已声明的路径。凭据排除项同时限制写入和可执行映射。`workspace-write` 模式会创建独立的临时目录，并允许写入该目录、工作区和显式授权的路径。`read-only` 模式不生成文件写入授权。

`loopback` 允许访问 Mac 上的 localhost IP 端点。`full` 启用主机网络。可用性取决于 macOS 和启动 ELO 的进程。即使二进制存在，外层沙箱也可能阻止应用 Seatbelt 策略。

## Linux bubblewrap

在实际执行任务的主机上安装 `bwrap`。探测会验证命名空间和沙箱能否启动。主机需允许非特权用户命名空间，并提供支持 `--disable-userns` 的 bubblewrap。

沙箱以只读方式挂载主机上存在的 `/usr`、`/bin`、`/lib`、`/lib64` 和 `/etc`，并建立独立的 `/tmp`、`/proc` 和 `/dev`。Linux 上若 `/bin` 或库目录链接到 `/usr`，沙箱会保留这些符号链接。工作区按策略进行只读或读写挂载。引擎在挂载命名空间内覆盖原本可见的排除文件和目录。两种模式都可在独立的 `/tmp` 中创建临时文件。

`none` 使用独立的网络命名空间，并通过 seccomp 阻止创建网络套接字。`loopback` 在独立命名空间中开放 IP 套接字，因此 MCP 服务或代理也需要运行在同一命名空间。`full` 共享主机网络命名空间。受限网络模式目前支持 Linux 上原生运行的 x64 和 arm64 进程。

## Dev Container

安装 Dev Container CLI，并提前启动可信的开发容器。ELO 依次检查 `.devcontainer/devcontainer.json` 和 `.devcontainer.json`，支持 JSONC 注释和尾随逗号，并使用 `devcontainer exec --workspace-folder` 执行。启动器传入 `containerId` 时，ELO 检查 Docker 目标容器是否正在运行，再使用 `docker exec`。

挂载、网络、用户和容器环境由正在运行的容器决定。通过管理器显式启用该后端时，设置 `backend: "devcontainer"`、`mode: "workspace-write"`、`networkAccess: "full"` 和 `required: false`，并且不指定主机路径权限覆盖项。环境变量白名单作用于主机上的 CLI 进程。容器内变量仍来自容器及其配置。

## 威胁模型

操作系统策略限制所启动进程及其子进程的文件与网络访问。如果任务必须在沙箱内运行，请设置 `required: true`。进程仍能读取已出现在授权文件、获准环境变量或继承描述符中的凭据信息。文件排除规则按路径生效。同一内容的独立副本，或位于其他已授权路径的硬链接，仍可被读取。通过可信的启动器配置路径和挂载源，并在准备和启动之间保持路径稳定。可访问的代理可以使用代理本身的权限执行操作。

Dev Container 继承运行中容器的权限。用于执行任务前，请检查镜像、启动配置、主机可写挂载、容器运行时套接字挂载和网络。此封装不提供资源配额或虚拟机隔离。

## 启动器集成

在实际执行命令的主机上调用 `detectCapabilities()`。将命令及参数数组传给 `wrapCommand()`，然后直接使用返回的 `command`、`args`、`cwd` 和 `env` 启动进程。如有 `extraStdio`，将其追加到标准输入、标准输出和标准错误之后。Linux 受限网络后端使用描述符 3 传递 seccomp 过滤器。进程退出或启动失败后调用 `cleanup()`。封装器启动失败时按任务启动失败处理。如果可选策略返回未封装的命令，向调用方显示 `fallbackReason`。

macOS 测试调用真实的 Seatbelt 二进制，验证工作区内写入成功、工作区外同级路径写入失败，以及只读模式拒绝工作区内写入。非 macOS 主机和连宽松 Seatbelt 策略都无法应用的外层沙箱环境会跳过此测试。

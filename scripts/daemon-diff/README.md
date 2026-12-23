# WP-11 VT 差分

在工作树根目录运行以下命令。驱动使用现有 Node 依赖和锁定的 Cargo workspace，默认会构建 release binary。默认 Cargo 构建目录为系统临时目录下的 `moshi-wp11-target`，可用 `CARGO_TARGET_DIR` 覆盖。可用 `MOSHI_DAEMON_DIFF_BIN` 指定另一份兼容可执行文件。

```sh
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="$HOME/.cargo/moshi-wp11-target"
node scripts/daemon-diff/run-vt-diff.mjs
```

## JSONL 接口

每行一个 UTF-8 JSON 对象。两个适配器均以 80×24 启动，每个请求返回一行 JSON。输入错误、读取失败或请求超时会使驱动以非零状态退出。

| 请求 | 响应 |
| --- | --- |
| `{"op":"feed","bytesBase64":"..."}` | `events` 包含本次完成的 clipboard、shellMarks、programStatus 和 replies |
| `{"op":"resize","cols":120,"rows":40}` | `{}` |
| `{"op":"attach","clientId":"c1"}` | `clientId` 和完整 `state` |
| `{"op":"exportSnapshot"}` | `snapshot` 和 `state` |
| `{"op":"restoreSnapshot","snapshot":{...}}` | 使用回放输入源恢复，返回 `state` |
| `{"op":"checkpoint","dir":"..."}` | `snapshot` 和 `state`，提供目录后也落盘，后续增量进入该目录的日志 |
| `{"op":"checkpoint"}` | `snapshot` 和 `state`，已开启日志时提交当前目录的新 generation |
| `{"op":"restoreFromDisk","dir":"..."}` | `state`、安全前缀恢复标记 `partial` 和恢复期间产生的 `events` 数组，门禁要求数组长度为 0 |
| `{"op":"clear"}` | 模拟 daemon 清历史，返回 `{}` |

`state.normal` 包含历史和可视行，`state.alternate` 包含活动备用屏。光标坐标从 0 开始，顺序为列、行。光标等待换行时列可等于屏宽。单元格宽度 0 表示宽字符的占位格。颜色值为 `null`、调色板索引或 `[r,g,b]`。属性位依次表示 bold、italic、underline、inverse、dim、hidden、strike。空格与空单元格的显示比较沿用仓库的 `serialize-grid-cell-descriptors.ts` 规则。

每个必测 fixture 都以原始分包、固定种子 `0x3a5301c` 的 1–19 字节分包和逐字节分包运行。门禁逐包比较事件，并在 fixture 的观测点比较完整状态和各轮累计结果。普通 `exportSnapshot` 还执行 ANSI 双向回放和 Rust 自身往返。`rustSnapshotRoundtrip` 对两端的实时网格做同样的比较，再验证 Rust 自身往返，覆盖 Node ANSI 会丢失的独立占位格和首行续接标记。缺少必测 fixture、出现 skip 或观测不一致都会失败。

40 组固定种子随机 resize 用例各运行 12 轮。每轮写入混合 ASCII、中文、emoji、空格和 CRLF 的文本，并随机设置 4–24 列、3–8 行。写入和 resize 后各比较一次完整实时状态。遇到差异时，驱动报告用例、种子、操作和首个不同字段，并以非零状态退出。

磁盘场景交换实际文件，直接比较 `output.log`，并验证带有 OSC 7501 请求的历史回放保持静默。`tearLog` 写入半帧，`damageCheckpoint` 截断 checkpoint 并提供用于补全 `cwd` 的元数据。运行目录由 `os.tmpdir()` 分配，Rust 测试使用 `tempfile::tempdir()`。

Node 的 OSC 52 事件由 `node-vt-adapter.ts` 注册的测试 handler 捕获。生产 daemon 不直接操作剪贴板。Rust 在实时流中为 OSC 52 保留最多 1 MiB 的编码载荷，超限时丢弃该条命令。

`pendingUtf8Base64` 记录半截 UTF-8，`gridMetadata` 保存 ANSI 无法完整表达的网格信息。Rust 在内存快照和 checkpoint 恢复时读取这些字段。OCKL v1 输出记录存放已解码的 Unicode 文本，旧 Node 冷恢复器会忽略这些扩展字段。

## Ghostty 候选探针

安装对应 C ABI 后，可将同一批 fixture 的原始分包额外送入 libghostty-vt 1.0.2。探针需要 Python 3.10+，以本机可加载的动态库路径作为参数。它通过 C ABI 检查活动屏文本、尺寸和光标，尝试原生 VT formatter 往返，并用主门禁生成的文件读取磁盘场景。候选差异会附带首个不同字段并令这次探针运行失败。候选范围和构建结果见 [VT-SELECTION.md](../../crates/moshi-daemon/VT-SELECTION.md)。

```sh
MOSHI_GHOSTTY_VT_LIB=/path/to/libghostty-vt.dylib node scripts/daemon-diff/run-vt-diff.mjs
```

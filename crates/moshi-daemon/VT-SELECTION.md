# WP-11 VT 内核选型

2026-12-04 决定。Phase 3 daemon 采用 `alacritty_terminal 0.26.0`，由 Cargo.lock 固定依赖。macOS arm64 上的 Node/xterm 与 Rust release 在已覆盖的 **15 个确定性 fixture + 40 组固定种子随机 resize 模糊用例**内 **0 skip、100% 一致**，已知差异见下表。确定性 fixture 跑原始分包、固定种子 `0x3a5301c` 的随机小片和逐字节分包。随机用例在 4–24 列、3–8 行的窗口中交替输入 ASCII、中文、emoji、空格和 CRLF，并在写入与 resize 后分别比较实时状态。Daemon、pane 与 bridge 的生产接线和进程所有权由 WP-12 实现。

## 构建实测

`fa6e487` 在 macOS arm64 上使用 Rust 1.100.1，启用 thin LTO、单个 codegen unit 和 strip，release 单文件为 1,117,136 B，Cargo 首次使用该配置耗时 14.01 s。`otool -L` 列出系统的 libiconv 和 libSystem。

下表保留 `3a5301c` 的选型实测。主机为 Apple M5 Pro，时间为已有下载缓存、目标尚未编译时的本机 wall time。Rust 数字来自当时的默认 Cargo release 单一可执行文件。Ghostty 数字来自启用 SIMD、`ReleaseFast`、`-Dstrip=true` 的 C 库。

| 目标 | Moshi daemon 可执行文件 | Cargo 耗时 | libghostty-vt 动态库 | libghostty-vt 静态库 | Zig 耗时 |
| --- | ---: | ---: | ---: | ---: | ---: |
| macOS arm64 | 1,443,216 B | 10.22 s | 1,867,464 B | 3,653,296 B | 77.25 s |
| Linux x64 musl | 1,783,392 B | 9.85 s | 2,403,672 B | 6,171,892 B | 30.49 s |
| Linux arm64 musl | 1,827,624 B | 6.01 s | 2,066,408 B | 4,357,494 B | 34.90 s |

选型时，Linux Rust 文件均经 `file` 确认为静态 ELF，x64 为 static PIE。两份 Linux release 在对应架构的容器中通过当时的 8 个 fixture。本轮复测使用 macOS arm64。Linux 目标用 rustup 分发的 musl target 和 `rust-lld` 完成交叉链接。生产构建无需 Zig、Ghostty 绑定或随包分发的 VT 动态库。

## 同一批输入对两种候选的验证

**Alacritty** 提供 VT parser、属性网格和滚动历史。Moshi 适配层处理 Unicode 16 簇宽、窗口重排、保存光标、编辑、鼠标模式、OSC 事件和半截序列。`snapshot.rs` 共 560 行（含空行和注释），负责网格及链接投影、ANSI 快照序列化、模式补发和恢复。恢复先建立两块屏幕、样式、链接和模式，再还原 parser 尾段和半截 UTF-8。程序状态的回复只从实时流产生，OSC 52 只产生结构化事件。

Node 侧使用仓库原有 xterm emulator、`TerminalHistorySessionWriter` 与 `HistoryReader`。门禁检查完整网格、模式、事件、双向 ANSI 回放和后续输入。两个 Node ANSI 会丢失信息的场景比较实时状态，并验证 Rust 自身精确往返。磁盘场景交换实际的 checkpoint 与 OCKL 文件，比较日志原始字节，并验证完整日志、撕裂尾部、损坏 checkpoint 换代以及历史 OSC 7501 静默。

**Ghostty** 的选型实测使用发布版 libghostty-vt 1.0.2 的 C ABI。构建固定 Zig 0.17.0，使用校验过 SHA-256 的官方源包和同版离线依赖包。macOS 装载了该版本的动态库，Linux x64/arm64 的静态、动态库均交叉编译成功。[Ghostty 安装与构建](https://lib.ghostty.org/vt/installing.html) · [Ghostty ABI 稳定性](https://lib.ghostty.org/vt/stability.html)

选型时 Ghostty 裸 C ABI 探针读取原有 8 个 fixture，比较活动屏文本、尺寸、光标和原生 formatter 回放，**40 次观测中 22 次相同、18 次有差异**。例如 emoji 簇序列结束时的光标列是 22，Node 参考值是 16。原生 formatter 回放后，半截 UTF-8 和 CSI/OSC/DCS 的续写也有差异。探针只读取其他引擎生成的 checkpoint 和 OCKL，未实现 Moshi OSC 适配、完整属性网格投影或 OCKL 写入。该数字衡量同一批输入下原生 C ABI 的有限投影，Alacritty 数字衡量接入 Moshi 适配层后的端到端契约。Ghostty 本轮完成了头文件与导出符号核验。

相邻源码仓库的 `moshi-ios/Packages/Ghostty/Ghostty.ref` 固定至 `765ea37ad64f7e3a48f6ac27a70ad7fb6f31b9bb`。本机 iOS arm64 XCFramework 的 `Headers/libghostty/ghostty.h` 和 `nm -gU` 都确认其入口为 `ghostty_surface_new`、`ghostty_surface_write_buffer`、`ghostty_surface_write_buffer_replay`，含 host-managed surface I/O。该静态库未导出探针使用的 `ghostty_version`、`ghostty_terminal_new`、`ghostty_terminal_vt_write` 和 `ghostty_formatter_terminal_new`。独立 1.0.2 的 headless Terminal 和 Formatter ABI 需单独绑定，iOS slice 无法直接加载运行该探针。[iOS 固定的 Ghostty 提交](https://github.com/ghostty-org/ghostty/commit/765ea37ad64f7e3a48f6ac27a70ad7fb6f31b9bb) · [1.0.2 Terminal ABI](https://lib.ghostty.org/vt/group__terminal.html) · [1.0.2 Formatter ABI](https://lib.ghostty.org/vt/group__formatter.html)

## 兼容边界

`TerminalEmulator` 的公开类型由 Moshi 定义。Phase 5 Metal 阶段可通过同一个 trait 接入 libghostty-vt，让 UI 渲染和磁盘契约继续使用各自的接口。旧 Node 冷恢复器会忽略用于跨半截 UTF-8 的 `pendingUtf8Base64` 扩展。正常 Node OCKL 输出记录和两端运行时的分包解码保持兼容。Rust writer 在超过现有 Node 文件大小上限时返回错误，生产 owner 可据此触发 checkpoint 策略。

## 已知差异

| 场景 | 差异 |
| --- | --- |
| OSC 133 分包 | Node 的 `shell-marks.ts` 在 OSC 133 的 ST 分隔符拆为 `ESC` 与 `\\` 时丢弃该标记。Rust 会在收到 `\\` 时发出标记。两端的分包门禁使用 BEL 结束的 OSC 133。 |
| kitty 键盘标志恢复 | Rust 从 checkpoint 恢复标志，超出字段范围的安全整数会先 clamp。Node 的 `replayTerminalSnapshot` 会恢复标志，`HistoryReader` 的增量复放路径在生成下一份快照前未补发这些标志。 |
| ANSI 网格状态 | Node ANSI 序列化会丢掉 `ICH` 在宽字符占位格上生成的独立占位格，以及滚动后位于缓冲区首行的续接标记。Rust 在 `gridMetadata` 中保存这两类状态及绝对保存光标行。 |
| 极窄窗口 | 2 列时宽字符折行存在差异，Node 在窄窗的 ANSI 导出中可能加入 `-`。随机 resize 用例从 4 列起测，并比较实时网格。 |
| OSC 大小限制 | Node 的测试 handler 使用 xterm 自身的 OSC 上限。Rust 的实时 OSC 52 载荷上限为 1 MiB。快照中的通用半截转义序列保留上限沿用 Node 的 4096 UTF-16 单元策略。 |

## 复跑

```sh
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="$HOME/.cargo/moshi-wp11-target"

cargo test --workspace
cargo build --release -p moshi-daemon
node scripts/daemon-diff/run-vt-diff.mjs
npm run typecheck

CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
  cargo build --locked --release -p moshi-daemon --target x86_64-unknown-linux-musl
CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
  cargo build --locked --release -p moshi-daemon --target aarch64-unknown-linux-musl
```

从 Ghostty 发布源包根目录，使用对应的离线依赖目录复跑候选构建。对三个目标分别设置 `target` 为 `aarch64-macos`、`x86_64-linux-musl` 和 `aarch64-linux-musl`。探针使用本机动态库，调用方式见 [差分驱动说明](../../scripts/daemon-diff/README.md)。

```sh
zig build --prefix "$prefix" --system "$ghostty_deps" \
  -Dtarget="$target" -Dcpu=baseline -Doptimize=ReleaseFast -Dstrip=true
```

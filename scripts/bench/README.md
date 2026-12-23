# Phase 0 同口径基线

在基准 Mac 的图形会话中运行。CLI 使用 Node.js 24+，无需安装 bench 专用依赖。默认在当前工作树验证 `fe6628f` 祖先关系，并记录工作树 HEAD、`gitShallow`、实际产物版本与 ASAR SHA-256。显式传入 `--skip-ancestor-check` 时，报告的 `ancestorVerified` 为 `null`。请使用由所记录提交构建的产物，并保留构建来源。一次采集产生一份 JSON，`--out` 省略时写到 stdout。

## 包体

```bash
node scripts/bench/collect-baseline.mjs --mode package \
  --app "/Applications/ELO.app" --out /tmp/moshi-package.json

node scripts/bench/collect-baseline.mjs --mode package \
  --app release/mac-arm64 --artifact release/ELO-0.20.0-arm64.dmg \
  --artifact release/ELO-0.20.0-arm64.zip --out /tmp/moshi-release.json
```

用于正式体积对比的构建遵循总纲的 clean `npm ci` 口径。可以传入 `.app`、包含唯一目标产物的 release 目录或 electron-builder 的 unpacked 目录。每个目录合计按常规文件的逻辑长度计算，并按设备号和 inode 合并硬链接。符号链接及文件系统块、目录元数据各自不计。ASAR 单独列出 8 字节前缀、索引头、实际打包 payload、按目录分组及 `node_modules` Top 20。ASAR 索引声明的 unpacked 字节与磁盘上的实际 unpacked 字节分别列出。资源、Frameworks、DMG 和 ZIP 均使用同一字节单位。残留清单标出具体存放位置。

## 场景与内存

以下是可填写的 `/tmp/moshi-scenario.json` 示例。将数值换成该轮实际场景，尤其需区分可见 pane 数和后台 PTY 数。包体模式可省略场景文件。

```json
{
  "displayRefreshHz": 120,
  "displayAdaptiveProMotion": false,
  "devicePixelRatio": 2,
  "windowCount": 1,
  "visiblePaneCount": 1,
  "hostTopology": "6 PTY across 1 local + 4 SSH hosts (2 daemon, 2 tmux)",
  "profileName": "moshi-hub",
  "workload": {
    "track": 3,
    "round": 1
  }
}
```

有图形会话时脚本用 AppKit/CoreGraphics 探测刷新频率、可变刷新与 backing scale，并按主 PID 统计可见普通窗口。有多个显示器时可用 `--display-id` 选择报告列出的 ID。开启 Electron 页面缩放时，在场景文件填入实测 `window.devicePixelRatio`。离线分析使用录制时保存的场景文件，便于保留录制机器的数据。无法探测的字段为 `null`。包体版本取自实际产物，Electron 和 Chromium 版本通过该产物的 `process.versions` 获取。未提供可运行的 macOS 产物或版本探针不可用时，这两项为 `null`。

```bash
# App 启动满 120 秒并进入空闲后
node scripts/bench/collect-baseline.mjs --mode memory --phase idle \
  --scenario /tmp/moshi-scenario.json --samples 5 --interval-ms 1000 \
  --out /tmp/moshi-idle.json

# 在同一 6 PTY / 5 主机场景的活跃负载期间（附带 Electron shell vs 核心服务拆分）
node scripts/bench/collect-baseline.mjs --mode memory --phase active \
  --scenario /tmp/moshi-scenario.json --samples 60 --interval-ms 1000 \
  --previous-memory /tmp/moshi-idle.json --shell-baseline --out /tmp/moshi-memory.json
```

需要可访问目标进程的 macOS 会话。有 Command Line Tools 时优先用 `proc_pid_rusage` 一次读取该轮各 PID 的 physical footprint 和 RSS。每个 PID 的探测可回退到 `footprint` 或 `vmmap -summary`，RSS 回退使用同一轮进程列表，报告保留每条数据来源与时间。产品进程包含目标 `ELO.app/Contents/` 下的子进程及明确识别的 ELO / Moshi daemon（含 `ELO Daemon Helper`、`moshi-daemon` 与 `elo-core`）和 knowledge worker。存量 detached daemon 按运行目录纳入，可通过 `--runtime-dir` 指定。匹配运行目录的未识别进程记录在每轮的 `unrecognizedRuntimeProcesses`，产品合计只使用产品进程。本机 SSH、shell 等工作负载的 PID 和 RSS 记录在每轮的 `workloadProcesses`。产品进程集合变化或某项指标缺测时，该轮对应的产品合计为 `null`。

`idle` 与 `active` 保留每轮 PID 明细及合计。通过 `--previous-memory` 合并两阶段时会校验构建与现场元数据。`singleProcessPeak` 逐阶段、逐 PID 提供采样峰值，内核提供的生命周期峰值独立记录。`vmStatDelta` 是整个采样区间的机器级页计数变化。传入 `--shell-baseline` 时，报告额外输出 `shellBaseline`，按阶段汇总 Electron 壳进程（`main`、`renderer`、`gpu`、`network`、`other-helper`）与核心服务（`daemon`、`knowledge-worker`）的中位数内存与壳层占比，便于 ELO v0.20.0 的进程拆分对比。使用相同阶段、采样周期和探针口径做前后比较。

## 120 Hz

用 Chromium Tracing 或 Electron `contentTracing` 录制。每轨预热 30 秒后录 3 轮，每轮分析 60 秒。采集类别至少包含 `cc,gpu,viz,blink,v8,toplevel,benchmark,input,latencyInfo`。对于由应用启动触发的采集，以下命令是录制示例，请在基准会话中从未运行的目标 App 开始：

```bash
"/Applications/ELO.app/Contents/MacOS/ELO" \
  --trace-startup=cc,gpu,viz,blink,v8,toplevel,benchmark,input,latencyInfo \
  --trace-startup-duration=100 --trace-startup-format=json \
  --trace-startup-file=/tmp/moshi-trace.json
```

按 Trace 时间轴选取稳定负载区间，`--trace-start-us` 和 `--trace-end-us` 接收 Chrome JSON 的微秒时间戳。直接用 `contentTracing` 录制已预热的应用时，可以使用完整的 60 秒 Trace。若 Electron 写出 Perfetto protobuf，先用 `trace_processor convert json input.pftrace output.json` 转换。 [Chromium 启动采集参数](https://chromium.googlesource.com/chromium/src/+/a0e9c1e80c1bd2ab242a969fd460af4a07cae15e/components/tracing/common/tracing_switches.cc) · [Perfetto 转换文档](https://perfetto.dev/docs/quickstart/traceconv)

固定轨迹编号如下。

| 编号 | 轨迹 |
| --- | --- |
| 1 | 空闲本地键入 |
| 2 | 普通 scrollback |
| 3 | 6 路 PTY 合计 1 MiB/s 并发流式输出 |
| 4 | CJK 彩色 TUI |
| 5 | 热切和冷切标签 |
| 6 | 拖分屏边框 |

```bash
node scripts/bench/collect-baseline.mjs --mode trace --trace /tmp/moshi-trace.json \
  --scenario /tmp/moshi-scenario.json --out /tmp/moshi-track3-round1.json

node scripts/bench/collect-baseline.mjs --mode all --phase active \
  --trace /tmp/moshi-trace.json --scenario /tmp/moshi-scenario.json \
  --previous-memory /tmp/moshi-idle.json --out /tmp/moshi-baseline.json
```

分析采用单个 `PipelineReporter` stream，按 PID、layer-tree 和 frame source 区分，多条有更新的 stream 需要用 `--frame-stream` 选择目标。按 BeginFrame 去重，分母为有更新的机会。部分呈现，以及上屏时间未晚于上一完整呈现的更新机会，均计为错过。间隔分位数使用呈现反馈时间，必要时使用可识别的 DrawAndSwap 呈现反馈轨迹。 [Chromium PipelineReporter 事件定义](https://chromium.googlesource.com/devtools/devtools-frontend/+/b88894b14f63f84c460f66cff8918b2b4d079eae/front_end/models/trace/types/TraceEvents.ts) · [Chromium Display 呈现反馈](https://chromium.googlesource.com/chromium/src/+/1b8741903dcea86603dcc907a96e64091d50a70e/components/viz/service/display/display.cc)

门禁默认要求 60 秒名义刷新对应的更新机会数，120 Hz 下为 7,200 次。短夹具可用 `--min-opportunities` 覆盖。交叉校验使用相邻完整呈现的间隔，逐段累加 `max(0, round(间隔 / 周期) - 1 - 区间内空闲机会数)`，遇到序列断档或未分类机会时开始新段。显式指定 `--display-track` 时，先累计外部轨道间隔中的错过次数，再扣除空闲机会总数，结果最低为 0。两种错过计数的允许偏差为更新机会数的 0.5%，最低为 1 次。

数据结构无效、更新机会不足或刷新率未知时，`missRateGate.passed` 为 `null`。数据结构有效且 `missRatePct >= 1` 时，门禁为 `false`。低于 1% 时，交叉校验通过才返回 `true`，间隔不足或偏差超限时返回 `null`。所有原因记录在 `missRateGate.reasons`。

键入延迟只统计可关联呈现的键盘事件。普通 `InputLatency` 可能结束于 swap，缺少呈现关联的样本单独计数。结果是 Chromium 反馈时间的估计值，真实屏幕光信号时间可外测校准。P50/P95/P99 使用线性插值。可持续吞吐、积压清空和历史完整性来自实际压测，分别通过 `workload.throughputBytesPerSecond`、`backlogDrainMs` 和 `historyIntegrity` 写入场景文件。 [Chromium InputLatency 终点定义](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/ui/latency/latency_info.cc)

```js
import { compareBaselines } from "./scripts/bench/compare-baselines.mjs";
import { readFile } from "node:fs/promises";

const before = JSON.parse(await readFile("/tmp/before.json", "utf8"));
const after = JSON.parse(await readFile("/tmp/after.json", "utf8"));
console.log(JSON.stringify(compareBaselines(before, after), null, 2));
```

差值方向为 after − before。错过率差值单位为百分点，Trace 同时对比更新机会数。内存比较包含同阶段各轮合计的中位数，以及每阶段、每种进程角色的最大单进程峰值。报告列出环境或场景字段的差异及缺测。

```bash
git merge-base --is-ancestor 23edb88db919ce2695abb95eeb7370a2d477be59 HEAD
npx vitest run scripts/bench/bench.test.mjs
npm run typecheck
```

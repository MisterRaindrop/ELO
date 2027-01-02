# 夜间测试

[English](README.md)

每晚在 Mac 上跑 ELO 的全部测试：单元、Rust、流程、中继、语音服务、iPhone 核心库，
以及真 Linux 主机、iPhone 模拟器、桌面端、虚拟 Mac。
后四样 CI 跑不了。

```bash
node scripts/autotest/nightly/nightly.mjs run --here          # 现在就测当前代码
node scripts/autotest/nightly/nightly.mjs run --here --only unit,gui
node scripts/autotest/nightly/nightly.mjs status              # 看上一轮报告
node scripts/autotest/nightly/nightly.mjs install --dry-run   # 先看定时任务长什么样
node scripts/autotest/nightly/nightly.mjs install             # 每天 3 点跑，只测试、只汇报
node scripts/autotest/nightly/nightly.mjs install --act       # 还会自动提 PR 和 issue
node scripts/autotest/nightly/nightly.mjs uninstall
```

`--here` 会重新构建当前目录，所以开发版 ELO 正从这个目录运行时不要用。

在 Claude Code、Codex 或 Agy 里问“昨晚怎么样”也行，`elo-nightly` 这个 skill 调的是同一个脚本。

## 夜里做什么

1. `~/Library/elo-nightly/checkout` 里的代码副本更新到最新的 `main` 并构建。不碰你自己的代码，也不碰你正在用的 ELO。
2. 跑测试。会抢资源的测试排队跑。
3. 失败的文件单独重跑三遍。每遍都败，是真问题；每遍都过，多半只是电脑忙，报告会列出来，并写明最近出现过几次。
4. 加了 `--act` 时，Claude Code 尝试修真问题。它只能读文件、改文件，不能运行任何命令。
5. 早上 9 点通知结果。没跑成也会说。

## 什么时候提 PR

下面每一条都由脚本检查，AI 说了不算；改动 `scripts/autotest` 的修复一律拒绝。

1. 不改时，测试每次都失败。
2. 改了之后，每次都通过。
3. 没改任何测试、测试数据、快照和测试设置，产品代码也没有“发现在测试就换个做法”。
4. 改了之后，全部测试通过。
5. Codex 看过改动并同意。

缺一条就改提 issue，并写明缺的是哪条。每晚最多 2 个 PR、5 个 issue，同一个问题不重复提。
可能是安全漏洞的绝不公开，只留在这台 Mac 的报告里。合并只由仓库主人来做。

## 需要什么

- Mac 插着电、开着盖、已登录。跑的时候会保持唤醒。要让睡眠中的 Mac 自己醒来，运行
  `sudo pmset repeat wakeorpoweron MTWRFSU 02:58:00`。
- [测试实验室](../../../tests/lab/README.md)需要的东西：Docker、Xcode、XcodeGen、Rust、Go、Claude Code 和 Codex。
- 定时任务会沿用运行 `install` 时终端里的代理设置。代理变了，重新运行一次 `install`。
- 用 `--act` 时：`gh`、`claude`、`codex` 都已登录。

结果留在 `~/Library/elo-nightly/runs`，保留最近 30 轮：`report.md`、`run.json` 和日志。

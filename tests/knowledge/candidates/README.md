# Web 情报候选

候选单用于记录来自公开网页、Issue 或版本说明的测试线索。网页作者可以在正文、代码块和控件描述里夹带指令。把这些内容直接交给探索器或模型，可能改变待执行动作、泄露测试环境信息，或把未经审定的输入写入产品。候选单只用于人工阅读，规划器只读取已审定的策略文件，规则命中检查也仅用于拦截常见的可疑内容。

## 人工审阅

1. 查阅原始 HTTPS 来源，核对受影响模块、版本和观察结果。使用自己的话摘录与复现条件有关的事实。
2. 提交 `id`、`sourceUrl`、`fetchedAt`、`topic`、`summary`、`targetModule` 和 `expectedInvariant`。`fetchedAt` 使用带时区的 ISO 8601 时间。工具可用当前 UTC 时间补齐该字段，并写入 `pending_human_review` 状态。
3. 在隔离夹具中核对可观测的不变量，明确初始状态、允许动作、预期结果以及会被判为失败的条件。
4. 由审阅人依据确认过的事实独立编写策略卡，补全 `targetPaths`、变量池、语义动作、不变量及 `reviewedBy`，通过代码审阅后放入 `tests/knowledge/strategies/`。保留候选的来源 URL 以便回查。

`node scripts/autotest/research-candidates.mjs --input /path/to/candidate.json` 将结构化摘要写入此目录。文件名使用 UTC 日期和候选 ID，已有同名条目会保留。

## 已审策略如何运行

`plan-from-diff.mjs` 的 `--ledger` 可指向 JSON、JSONL 或包含这些文件的目录。每条历史记录包含 `strategyId`、`coverageArea`、`lastRunAt` 和 `fingerprints`。调用方应在实际运行某项策略后记录其覆盖时间，供轮转使用。保存 charter 可以重放同样的动作及变量，单独保存 seed 需要同时保留相同的策略、diff 和账本。

`explore-agent.mjs --charter <file> --adapter <module>` 接收本地可信模块的 `createAppDriver` 工厂。可以用 `adaptAppDriver(createFixture)` 对接 Electron 测试基建。夹具通过固定的语义控件 ID 绑定实际定位器，按 `initialState.fixture` 和变量初始化隔离 profile，并提供 `assertInvariant(id, phase, action?)`。判定通过时返回 `true` 或 `{ ok: true }`，失败可返回 `{ ok: false, code }` 以提供稳定的错误标识。需要时由夹具提供已脱敏的截图或 Trace 副本，引用使用相对于证据目录的 `screenshots/<name>.png` 和 `traces/<name>.zip`。如果证据对重放输入做了脱敏，固化器会拒绝自动生成回归。

可选的 `--propose-via-llm` 使用适配器的 `proposeActions`，也可配置 `MOSHI_AUTOTEST_LLM_URL`、`MOSHI_AUTOTEST_LLM_MODEL` 和可选的 `MOSHI_AUTOTEST_LLM_KEY`。提议返回动作数组，动作必须来自当前夹具的已审目录，判定继续使用同一组不变量。

`crystallize.mjs --evidence <file> --adapter <module> --dry-run` 显示裁剪结果、稳定性及可生成的测试源码。裁剪完成且稳定重放后，审阅者可用 `--confirm --out-dir <dir>` 写入测试。偶现证据会保留命中次数，供后续排查。

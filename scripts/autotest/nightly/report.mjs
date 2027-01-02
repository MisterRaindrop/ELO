/** What the owner reads in the morning, in Chinese. Says what did not run as plainly as what failed. */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isGreen } from "./checks.mjs";

export const readJson = (path, fallback) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
const stamps = (home) => existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")).filter((name) => /^\d{4}-/u.test(name)).sort() : [];

/** With `whole`, skips runs of a few chosen suites: they say nothing about the night. */
export function lastRun(home, { whole = false } = {}) {
  const read = (stamp) => readJson(join(home, "runs", stamp, "run.json"));
  const stamp = stamps(home).findLast((name) => !whole || read(name)?.all !== false);
  const run = stamp && read(stamp);
  // A run whose process is gone did not finish, whatever its file says.
  return run && { ...run, directory: join(home, "runs", stamp), state: run.state === "running" && !alive(run.pid) ? "stopped" : run.state };
}

export function pruneRuns(home, keep = 30) {
  for (const stamp of stamps(home).slice(0, -keep)) rmSync(join(home, "runs", stamp), { recursive: true, force: true });
}

/** How many of the last runs had each passing trouble. One that keeps coming back is not a busy Mac. */
export function countNoise(home, failures, last = 14) {
  const earlier = stamps(home).slice(-last - 1, -1).map((stamp) => readJson(join(home, "runs", stamp, "run.json"))?.failures ?? []);
  return failures.map((failure) => failure.verdict !== "noise" ? failure
    : { ...failure, nights: 1 + earlier.filter((run) => run.some(({ fingerprint }) => fingerprint === failure.fingerprint)).length });
}

const kinds = {
  pull: "已提 PR", issue: "已提 issue", known: "以前报过", waiting: "今晚名额用完，明晚再报",
  private: "只告诉你，没有公开", error: "处理时出错",
};
const real = (run) => (run.failures ?? []).filter(({ verdict }) => verdict === "real" || verdict === "sometimes");
const withVerdict = (run, verdict) => (run.failures ?? []).filter((failure) => failure.verdict === verdict);

export function headline(run) {
  if (!run) return "还没跑过";
  if (run.state === "running") return "正在跑";
  if (run.state === "stopped") return "没跑完：中途停了";
  if (run.state === "failed") return `没跑成：${run.reason}`;
  const broken = run.suites.filter(({ status }) => status === "broken");
  const [problems, unclear] = [real(run).length, withVerdict(run, "unclear").length];
  const parts = [problems && `${problems} 个问题`, unclear && `${unclear} 个没查清`, broken.length && `${broken.map(({ label }) => label).join("、")}没跑成`].filter(Boolean);
  const passed = run.suites.reduce((sum, { counts }) => sum + (counts.passed ?? 0), 0);
  const all = run.all === false ? `只跑了${run.suites.map(({ label }) => label).join("、")}，通过` : "全部通过";
  const noise = withVerdict(run, "noise").length;
  return parts.length ? parts.join("，") : `${all}（${passed} 项${noise ? `，另有 ${noise} 项重跑才过` : ""}）`;
}

export function renderRun(run) {
  const lines = [`# ELO 夜间测试：${headline(run)}`, "", `- 开始：${new Date(run.startedAt).toLocaleString("zh-CN", { hour12: false })}`];
  if (run.finishedAt) lines.push(`- 用时：${Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 60_000)} 分钟`);
  lines.push(`- 版本：${run.sha?.slice(0, 10) ?? "未知"}${run.dirty ? "（有未提交的改动）" : ""}`, `- 上次全绿：${run.lastGreen ? run.lastGreen.sha.slice(0, 10) : "还没有记录"}`,
    `- 方式：${run.act ? "自动提 PR 和 issue" : "只测试，只汇报"}`, "");
  if (run.suites?.length) {
    lines.push("| 测试 | 结果 | 通过 | 失败 | 跳过 | 用时 |", "| --- | --- | ---: | ---: | ---: | ---: |");
    for (const { label, status, reason, counts, seconds } of run.suites) {
      lines.push(`| ${label} | ${{ passed: "通过", failed: "有失败", broken: `没跑成：${reason}` }[status]} | ${counts.passed ?? "—"} | ${counts.failed ?? "—"} | ${counts.skipped ?? "—"} | ${seconds} 秒 |`);
    }
  }
  const outcome = (failure) => (run.outcomes ?? []).find(({ fingerprint }) => fingerprint === failure.fingerprint);
  const section = (title, failures) => {
    if (!failures.length) return;
    lines.push("", `## ${title}`, "");
    for (const failure of failures) {
      const done = outcome(failure);
      lines.push(`- **${failure.test}**（${failure.file}）`, `  - 单独重跑：${failure.hits} 次失败`, `  - 复现：\`${failure.reproduce}\``);
      if (done) lines.push(`  - ${kinds[done.kind]}${done.url ? `：${done.url}` : ""}${done.why ? `（${done.why}）` : ""}${done.file ? `：${done.file}` : ""}`);
    }
  };
  section("真问题：每次都失败", withVerdict(run, "real"));
  section("时好时坏", withVerdict(run, "sometimes"));
  section("没查清：没能重跑，或像是环境问题", withVerdict(run, "unclear"));
  const noise = withVerdict(run, "noise");
  if (noise.length) lines.push("", "## 多半是误报：单独重跑 3 遍都过", "", "通常是电脑忙。反复出现的，可能是偶发的真问题。", "",
    ...noise.map(({ test, file, nights }) => `- ${test}（${file}）${nights > 1 ? `：最近 ${nights} 次都出现过` : ""}`));
  if (run.state === "done" && run.changes && !isGreen(run)) lines.push("", "## 上次全绿之后的改动", "", "```", run.changes, "```");
  lines.push("", `日志：${run.directory}`);
  return `${lines.join("\n")}\n`;
}

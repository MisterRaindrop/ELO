import type { GitLabBranchReview } from "../../shared/git-actions";

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value !== null && typeof value === "object" ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(row) : [];
const text = (value: unknown): string => typeof value === "string" ? value : "";
const id = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Resolve in the repository's configured GitLab installation, including installations under a path. */
export async function readGitLabBranchReview(
  projectUrl: string,
  baseUrl: string,
  branch: string,
  get: (path: string) => Promise<unknown>,
): Promise<GitLabBranchReview> {
  const path = projectUrl.slice(baseUrl.length + 1);
  if (!path || !projectUrl.toLowerCase().startsWith(baseUrl.toLowerCase() + "/")) throw new Error("GitLab 项目地址无效。");
  const project = row(await get(`/projects/${encodeURIComponent(path)}`));
  const sourceId = id(project.id);
  if (!sourceId) throw new Error("GitLab 没有返回项目编号。");
  const result: GitLabBranchReview = { kind: "gitlab", projectUrl, branch };
  const source = `/projects/${sourceId}`;
  const encodedBranch = encodeURIComponent(branch);
  const parentId = id(row(project.forked_from_project).id);
  const targetIds = parentId && parentId !== sourceId ? [sourceId, parentId] : [sourceId];
  const lists = await Promise.allSettled(targetIds.map(async (targetId) => {
    const list = await get(`/projects/${targetId}/merge_requests?scope=all&source_branch=${encodedBranch}&order_by=updated_at&sort=desc&per_page=100`);
    return rows(list).filter((mr) => mr.source_project_id === sourceId && mr.source_branch === branch && id(mr.iid))
      .map((mr) => ({ mr, targetId }));
  }));
  const missed = lists.find((entry) => entry.status === "rejected");
  if (missed?.status === "rejected") result.mergeRequestError = message(missed.reason);
  const candidates = lists.flatMap((entry) => entry.status === "fulfilled" ? entry.value : []).sort((a, b) =>
    Number(b.mr.state === "opened") - Number(a.mr.state === "opened") || text(b.mr.updated_at).localeCompare(text(a.mr.updated_at)));
  const match = candidates[0];
  if (match) {
    const { mr } = match;
    result.mergeRequest = {
      number: id(mr.iid)!, title: text(mr.title), url: text(mr.web_url),
      state: mr.draft || mr.work_in_progress ? "draft" : text(mr.state), target: text(mr.target_branch),
    };
  }
  try {
    let pipeline: Row = {};
    let pipelineSource: "branch" | "mergeRequest" = "branch";
    if (match?.mr.state === "opened") {
      const detail = row(await get(`/projects/${match.targetId}/merge_requests/${match.mr.iid}`));
      pipeline = row(detail.head_pipeline);
      if (id(pipeline.id)) pipelineSource = "mergeRequest";
    }
    if (!id(pipeline.id)) {
      pipeline = rows(await get(`${source}/pipelines?ref=${encodedBranch}&order_by=id&sort=desc&per_page=1`))[0] ?? {};
    }
    const pipelineId = id(pipeline.id);
    if (!pipelineId) return result;
    const projectId = id(pipeline.project_id) ?? sourceId;
    if (!targetIds.includes(projectId)) throw new Error("流水线所属项目与当前分支不一致。");
    const info: NonNullable<GitLabBranchReview["pipeline"]> = {
      id: pipelineId, projectId, source: pipelineSource, status: text(pipeline.status), url: text(pipeline.web_url), failedJobs: [],
    };
    result.pipeline = info;
    try {
      const jobs = rows(await get(`/projects/${projectId}/pipelines/${pipelineId}/jobs?scope%5B%5D=failed&per_page=100`));
      info.failedJobs = jobs.flatMap((job) => id(job.id) && job.status === "failed" ? [{
        id: id(job.id)!, name: text(job.name), stage: text(job.stage), url: text(job.web_url),
      }] : []);
      info.moreJobs = jobs.length === 100;
    } catch (error) { info.jobsError = message(error); }
  } catch (error) { result.pipelineError = message(error); }
  return result;
}

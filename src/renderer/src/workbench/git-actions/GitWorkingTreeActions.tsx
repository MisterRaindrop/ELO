import { useMemo } from "react";
import type { Language, RemoteGitChange, RemoteGitStatus } from "../../../../shared/contracts";
import type { ChangeTreeNode, ChangeRowAction } from "../GitSidebar";
import { useGitActionsSettings, type Invoke } from "./git-actions-client";
import { GitCommitPanel } from "./GitCommitPanel";
import { GitPullRequestPanel } from "./GitPullRequestPanel";
import { MultiRepoSwitcher, type MultiRepoSwitcherItem } from "./MultiRepoSwitcher";
import { useGitActions } from "./useGitActions";
import "./git-actions.css";

const labels = {
  "zh-CN": {
    staged: "已暂存的更改",
    changes: "更改",
    clean: "工作区没有更改",
    stage: "暂存",
    unstage: "取消暂存",
    stageAll: "全部暂存",
    unstageAll: "全部取消暂存",
  },
  en: {
    staged: "Staged changes",
    changes: "Changes",
    clean: "Working tree is clean",
    stage: "Stage",
    unstage: "Unstage",
    stageAll: "Stage all",
    unstageAll: "Unstage all",
  },
} as const;

export type ChangeGroup = "staged" | "changes";

interface GitWorkingTreeActionsProps {
  hostId: string;
  status: RemoteGitStatus;
  language: Language;
  invoke: Invoke;
  onRefresh(): void;
  /** A status is being read (perhaps another repository's): the shown one takes no action until it is in. */
  frozen?: boolean;
  sessionName?: string;
  sessionConnected: boolean;
  onSendToSession?(prompt: string): Promise<void>;
  /** Optional multi-repo status list; renders the compact cross-repo switcher bar when >1 repo. */
  multiRepoStatuses?: readonly MultiRepoSwitcherItem[];
  onSelectRepository?(path: string): void;
  renderTree(group: ChangeGroup, changes: RemoteGitChange[], rowAction: (node: ChangeTreeNode) => ChangeRowAction | undefined): React.ReactNode;
}

const unmerged = (change: RemoteGitChange): boolean => change.indexStatus === "U" || change.worktreeStatus === "U"
  || (change.indexStatus === "A" && change.worktreeStatus === "A") || (change.indexStatus === "D" && change.worktreeStatus === "D");

/**
 * Git status split as Source Control shows it: what is staged (what 提交 commits) and what is not.
 * A file changed again after staging is in both. A conflict is unstaged until it is resolved and
 * staged. Each entry shows the status of its own side.
 */
export function splitChanges(changes: readonly RemoteGitChange[]): { staged: RemoteGitChange[]; unstaged: RemoteGitChange[] } {
  const staged: RemoteGitChange[] = [];
  const unstaged: RemoteGitChange[] = [];
  for (const change of changes) {
    if (unmerged(change)) {
      unstaged.push({ ...change, indexStatus: "U", worktreeStatus: " " });
      continue;
    }
    if (change.indexStatus !== " " && change.indexStatus !== "?" && change.indexStatus !== "!") {
      staged.push({ ...change, worktreeStatus: " " });
    }
    if (change.worktreeStatus !== " " && change.worktreeStatus !== "!") {
      unstaged.push(change.indexStatus === "?" ? change : { ...change, indexStatus: " ", originalPath: undefined });
    }
  }
  return { staged, unstaged };
}

/** The paths a row stands for: its file, or every changed file under its folder (a rename's old path too, for unstaging). */
export function changePaths(node: ChangeTreeNode, includeOriginal: boolean): string[] {
  const paths = new Set<string>();
  const collect = (entry: ChangeTreeNode): void => {
    if (entry.change) {
      paths.add(entry.change.path);
      if (includeOriginal && entry.change.originalPath) paths.add(entry.change.originalPath);
    }
    entry.children.forEach(collect);
  };
  collect(node);
  return [...paths];
}

/** The Git sidebar's changes with stage / unstage, the commit box above them, and the pull request below. */
export function GitWorkingTreeActions(props: GitWorkingTreeActionsProps): React.JSX.Element {
  const { hostId, status, language, invoke, onRefresh, renderTree } = props;
  const t = labels[language];
  const settings = useGitActionsSettings(invoke);
  const actions = useGitActions({ hostId, status, invoke, onRefresh });
  const { staged, unstaged } = useMemo(() => splitChanges(status.changes), [status.changes]);
  const busy = Boolean(actions.busy) || props.frozen === true;
  const branch = actions.branchState;
  const pullRequestKey = branch
    ? `${branch.branch ?? ""}|${branch.upstream ?? ""}|${branch.ahead}|${branch.behind}|${branch.pushTarget?.exists}|${branch.pushTarget?.ahead}`
    : "";

  return (
    <>
      {props.multiRepoStatuses && props.multiRepoStatuses.length > 1 && props.onSelectRepository ? (
        <MultiRepoSwitcher
          repositories={props.multiRepoStatuses}
          activePath={status.repositoryPath}
          onSelectRepository={props.onSelectRepository}
          language={language}
          disabled={props.frozen}
        />
      ) : null}
      <section className="git-actions">
        <GitCommitPanel
          hostId={hostId}
          repositoryPath={status.repositoryPath ?? ""}
          stagedCount={staged.length}
          language={language}
          invoke={invoke}
          settings={settings}
          actions={actions}
          frozen={props.frozen}
        />
      </section>
      {staged.length ? (
        <section>
          <h3>
            {t.staged}
            <span className="git-actions__group-tools">
              <button type="button" className="git-actions__group-button" disabled={busy} onClick={() => void actions.unstage("all")}>{t.unstageAll}</button>
              <span>{staged.length}</span>
            </span>
          </h3>
          {renderTree("staged", staged, (node) => ({
            label: `${t.unstage} ${node.path}`,
            symbol: "−",
            disabled: busy,
            onClick: () => void actions.unstage(changePaths(node, true)),
          }))}
        </section>
      ) : null}
      <section>
        <h3>
          {t.changes}
          <span className="git-actions__group-tools">
            {unstaged.length ? <button type="button" className="git-actions__group-button" disabled={busy} onClick={() => void actions.stage("all")}>{t.stageAll}</button> : null}
            <span>{unstaged.length}</span>
          </span>
        </h3>
        {unstaged.length ? renderTree("changes", unstaged, (node) => ({
          label: `${t.stage} ${node.path}`,
          symbol: "+",
          disabled: busy,
          onClick: () => void actions.stage(changePaths(node, false)),
        })) : <p>{staged.length ? "" : t.clean}</p>}
      </section>
      <GitPullRequestPanel
        hostId={hostId}
        repositoryPath={status.repositoryPath ?? ""}
        language={language}
        invoke={invoke}
        settings={settings}
        branchState={branch}
        refreshKey={pullRequestKey}
        frozen={props.frozen}
        sessionName={props.sessionName}
        sessionConnected={props.sessionConnected}
        onSendToSession={props.onSendToSession}
      />
    </>
  );
}

/** plan-20261213-collab-parity：终端命令及外部软件未必发送写文件工具事件；
 *  工作区状态只补充文件发现，不推测它由哪个成员造成。 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { earlierRounds } from "../../../../frontend/src/core/roomFeed";
import { api, type GitStatusOut } from "../../api/client";
import { IconChevronRight } from "../icons";
import { WorkbenchFile } from "./WorkbenchParts";
import { Button, Collapse, Tooltip } from "../ui";
import { action, icon } from "./Common";
import { names, type Round } from "./model";
import { collectChanges, type FileChange } from "./operations";

export function useWorkspaceChanges(
  project: number, root: string, rows: Round[], visible: boolean, running: boolean, revision: string,
) {
  const [git, setGit] = useState<GitStatusOut | null>(null);
  const [error, setError] = useState("");
  const [refreshId, setRefreshId] = useState(0);
  const refresh = useCallback(() => setRefreshId((id) => id + 1), []);
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let busy = false;
    const sync = async () => {
      if (busy || !alive || document.hidden) return;
      busy = true;
      try {
        const result = await api.gitStatusAll(project);
        if (alive) {
          setGit(result);
          setError("");
        }
      } catch (e) {
        if (alive) {
          setGit(null);
          setError(String(e));
        }
      } finally {
        busy = false;
      }
    };
    // 新增工具常连续成批推送，仅在该批操作平稳后检查。长命令期间也定时兜底。
    const timer = window.setTimeout(sync, running ? 480 : 80);
    const poll = window.setInterval(sync, running ? 4500 : 30000);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("chatcoder:git-changed", sync);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("chatcoder:git-changed", sync);
    };
  }, [visible, project, running, revision, refreshId]);
  const history = earlierRounds(rows);
  const latest = rows.at(-1);
  const background = useMemo(() => collectChanges(history, null, root), [history, root]);
  const changes = useMemo(() => collectChanges(latest ? [latest] : [], git, root, background),
    [latest, git, root, background]);
  return { changes, status: git, error, refresh, loaded: Boolean(git || error) };
}

type Props = ReturnType<typeof useWorkspaceChanges> & {
  onPreview: (path: string) => void;
  onDiff: (change: FileChange) => void;
  onAll?: () => void;
  query?: string;
};

export function Changes({ changes, error, refresh, loaded, onPreview, onDiff, onAll, query = "" }: Props) {
  const [limit, setLimit] = useState(30);
  const [expanded, setExpanded] = useState(true);
  const files = query ? changes.filter((item) => item.path.toLowerCase().includes(query.toLowerCase())) : changes;
  const shown = onAll ? 4 : limit;
  const sessionCount = files.filter((f) => f.agents.length).length;
  const gitCount = files.filter((f) => f.git).length;
  const unavailable = /不是 Git 仓库|not a git repository/i.test(error);
  return (
    <section className="co-changes" aria-label="文件变更">
      <div className="co-row co-between co-wb-sec-head">
        <Button className="co-changes-toggle" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <strong>文件变更</strong>
          {files.length > 0 && <span className="co-wb-count">{files.length}</span>}
          <span aria-hidden className={"co-caret" + (expanded ? " is-open" : "")}><IconChevronRight size={12} /></span>
        </Button>
        <div className="co-row co-wb-head-actions">
          {onAll && <Button size="xs" onClick={onAll}>全部文件</Button>}
          {action("刷新工作区变更", icon("reload", 14), refresh)}
        </div>
      </div>
      <Collapse open={expanded} lazy>
        <div className="co-change-list">
          {files.length > 0 && <small className="co-changes-summary">
            <span>成员报告 {sessionCount}</span>
            {loaded && !error && <span>工作区未提交 {gitCount}</span>}
          </small>}
          {!files.length && !error && <small>{!loaded ? "正在核对工作区…" : query ? "没有匹配的变更" : "暂无文件变更"}</small>}
          {error && <Tooltip content={error}>
            <small role="status">{unavailable ? "非 Git 项目，仅显示成员报告的改动" : "工作区状态读取失败，请刷新重试"}</small>
          </Tooltip>}
          {files.slice(0, shown).map((file) => {
            const removed = file.git === "删除";
            const label = file.agents.map((a) => names[a]).join("、");
            const path = file.path;
            return (
              <WorkbenchFile key={path} path={path} origin={label ? (file.git ? label : label+" · 仅报告") : "工作区"} deleted={removed}
                onOpen={() => removed ? onDiff(file) : onPreview(path)}>
                {file.git && <Tooltip content={"查看 Git 差异：" + path}>
                  <Button size="xs" data-change={file.git} aria-label={"查看差异 " + path}
                    icon={icon("diff", 12)} onClick={() => onDiff(file)}>{file.git}</Button>
                </Tooltip>}
              </WorkbenchFile>
            );
          })}
          {files.length > shown && <Button block size="xs" onClick={onAll ?? (() => setLimit((n) => n + 30))}>
            查看更多变更（剩余 {files.length - shown} 个）
          </Button>}
        </div>
      </Collapse>
    </section>
  );
}

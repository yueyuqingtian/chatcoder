import { useSyncExternalStore } from "react";
import { createDeferredClient } from "../../../../frontend/src/core/deferredClient";
import { nativeWorkflow } from "../../../../frontend/src/core/workflowControls";
import { sameWorkflow } from "../../../../frontend/src/core/workflowReads";
import { useChatStore } from "../../store/chat";
import type { WorkflowDriftDiffOut } from "../../api/client";
import { useWorkflowStore } from "../../store/workflow";
import { Button } from "../ui";
import { Dialog } from "../ui/Dialog";
import { changedFilesSummary } from "./workflowFiles";

const review = createDeferredClient(() => import("../../plugins/WorkflowControlsPort"));
const idle = () => () => {};

/** 工作流的全局确认弹层：只在工作区布局中挂载一次，聊天卡片、胶囊与右侧面板共用同一份状态。 */
export function WorkflowConfirmHost() {
  const localChanges = useWorkflowStore((s) => s.localChanges);
  const confirmLocalChanges = useWorkflowStore((s) => s.confirmLocalChanges);
  const cancelLocalChanges = useWorkflowStore((s) => s.cancelLocalChanges);
  const drift = useWorkflowStore((s) => s.drift);
  const driftDiff = useWorkflowStore((s) => s.driftDiff);
  const confirmDrift = useWorkflowStore((s) => s.confirmDrift);
  const cancelDrift = useWorkflowStore((s) => s.cancelDrift);
  const openDriftDiff = useWorkflowStore((s) => s.openDriftDiff);
  const closeDriftDiff = useWorkflowStore((s) => s.closeDriftDiff);

  const pending = localChanges || drift;
  const state = useSyncExternalStore(pending && nativeWorkflow ? review.subscribe : idle, review.read, review.read);
  const View = nativeWorkflow && state.phase === "ready" ? state.views.WorkspaceBody : null;
  const loading = nativeWorkflow && (state.phase === "idle" || state.phase === "loading");
  const session = useChatStore(s => s.currentSessionId);
  const run = useWorkflowStore(s => pending && s.snapshots[pending.programId]?.run);
  const stale = !!pending && (pending.owner.session_id !== session || !sameWorkflow(pending.owner, run ?? undefined));
  const header = stale ? <p role="alert">原会话或工作流状态已变化。请关闭窗口，重新核对当前版本。</p> :
    loading ? <p role="status">正在载入变更清单…</p> :
    <p className="wf-check-title">{pending?.owner.title}</p>;
  return (
    <>
      <Dialog
        open={!!localChanges}
        onClose={cancelLocalChanges}
        width={440}
        title="开始前请确认"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={cancelLocalChanges}>取消</Button>
            <Button variant="secondary" size="sm" disabled={loading||stale} onClick={() => void confirmLocalChanges(true)}>
              改用共享工作区
            </Button>
            <Button variant="primary" size="sm" disabled={loading||stale} onClick={() => void confirmLocalChanges(false)}>
              仍然开始
            </Button>
          </>
        }
      >
        {header}
        {localChanges && !loading && !stale && (View ? <View local files={localChanges.files}/> :
          <LocalChangesBody files={localChanges.files} />)}
      </Dialog>
      <Dialog
        open={!!drift}
        onClose={cancelDrift}
        width={480}
        title="继续前请确认"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={cancelDrift}>取消</Button>
            <Button variant="primary" size="sm" disabled={loading||stale} onClick={() => void confirmDrift()}>仍然继续</Button>
          </>
        }
      >
        {header}
        {drift && !loading && !stale && (View ? <View local={false} files={drift.files}
          head={drift.head} active={driftDiff} toggle={openDriftDiff} hide={closeDriftDiff}/> :
          <DriftBody
            files={drift.files}
            head={drift.head}
            active={driftDiff}
            onView={(path) => void openDriftDiff(path)}
            onHide={closeDriftDiff}
          />
        )}
      </Dialog>
    </>
  );
}

/** 主工作区未提交改动的说明：把两种开始方式的差别写清楚，由用户选择 */
function LocalChangesBody({ files }: { files: string[] }) {
  const { shown, more } = changedFilesSummary(files);
  return (
    <div className="wf-confirm">
      <p className="wf-confirm-lead">
        主工作区有 {files.length} 个文件尚未提交。子工作流会以这些改动为起点执行。
      </p>
      <ul className="wf-confirm-files" aria-label="未提交的文件">
        {shown.map((f) => (
          <li key={f}>{f}</li>
        ))}
        {more > 0 && <li className="wf-confirm-more">等 {files.length} 个文件</li>}
      </ul>
      <dl className="wf-confirm-options">
        <div>
          <dt>改用共享工作区</dt>
          <dd>子工作流直接在主工作区执行，不做并入。</dd>
        </div>
        <div>
          <dt>仍然开始</dt>
          <dd>子工作流在独立工作树中执行，完成后把修改写入主工作区；不提交，你的改动保持原样。</dd>
        </div>
      </dl>
    </div>
  );
}

/** 续跑前的漂移：改动文件（可逐个查看自暂停以来的差异）与仓库的新提交 */
function DriftBody({
  files,
  head,
  active,
  onView,
  onHide,
}: {
  files: string[];
  head: { from: string | null; to: string | null } | null;
  active: { path: string; data: WorkflowDriftDiffOut | null; loading: boolean } | null;
  onView: (path: string) => void;
  onHide: () => void;
}) {
  const { shown, more } = changedFilesSummary(files);
  return (
    <div className="wf-drift">
      <p className="wf-drift-lead">
        工作区在暂停期间有改动，继续可能覆盖这些改动。
      </p>
      {head && (
        <p className="wf-drift-head">
          仓库在暂停期间有新的提交（{head.from ?? "?"} → {head.to ?? "?"}），继续不会改动这些提交。
        </p>
      )}
      <ul className="wf-drift-files" aria-label="暂停期间改动的文件">
        {shown.map((path) => {
          const open = active?.path === path;
          return (
            <li key={path} className="wf-drift-file" data-open={open}>
              <span className="wf-drift-path">{path}</span>
              <Button
                variant="ghost"
                size="xs"
                aria-expanded={open}
                onClick={() => (open ? onHide() : onView(path))}
              >
                {open ? "收起差异" : "查看差异"}
              </Button>
            </li>
          );
        })}
        {more > 0 && <li className="wf-drift-more">等 {files.length} 个文件</li>}
      </ul>
      {active && <DriftDiffView state={active} />}
    </div>
  );
}

function DriftDiffView({
  state,
}: {
  state: { path: string; data: WorkflowDriftDiffOut | null; loading: boolean };
}) {
  if (state.loading) return <div className="wf-drift-state">正在读取差异…</div>;
  const data = state.data;
  if (!data) return null;
  if (!data.diff) return <div className="wf-drift-state">{data.reason ?? "无法展示差异"}</div>;
  return (
    <pre className="wf-drift-diff" aria-label={`${state.path} 的差异`}>
      {data.diff.split("\n").map((line, i) => (
        <span key={i} className="wf-diff-line" data-kind={diffKind(line)}>
          {line}
        </span>
      ))}
    </pre>
  );
}

function diffKind(line: string): "meta" | "hunk" | "add" | "del" | "ctx" {
  if (line.startsWith("+++") || line.startsWith("---")) return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

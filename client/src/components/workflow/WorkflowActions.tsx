/** 工作流操作按钮与确认弹层：按钮只列出当前状态下可执行的动作（聊天卡片、胶囊与右侧面板共用）。
 * 草稿的“调整”打开说明弹层，由主代理重新规划；放弃、中止属于破坏性操作，先经二次确认。
 * 开始、继续前的确认弹层由 WorkflowConfirmHost 统一挂载一次，避免同一运行的多个入口各开一层。
 */
import { useRef, useState } from "react";
import type { WorkflowProgramOut } from "../../api/client";
import { ConfirmDialog } from "../ConfirmDialog";
import { useWorkflowStore } from "../../store/workflow";
import { Button, Textarea } from "../ui";
import { Dialog } from "../ui/Dialog";
import { WorkflowChoices, AdjustFields } from "../../plugins/WorkflowControlsPort";
import { nativeWorkflow, type WorkflowChoice } from "../../../../frontend/src/core/workflowControls";
import { sameWorkflow } from "../../../../frontend/src/core/workflowReads";
import { failedNodeOf } from "./workflowModel";



export function WorkflowActions({ snap, size = "sm" }: { snap: WorkflowProgramOut; size?: "xs" | "sm" }) {
  const runId = snap.run.id;
  const busy = useWorkflowStore((s) => !!s.busy[runId]);
  const act = useWorkflowStore((s) => s.act);
  const requestResume = useWorkflowStore((s) => s.requestResume);
  const retryNode = useWorkflowStore((s) => s.retryNode);
  const [dropping, setDropping] = useState<typeof snap.run | null>(null);
  const dropOpen = sameWorkflow(snap.run, dropping ?? undefined);
  const setDropOpen = (open: boolean) => setDropping(open ? snap.run : null);
  const [adjustOpen, setAdjustOpen] = useState(false);

  const status = snap.run.status;
  const buttons: WorkflowChoice[] = [];
  if (status === "draft") {
    buttons.push({ key: "start", label: "开始执行", variant: "primary", onClick: () => void act(runId, "start") });
    buttons.push({ key: "adjust", label: "调整", variant: "secondary", onClick: () => setAdjustOpen(true) });
    buttons.push({ key: "drop-draft", label: "取消", variant: "danger-ghost", onClick: () => setDropOpen(true) });
  } else if (status === "running") {
    buttons.push({ key: "pause", label: "暂停", variant: "secondary", onClick: () => void act(runId, "pause") });
  } else if (status === "paused") {
    buttons.push({ key: "resume", label: "继续", variant: "primary", onClick: () => void requestResume(runId) });
    buttons.push({ key: "drop", label: "放弃", variant: "danger-ghost", onClick: () => setDropOpen(true) });
  } else if (status === "failed") {
    // 失败的是某一个步骤：只重试它，其它已完成的步骤保持不动
    const failed = failedNodeOf(snap);
    if (failed) {
      buttons.push({
        key: "retry-checkpoint",
        label: "从断点继续",
        variant: "primary",
        onClick: () => void retryNode(runId, failed.flowKey, failed.node.key, "checkpoint"),
      });
      buttons.push({
        key: "retry-fresh",
        label: "从头重做该步骤",
        variant: "secondary",
        onClick: () => void retryNode(runId, failed.flowKey, failed.node.key, "fresh"),
      });
    }
    buttons.push({ key: "drop", label: "放弃", variant: "danger-ghost", onClick: () => setDropOpen(true) });
  }

  return (
    <>
      {buttons.length > 0 && (nativeWorkflow ?
        <WorkflowChoices items={buttons} busy={busy} small={size==="xs"} /> :
        <div className="wf-actions" role="group" aria-label="工作流操作">
          {buttons.map((b) => (
            <Button key={b.key} variant={b.variant} size={size} disabled={busy} onClick={b.onClick}>
              {b.label}
            </Button>
          ))}
        </div>
      )}
      <WorkflowAdjustDialog key={runId} programId={runId} open={adjustOpen && status === "draft"} onClose={() => setAdjustOpen(false)} />
      <ConfirmDialog
        open={dropOpen}
        title={status === "draft" ? "取消这版计划？" : "放弃这个工作流？"}
        message={status === "draft" ? "取消后，这版计划不能再开始执行。" : "放弃后不能再继续，已完成的改动保留在工作区。"}
        confirmLabel={status === "draft" ? "取消计划" : "放弃"}
        danger
        onCancel={() => setDropOpen(false)}
        onConfirm={() => {
          setDropOpen(false);
          if (sameWorkflow(dropping ?? undefined, useWorkflowStore.getState().snapshots[runId]?.run))
            void act(runId, "cancel");
        }}
      />
    </>
  );
}

/** 草稿的“调整”：说明想怎么改，发给主代理重新规划；成功后旧草稿标记为“已调整”。 */
export function WorkflowAdjustDialog({
  programId,
  open,
  onClose,
}: {
  programId: number;
  open: boolean;
  onClose: () => void;
}) {
  const adjustDraft = useWorkflowStore((s) => s.adjustDraft);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);

  const submit = async () => {
    if (pending.current || !text.trim()) return;
    pending.current = true;
    setSending(true);
    setFailed(false);
    const ok = await adjustDraft(programId, text);
    pending.current = false;
    setSending(false);
    if (ok) {
      setText("");
      onClose();
    } else {
      setFailed(true);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={480}
      title="调整工作流计划"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
          <Button variant="primary" size="sm" disabled={!text.trim() || sending} onClick={() => void submit()}>
            发送给嗒嗒
          </Button>
        </>
      }
    >
      {nativeWorkflow ? <AdjustFields text={text} sending={sending} failed={failed}
        change={value => {setText(value); setFailed(false);}}/> : <div className="wf-adjust">
        <p className="wf-adjust-lead">
          说说想怎么改，嗒嗒会基于你的要求重新规划。这版计划随即标记为“已调整”。
        </p>
        <Textarea
          rows={4}
          autoFocus
          value={text}
          disabled={sending}
          placeholder="例如：把联调拆成单独一步；前端先不做兑换页"
          onChange={(e) => setText(e.target.value)}
        />
        {failed && (
          <p className="wf-adjust-error" role="alert">
            暂时无法确认提交结果，说明已保留。请先核对会话和消息队列。
          </p>
        )}
      </div>}
    </Dialog>
  );
}

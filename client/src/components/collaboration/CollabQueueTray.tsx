/** plan-20261213-collab-queue-attachments：协作模式排队抽屉，沿用常规模式 .cc-queue 抽屉语言。
 *
 * 贴合输入卡顶部，不额外占标题行；每条展示序号/发送中转圈、收件成员头像、并行徽标、
 * 任务摘要、附件/引用数量提示，以及常显的「立即发送 / 编辑回填 / 移除」三枚小按钮。
 */
import { useEffect, useRef, useState } from "react";
import { IconArrowUp, IconPaperclip, IconPencil, IconX } from "../icons";
import { StatusIcon } from "../iconkit/StatusIcon";
import { Badge, Tooltip } from "../ui";
import { AvatarStack } from "./Common";
import { names, type QueuedRound } from "./model";

function useExiting<T extends { id: string }>(items: T[], ms = 220): Array<T & { _leaving?: boolean }> {
  const [view, setView] = useState<Array<T & { _leaving?: boolean }>>(items);
  const timers = useRef<Map<string, number>>(new Map());
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    const ids = new Set(items.map((i) => i.id));
    for (const id of ids) {
      const t = timers.current.get(id);
      if (t != null) {
        window.clearTimeout(t);
        timers.current.delete(id);
      }
    }
    setView((prev) => {
      const next: Array<T & { _leaving?: boolean }> = [];
      for (const p of prev) {
        const cur = items.find((i) => i.id === p.id);
        if (cur) next.push(cur);
        else next.push(p._leaving ? p : { ...p, _leaving: true });
      }
      for (const it of items) {
        if (!prev.some((p) => p.id === it.id)) next.push(it);
      }
      return next;
    });
    for (const p of view) {
      if (!ids.has(p.id) && !timers.current.has(p.id)) {
        const t = window.setTimeout(() => {
          timers.current.delete(p.id);
          if (itemsRef.current.some((x) => x.id === p.id)) return;
          setView((v) => v.filter((x) => x.id !== p.id));
        }, ms);
        timers.current.set(p.id, t);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  useEffect(() => () => { timers.current.forEach((t) => window.clearTimeout(t)); }, []);
  return view;
}

function summarizeResources(item: QueuedRound): { count: number; tip: string } {
  const res = item.resources;
  if (!res) return { count: 0, tip: "" };
  const attCount = res.attachments?.length ?? 0;
  const refCount = res.project_refs?.length ?? 0;
  const extCount = res.extensions?.length ?? 0;
  const total = attCount + refCount + extCount;
  if (!total) return { count: 0, tip: "" };
  const lines: string[] = [];
  if (attCount) lines.push("附件：" + res.attachments.map((a) => a.filename).join("、"));
  if (refCount) lines.push("项目引用：" + res.project_refs.map((r) => r.name).join("、"));
  if (extCount) lines.push("扩展：" + res.extensions.map((e) => e.label).join("、"));
  return { count: total, tip: lines.join("\n") };
}

export function CollabQueueTray({
  items,
  running,
  onFlush,
  onRemove,
  onEdit,
}: {
  items: QueuedRound[];
  running: boolean;
  onFlush: (id: string) => void;
  onRemove: (id: string) => void;
  onEdit: (item: QueuedRound) => void;
}) {
  const view = useExiting(items);
  if (view.length === 0) return null;

  return (
    <div className="cc-queue co-queue" role="list" aria-label="排队消息：当前协作轮次结束后按顺序发送">
      {view.map((q, i) => {
        const leaving = Boolean(q._leaving);
        const resInfo = summarizeResources(q);
        const targetLabel = q.targets.map((a) => names[a]).join(q.mode === "parallel" ? " / " : " → ");
        return (
          <div key={q.id} className="mo-collapse cc-queue-slot" data-state={leaving ? "closed" : "open"}>
            <div className={"cc-queue-item co-queue-item" + (q.flushing ? " is-flushing" : "")} role="listitem">
              <span className="cc-queue-idx">
                {q.flushing ? <StatusIcon status="running" size={14} /> : i + 1}
              </span>
              {q.targets.length > 0 && (
                <Tooltip content={`接收成员：${targetLabel}`} side="top">
                  <span className="co-queue-targets" aria-label={`接收成员：${targetLabel}`}>
                    <AvatarStack members={q.targets.map((agent) => ({ agent }))} size={15} />
                  </span>
                </Tooltip>
              )}
              {q.mode === "parallel" && q.targets.length > 1 && (
                <Badge size="xs" tone="info">并行</Badge>
              )}
              <span className="cc-queue-text">{q.prompt || (resInfo.count ? "（仅附件）" : "")}</span>
              {resInfo.count > 0 && (
                <Tooltip content={resInfo.tip} side="top">
                  <span className="cc-queue-attach" aria-label={`附带 ${resInfo.count} 项资源`}>
                    <IconPaperclip size={12} />
                    {resInfo.count}
                  </span>
                </Tooltip>
              )}
              <span className="cc-queue-ops">
                {q.flushing ? (
                  <span className="cc-queue-sending">正在插队…</span>
                ) : (
                  <>
                    <Tooltip content={running ? "立即插队发送（停止本轮并发送）" : "立即发送"} side="top">
                      <button
                        type="button"
                        className="ui-icon-btn size-xs"
                        aria-label={running ? "立即插队发送" : "立即发送"}
                        onClick={() => onFlush(q.id)}
                      >
                        <IconArrowUp size={13} />
                      </button>
                    </Tooltip>
                    <Tooltip content="编辑（移回输入框）" side="top">
                      <button
                        type="button"
                        className="ui-icon-btn size-xs"
                        aria-label="编辑排队消息"
                        onClick={() => onEdit(q)}
                      >
                        <IconPencil size={13} />
                      </button>
                    </Tooltip>
                  </>
                )}
                <Tooltip content="移出队列" side="top">
                  <button
                    type="button"
                    className="ui-icon-btn size-xs tone-danger"
                    aria-label="移出队列"
                    onClick={() => onRemove(q.id)}
                  >
                    <IconX size={13} />
                  </button>
                </Tooltip>
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

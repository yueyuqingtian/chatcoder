/** plan-20261213-collab-queue-attachments：协作模式排队抽屉，沿用常规模式 .cc-queue 抽屉语言。
 *
 * 贴合输入卡顶部，统一说明顺序和插队影响；每条展示序号、收件成员头像、并行徽标、
 * 任务摘要、附件/引用数量提示，以及常显的「立即发送 / 编辑回填 / 移除」三枚小按钮。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { IconArrowUp, IconChevronDown, IconPaperclip, IconPencil, IconX } from "../icons";
import { StatusIcon } from "../iconkit/StatusIcon";
import { Badge, Button, Tooltip } from "../ui";
import { AvatarStack } from "./Common";
import { names, type QueuedRound } from "./model";

function useExiting<T extends { id: string }>(items: T[], ms = 220): Array<T & { _leaving?: boolean }> {
  const [view, setView] = useState<Array<T & { _leaving?: boolean }>>(items);
  const timers = useRef<Map<string, number>>(new Map());
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    // 服务端快照的首个同 id 项优先，保留原先 find 的语义。
    const current = new Map<string, T>();
    for (const item of items) if (!current.has(item.id)) current.set(item.id, item);
    for (const id of current.keys()) {
      const t = timers.current.get(id);
      if (t != null) {
        window.clearTimeout(t);
        timers.current.delete(id);
      }
    }
    setView((prev) => {
      const previous = new Set(prev.map((p) => p.id));
      const unique = previous.size === prev.length && current.size === items.length;
      const next: Array<T & { _leaving?: boolean }> = [];
      let index = 0;
      for (const p of prev) {
        const cur = current.get(p.id);
        // 入场项遵守最新排队顺序，离场项保留原位置，旧数据重复 id 时仍按旧顺序选取。
        if (cur) next.push(unique ? items[index++] : cur);
        else next.push(p._leaving ? p : { ...p, _leaving: true });
      }
      if (unique) {
        for (; index < items.length; index++) next.push(items[index]);
      } else {
        for (const it of items) if (!previous.has(it.id)) next.push(it);
      }
      return next;
    });
    for (const p of view) {
      if (!current.has(p.id) && !timers.current.has(p.id)) {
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

/** 原位只读看稿：不改草稿、收件成员和排队项，不渲染 Markdown 或附件信息。 */
function QueueMessage({ text, order, open, toggle }: {
  text: string; order: number; open: boolean; toggle: (button: HTMLButtonElement) => void;
}) {
  const key = useId();
  const trigger = useRef<HTMLButtonElement>(null);

  const escape = (e: KeyboardEvent<HTMLElement>) => {
    if (open && trigger.current && e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      trigger.current.focus({ preventScroll: true });
      toggle(trigger.current);
    }
  };
  return <>
    <Button ref={trigger} type="button" size="xs" variant="ghost" className="co-queue-peek"
      aria-expanded={open} aria-controls={open ? key : undefined}
      aria-label={(open ? "收起" : "展开") + "第 " + order + " 条待发内容"}
      onClick={(e) => toggle(e.currentTarget)} onKeyDown={escape}>
      <span className="cc-queue-text">{text.slice(0, 160)}</span>
      <IconChevronDown size={12} aria-hidden />
    </Button>
    {open && <div id={key} role="region" className="co-queue-reading" tabIndex={0}
      aria-label={"第 " + order + " 条待发内容"} onKeyDown={escape}>{text}</div>}
  </>;
}

/** 只滚托盘；开合、键焦点和窗宽变化共用标题与边底的安全边界。 */
function keepQueueItemVisible(tray: HTMLElement, trigger: HTMLButtonElement, detail: Element | null, priorTop?: number) {
  const region = tray.getBoundingClientRect();
  const button = trigger.getBoundingClientRect();
  const head = tray.querySelector(".co-queue-caption")?.getBoundingClientRect().bottom ?? region.top;
  const end = detail?.getBoundingClientRect().bottom ?? button.bottom;
  const preferred = priorTop == null ? button.top : region.top + priorTop;
  const top = Math.max(head + 2, Math.min(preferred, region.bottom - 4 - (end - button.top)));
  const offset = Math.round(button.top - top);
  if (offset) tray.scrollTop += offset;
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
  const [reading, setReading] = useState<string | null>(null);
  const transferred = useRef<HTMLButtonElement | null>(null);
  // 整个托盘只负责一次定位。切换时不能让旧项的收起覆盖新项的展开位置。
  const anchor = useRef<{ button: HTMLButtonElement; top: number } | null>(null);
  const toggle = (id: string, button: HTMLButtonElement) => {
    const tray = button.closest<HTMLElement>(".co-queue");
    if (tray && reading !== id) {
      anchor.current = { button, top: button.getBoundingClientRect().top - tray.getBoundingClientRect().top };
    }
    setReading((prior) => prior === id ? null : id);
  };
  useLayoutEffect(() => {
    const current = anchor.current;
    if (!reading) anchor.current = null;
    if (!current?.button.isConnected || current.button.closest("[inert]")) return;
    const tray = current.button.closest<HTMLElement>(".co-queue");
    if (!tray) return;
    const detail = reading ? tray.querySelector(".co-queue-reading") : null;
    keepQueueItemVisible(tray, current.button, detail, reading ? undefined : current.top);
    if (!detail) return;
    // 切到窄窗/短窗时，同一段长稿仍可读；只照顾保留在该项上的焦点，不拉走其它操作。
    const observer = new ResizeObserver(() => {
      if (detail.contains(document.activeElement) || document.activeElement === current.button) {
        keepQueueItemVisible(tray, current.button, detail);
      }
    });
    observer.observe(tray);
    observer.observe(detail);
    return () => observer.disconnect();
  }, [reading]);
  useLayoutEffect(() => {
    if (!reading || items.some((item) => item.id === reading)) return;
    const button = anchor.current?.button;
    const tray = button?.closest(".co-queue");
    const active = document.activeElement;
    // 在旧项转为 inert 之前接回它的键盘焦点；离开正在阅读的项后，不改变用户位置。
    if (button && tray && (active === button ||
      active === button.parentElement?.querySelector(".co-queue-reading"))) {
      const alive = new Set(items.map((item) => item.id));
      const visible = (candidate: HTMLButtonElement) =>
        alive.has(candidate.closest<HTMLElement>(".cc-queue-slot")?.dataset.queueItem ?? "") &&
        !candidate.disabled && !candidate.closest("[inert]");
      const peers = Array.from(tray.querySelectorAll<HTMLButtonElement>(".co-queue-peek"));
      const pos = peers.indexOf(button);
      const next = peers.slice(pos + 1).find(visible) ?? peers.slice(0, pos).reverse().find(visible);
      const editor = tray.closest(".co-bottom")?.querySelector<HTMLTextAreaElement>("textarea.composer-input:enabled");
      anchor.current = null;
      if (next) {
        transferred.current = next;
        next.focus({ preventScroll: true });
      } else editor?.focus({ preventScroll: true });
    }
    setReading(null);
  }, [items, reading]);
  // 退场会缩小旧行，浏览器还可能重锚滚动；只保护本次交接的按钮直到离场完成。
  useLayoutEffect(() => {
    const next = transferred.current;
    const tray = next?.closest<HTMLElement>(".co-queue");
    if (!next || !tray || document.activeElement !== next) {
      transferred.current = null;
      return;
    }
    keepQueueItemVisible(tray, next, null);
    const exiting = tray.querySelector(".cc-queue-slot[data-state=closed]");
    if (!exiting) {
      transferred.current = null;
      return;
    }
    const observer = new ResizeObserver(() => {
      if (document.activeElement === next) keepQueueItemVisible(tray, next, null);
    });
    observer.observe(exiting);
    return () => observer.disconnect();
  }, [view]);
  if (view.length === 0) return null;

  return (
    <div className="cc-queue co-queue" role="list" aria-label="排队消息：当前协作轮次结束后按顺序发送">
      <div className="co-queue-caption" role="presentation">
        <strong>待发送 {items.length}</strong>
        <span>{running ? "本轮结束后依次发送" : "按顺序发送"}</span>
        {running && <span className="co-queue-caution">插队会停止本轮</span>}
      </div>
      {view.map((q, i) => {
        const leaving = Boolean(q._leaving);
        const resInfo = summarizeResources(q);
        const targetLabel = q.targets.map((a) => names[a]).join(q.mode === "parallel" ? " / " : " → ");
        return (
          <div key={q.id} data-queue-item={q.id} className="mo-collapse cc-queue-slot" data-state={leaving ? "closed" : "open"} {...(leaving ? { inert: "" } : {})}>
            <div className={"cc-queue-item co-queue-item" + (q.flushing ? " is-flushing" : "")} role="listitem"
              data-reading={reading === q.id}>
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
              {q.prompt ? (
                <QueueMessage text={q.prompt} order={i + 1} open={reading === q.id}
                  toggle={(button) => toggle(q.id, button)} />
              ) : <span className="cc-queue-text">{resInfo.count ? "（仅附件）" : ""}</span>}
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
                        aria-label={running ? "立即插队发送：停止本轮并发送" : "立即发送"}
                        data-interrupt={running}
                        onClick={() => onFlush(q.id)}
                      >
                        <IconArrowUp size={13} />
                        {running && <span>插队</span>}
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

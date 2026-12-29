/** 大项目目录：只窗口化最外层项目组，工作树、会话与各自的菜单仍由原行插件负责。 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { installGroup } from "../../../frontend/src/core/plugins";
import type { ProjectOut } from "../api/client";

type Props = {
  items: ProjectOut[];
  estimate: (project: ProjectOut) => number;
  children: (project: ProjectOut) => ReactNode;
  collapsed: boolean;
};
type Move = { index: number; last: boolean; selector: string };
type Navigation = { count: number; go: (target: Move) => void };
const registered = new WeakMap<HTMLElement, Navigation>();
function group(el?: HTMLElement) {
  const value = el?.closest<HTMLElement>("[data-project-index]")?.dataset.projectIndex;
  return value === undefined ? null : Number(value);
}

/** 常规/协作共享的侧栏仍负责同组导航。只在将跨过尚未挂载的项目时接手。 */
export function moveAcrossProjects(list: HTMLElement, source: HTMLElement, to: HTMLElement | undefined, key: string, selector: string) {
  const owned = registered.get(list);
  if (!owned) return false;
  const from = group(source);
  const next = group(to);
  let index: number;
  if (key === "Home") {
    if (to && next == null) return false; // 置顶区在项目之外，保留原有顺序。
    index = 0;
  } else if (key === "End") {
    index = owned.count - 1;
  } else {
    if (to && from === next) return false;
    if (from == null && (key !== "ArrowDown" || next == null)) return false;
    index = from == null ? 0 : from + (key === "ArrowDown" ? 1 : -1);
    if (index === next || index < 0 || index >= owned.count) return false;
  }
  if (index === next) return false;
  owned.go({ index, last: key === "End" || key === "ArrowUp", selector });
  return true;
}

function VirtualProjects({ items, children, estimate, collapsed }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [heldId, hold] = useState<number | null>(null);
  // 最近活动会改变同一项目的位置。保留项目本身，不能保留它原先所在的下标。
  const held = useMemo(() => heldId == null ? null : items.findIndex(p => p.id === heldId), [items, heldId]);
  const [jump, go] = useState<Move | null>(null);
  const key = useCallback((index: number) => items[index].id, [items]);
  // 焦点、重命名输入或触发菜单的行不能在滚动时被卸载。跨屏键盘目标先挂载，再在同一提交中定位。
  const extra = jump?.index ?? held;
  const range = useCallback((r: Range) => {
    const indices = defaultRangeExtractor(r);
    if (extra != null && extra >= 0 && extra < r.count && !indices.includes(extra)) {
      indices.push(extra);
      indices.sort((a, b) => a - b);
    }
    return indices;
  }, [extra]);
  const virtual = useVirtualizer({
    count: items.length, overscan: 9, getItemKey: key, rangeExtractor: range,
    getScrollElement: () => root.current?.closest<HTMLDivElement>(".sb-list") ?? null,
    estimateSize: index => estimate(items[index]), scrollMargin: offset,
    initialRect: { width: 240, height: 800 },
  });
  useLayoutEffect(() => { virtual.measure(); }, [virtual, collapsed]);
  useLayoutEffect(() => {
    const element = root.current;
    const list = element?.closest<HTMLElement>(".sb-list");
    if (!element || !list) return;
    const measure = () => {
      const y = element.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
      setOffset(Math.max(0, Math.round(y)));
    };
    registered.set(list, { count: items.length, go });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    if (element.previousElementSibling) observer.observe(element.previousElementSibling);
    const pinned = list.querySelector(".sb-pinned");
    if (pinned) observer.observe(pinned);
    return () => { observer.disconnect(); registered.delete(list); };
  }, [items.length]);
  useLayoutEffect(() => {
    if (!jump || !root.current) return;
    const row = root.current.querySelector<HTMLElement>('[data-project-index="' + jump.index + '"]');
    const options = Array.from(row?.querySelectorAll<HTMLElement>(jump.selector) ?? [])
      .filter(el => !el.closest("[inert]") && !el.matches(":disabled") && el.getClientRects().length);
    const target = options[jump.last ? options.length - 1 : 0];
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    go(null);
  }, [jump]);
  function retain(e: { target: EventTarget }) {
    if (e.target instanceof Element) {
      const index = group(e.target.closest<HTMLElement>("[data-project-index]") ?? undefined);
      if (index != null && items[index]) hold(items[index].id);
    }
  }
  return <div className="sb-project-window" ref={root} style={{ position: "relative", height: virtual.getTotalSize() }}
    data-plugin="sidebar-project-window" onFocusCapture={retain} onPointerDownCapture={retain}>
    {virtual.getVirtualItems().map(row => (
      <div key={String(row.key)} ref={virtual.measureElement} data-index={row.index} data-project-index={row.index}
        style={{ position: "absolute", top: 0, left: 0, width: "100%", display: "flow-root",
          transform: "translateY(" + (row.start - offset) + "px)" }}>
        {children(items[row.index])}
      </div>
    ))}
  </div>;
}

const entry = installGroup("workbench.project-directory", { window: VirtualProjects });
if (import.meta.hot) import.meta.hot.dispose(entry.dispose);
export function SidebarProjects({ native, ...props }: Props & { native?: boolean }) {
  useSyncExternalStore(entry.subscribe, entry.version, entry.version);
  const View = native && props.items.length > 192 ? entry.get("window") : undefined;
  return View ? <View {...props} /> : <>{props.items.map(props.children)}</>;
}

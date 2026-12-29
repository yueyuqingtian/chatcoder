/** plan-20261213-ultra-chrome：常规与协作共用同一个侧栏行导航；只测量当前阅读的行。 */
import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { moveAcrossProjects } from "../../plugins/SidebarProjects";
import { sidebarTravel } from "../../utils/workspaceNavigation";

const main = '.co-row-hit, .sb-project-name[role="button"], .sb-session-title[role="button"], .sb-more-btn';
const rowSelector = ".sb-session, .sb-project";

// 常规菜单有自己的定位和关闭逻辑。复用原触发器，避免维护第二份菜单状态。
function contextMenu(e: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) {
  if (!(e.target instanceof Element) || e.defaultPrevented || e.target.closest("input, textarea, [contenteditable]")) return;
  const row = e.target.closest(rowSelector);
  if (!row || row.querySelector(".co-row-hit")) return;
  const trigger = row.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  if (!trigger || trigger.disabled) return;
  e.preventDefault();
  if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
}

function nextRow(e: KeyboardEvent<HTMLDivElement>, inspect: (target: HTMLElement) => void) {
  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) return contextMenu(e);
  const target = e.target;
  if (!(target instanceof HTMLElement) || !target.matches(main) || e.defaultPrevented ||
      e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return;
  if (!["ArrowUp", "ArrowDown", "Home", "End", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
  const group = target.closest(".sb-project-group");
  const project = target.closest(".sb-project");
  const focus = (el: HTMLElement | null | undefined) => {
    if (!el) return;
    e.preventDefault();
    el.focus({ preventScroll: true });
    inspect(el);
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    const right = e.key === "ArrowRight";
    if (project && (target.getAttribute("aria-expanded") === "true") !== right) {
      e.preventDefault();
      if (!e.repeat) target.click();
    } else if (group && !project && !right) {
      focus(group.querySelector<HTMLElement>(":scope > .sb-project :is(" + main + ")"));
    } else if (group && project && right) {
      focus(group.querySelector<HTMLElement>(':scope > .ui-collapse[data-open="true"] :is(' + main + ")"));
    }
    return;
  }
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(main))
    .filter((el) => !el.closest("[inert]") && !el.matches(":disabled") && el.getClientRects().length > 0);
  const index = items.indexOf(target);
  if (index < 0) return;
  const to = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : index + (e.key === "ArrowDown" ? 1 : -1);
  if (moveAcrossProjects(e.currentTarget, target, items[to], e.key, main)) {
    e.preventDefault();
    return;
  }
  focus(items[to] ?? target);
}

export function SidebarList({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const onMove = useRef<(target: HTMLElement) => void>(() => {});
  useEffect(() => {
    const list = ref.current;
    if (!list) return;
    let active: HTMLElement | undefined;
    let inner: HTMLElement | null = null;
    const reset = () => {
      observer.disconnect();
      active?.classList.remove("is-marquee");
      active?.style.removeProperty("--marquee-x");
      active?.style.removeProperty("--marquee-dur");
      active = undefined;
      inner = null;
    };
    const measure = () => {
      if (!active || !inner || !list.contains(active)) return reset();
      // transform 改变的是外部可见位置，不能用整行的 scrollWidth 反复计算距离。
      const travel = sidebarTravel(Math.max(inner.scrollWidth, inner.getBoundingClientRect().width), active.clientWidth);
      active.classList.toggle("is-marquee", Boolean(travel));
      if (!travel) return;
      active.style.setProperty("--marquee-x", "-" + travel.offset + "px");
      active.style.setProperty("--marquee-dur", travel.seconds.toFixed(2) + "s");
    };
    const observer = new ResizeObserver(measure);
    const inspect = (node: EventTarget | null) => {
      const row = node instanceof Element ? node.closest(rowSelector) : null;
      const label = row && list.contains(row) ? row.querySelector<HTMLElement>(".sb-session-title, .sb-project-name") : null;
      if (label === active) return;
      reset();
      if (!label) return;
      inner = label.querySelector<HTMLElement>(".sb-title-inner");
      if (!inner) return;
      active = label;
      observer.observe(label);
      observer.observe(inner);
      measure();
    };
    onMove.current = inspect;
    const pointer = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const node = e.type === "pointerover" ? e.target : e.relatedTarget;
      inspect(node instanceof Element && list.contains(node) ? node : list.querySelector(":focus-visible"));
    };
    const focus = (e: FocusEvent) => {
      const target = e.type === "focusin" ? e.target : e.relatedTarget;
      inspect(target instanceof Element && target.matches(":focus-visible") ? target : list.querySelector(":is(.sb-session, .sb-project):hover"));
    };
    list.addEventListener("pointerover", pointer);
    list.addEventListener("pointerout", pointer);
    list.addEventListener("focusin", focus);
    list.addEventListener("focusout", focus);
    return () => {
      reset();
      onMove.current = () => {};
      list.removeEventListener("pointerover", pointer);
      list.removeEventListener("pointerout", pointer);
      list.removeEventListener("focusin", focus);
      list.removeEventListener("focusout", focus);
    };
  }, []);
  return <div className="sb-list" ref={ref} onKeyDown={(e) => nextRow(e, onMove.current)} onContextMenu={contextMenu}>{children}</div>;
}

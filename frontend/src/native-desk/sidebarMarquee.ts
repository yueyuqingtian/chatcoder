/** 侧栏行标题悬停滚动（移植老版 client/src/components/ui/SidebarList.tsx 的 marquee 逻辑）。
 *
 *  老版由 SidebarList 统一监听指针与焦点，只测量「当前悬停/聚焦的那一行」：
 *  标题溢出时给标题元素加 `is-marquee`，并把位移与时长写进 `--marquee-x` /
 *  `--marquee-dur`，由 client/src/styles/shell.css 的既有规则跑完动画（含
 *  `--motion-scale` 与静态偏好降级）。新版侧栏拆成 Vue 行组件后这层没有跟过来，
 *  于是长标题只能被省略号截断、hover 也不会滚动。
 */
import { sidebarTravel } from "../../../client/src/utils/workspaceNavigation";

const rowSelector = ".sb-session, .sb-project";
const labelSelector = ".sb-session-title, .sb-project-name";

export function installSidebarMarquee(list: HTMLElement): () => void {
  let active: HTMLElement | undefined;
  let inner: HTMLElement | null = null;
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => measure());

  function reset() {
    observer?.disconnect();
    active?.classList.remove("is-marquee");
    active?.style.removeProperty("--marquee-x");
    active?.style.removeProperty("--marquee-dur");
    active = undefined;
    inner = null;
  }

  function measure() {
    if (!active || !inner || !list.contains(active)) return reset();
    // transform 改变的是外部可见位置，不能用整行的 scrollWidth 反复计算距离。
    const travel = sidebarTravel(
      Math.max(inner.scrollWidth, inner.getBoundingClientRect().width),
      active.clientWidth,
    );
    active.classList.toggle("is-marquee", Boolean(travel));
    if (!travel) return;
    active.style.setProperty("--marquee-x", "-" + travel.offset + "px");
    active.style.setProperty("--marquee-dur", travel.seconds.toFixed(2) + "s");
  }

  function inspect(node: EventTarget | null) {
    const row = node instanceof Element ? node.closest(rowSelector) : null;
    const label = row && list.contains(row) ? row.querySelector<HTMLElement>(labelSelector) : null;
    if (label === active) return;
    reset();
    if (!label) return;
    const next = label.querySelector<HTMLElement>(".sb-title-inner");
    if (!next) return;
    active = label;
    inner = next;
    observer?.observe(label);
    observer?.observe(next);
    measure();
  }

  const pointer = (event: PointerEvent) => {
    // 触屏没有悬停态，跟随滚动会一直重算。
    if (event.pointerType === "touch") return;
    const node = event.type === "pointerover" ? event.target : event.relatedTarget;
    inspect(node instanceof Element && list.contains(node) ? node : list.querySelector(":focus-visible"));
  };
  const focus = (event: FocusEvent) => {
    const target = event.type === "focusin" ? event.target : event.relatedTarget;
    inspect(
      target instanceof Element && target.matches(":focus-visible")
        ? target
        : list.querySelector(":is(.sb-session, .sb-project):hover"),
    );
  };
  // 虚拟列表滚动会卸载当前行，指针移走后不清干净会留下悬空的测量目标。
  const scroll = () => inspect(list.querySelector(":hover"));

  list.addEventListener("pointerover", pointer);
  list.addEventListener("pointerout", pointer);
  list.addEventListener("focusin", focus);
  list.addEventListener("focusout", focus);
  list.addEventListener("scroll", scroll, { passive: true, capture: true });
  return () => {
    reset();
    list.removeEventListener("pointerover", pointer);
    list.removeEventListener("pointerout", pointer);
    list.removeEventListener("focusin", focus);
    list.removeEventListener("focusout", focus);
    list.removeEventListener("scroll", scroll, true);
  };
}

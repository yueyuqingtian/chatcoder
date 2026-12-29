/** plan-20261216-split-ink：JS 位移与 CSS 使用相同的宿主和系统偏好。
 * 只在存在活动视图时订阅，多个组件共用一组监听，不在流式更新内读取布局。 */
type Listener = (minimal: boolean) => void;
const listeners = new Set<Listener>();
const mediaQuery = "(prefers-reduced-motion: reduce)";
let media: MediaQueryList | undefined;
let observer: MutationObserver | undefined;
let current = false;

export function minimalMotion(): boolean {
  const level = document.documentElement.dataset.motion;
  return level === "off" || level === "reduced" || !!(media ?? window.matchMedia?.(mediaQuery))?.matches;
}

function update() {
  const next = minimalMotion();
  if (next === current) return;
  current = next;
  for (const receive of listeners) receive(next);
}

/** 挂载即同步一次。返回值在卸载时调用，重复释放不影响其他视图。 */
export function watchMotion(receive: Listener) {
  if (!listeners.size) {
    media = window.matchMedia?.(mediaQuery);
    media?.addEventListener("change", update);
    observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributeFilter: ["data-motion"] });
    current = minimalMotion();
  } else {
    update();
  }
  const next = (value: boolean) => receive(value);
  listeners.add(next);
  receive(current);
  return () => {
    if (!listeners.delete(next) || listeners.size) return;
    media?.removeEventListener("change", update);
    observer?.disconnect();
    media = undefined;
    observer = undefined;
  };
}

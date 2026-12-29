/** plan-20261216-split-ink：先给正文和工具各留一列，再分配常驻导航。
 * 只有显式选择才进入全屏。临时收窄和抽屉宽度不会写回用户设置。 */
export const paneLimits = {
  main: 420, left: 240, right: 280, leftMax: 480, leftRatio: .24,
  leftSavedMax: 640, rightSavedMax: 4096,
  gutters: 24, leftDrawer: 308, rightDrawer: 420, edge: 32,
} as const;

export function solveLayout(width: number, requestedLeft: number, requestedRight: number,
  collapsed: boolean, expanded: boolean, fullscreen: boolean,
  previous?: Readonly<{compact:boolean;navDrawer:boolean;toolDrawer:boolean}>) {
  const viewport = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
  const { main: reserve, gutters, left: leftMin, right: rightMin } = paneLimits;
  // plan-20261217-kernel：缩小时先保住硬下限，增宽时多留 12px 才重新停靠，避免滚动条反复触发切换。
  const release = 12;
  const compact = viewport < 718 + (previous?.compact ? release : 0);
  const fits = viewport >= reserve + gutters + rightMin + (previous?.toolDrawer && expanded ? release : 0);
  const full = expanded && fullscreen;
  const toolDrawer = expanded && !full && !fits;
  const navDrawer = compact || (expanded && viewport < reserve + gutters + rightMin + leftMin + (previous?.navDrawer ? release : 0));
  const docked = expanded && !full && fits;
  const sheetWidth = Math.max(0, viewport - paneLimits.edge);
  const leftLimit = Math.min(paneLimits.leftSavedMax, Math.max(paneLimits.leftMax, Math.round(viewport * paneLimits.leftRatio)));
  const left = navDrawer ? Math.min(sheetWidth, paneLimits.leftDrawer)
    : Math.max(leftMin, Math.min(Number.isFinite(requestedLeft) ? requestedLeft : leftMin,
        leftLimit, viewport - reserve - gutters - (docked ? rightMin : 0)));
  const capacity = viewport - (collapsed || navDrawer ? 0 : left) - gutters - reserve;
  const preferred = Math.max(Number.isFinite(requestedRight) ? requestedRight : rightMin, rightMin);
  const right = !expanded ? 0 : full ? Math.max(0, viewport - 16)
    : toolDrawer ? Math.min(sheetWidth, preferred, paneLimits.rightDrawer) : Math.min(preferred, capacity, paneLimits.rightSavedMax);
  return { compact, navDrawer, toolDrawer, fits, full, left, right, reserve,
    density: viewport < 480 ? "xs" : compact ? "sm" : viewport < 1080 ? "md" : viewport < 1680 ? "lg" : "xl" };
}

export type LayoutSnapshot = ReturnType<typeof solveLayout>;
export function sameLayout(a:LayoutSnapshot|undefined,b:LayoutSnapshot){
  return !!a && a.left===b.left && a.right===b.right && a.full===b.full && a.fits===b.fits &&
    a.toolDrawer===b.toolDrawer && a.navDrawer===b.navDrawer && a.compact===b.compact && a.density===b.density;
}
export function layoutReasons(snapshot:LayoutSnapshot){
  const notes=[];
  if(snapshot.navDrawer)notes.push({region:"start",mode:"drawer",reason:"主区与常驻导航无法同时满足停靠宽度"});
  if(snapshot.toolDrawer)notes.push({region:"end",mode:"drawer",reason:"主区与工具面板的可用宽度不足"});
  return notes;
}

/** 容器尺寸只读源：宽度更新最多每绘制帧一次，最小化的 0 宽不覆盖偏好。
 * ResizeObserver 回调里不写 DOM，避免自触发；无需在收窄期间反复读取布局。 */
export function widthSource(root: HTMLElement | null, onDockChange?: (narrow: boolean) => void,
  { precise = false }: { precise?: boolean } = {}) {
  const dockThreshold = paneLimits.main + paneLimits.right + paneLimits.gutters;
  const normalize = (value: number) => precise ? value : Math.floor(value);
  const readContent = () => {
    if (!root || !precise) return root ? root.clientWidth : window.innerWidth;
    // 观察器尚未回报或从后台恢复时，也以同一个 content-box 为准。
    const style = getComputedStyle(root);
    const sum = [style.borderLeftWidth, style.borderRightWidth, style.paddingLeft, style.paddingRight]
      .reduce((total, value) => total + (Number.parseFloat(value) || 0), 0);
    return root.getBoundingClientRect().width - sum;
  };
  let width = Math.max(1, normalize(readContent() || window.innerWidth));
  function subscribe(change: () => void) {
    let raf = 0, pending = 0, disposed = false;
    const commit = () => {
      raf = 0;
      if (disposed) return;
      const next = normalize(pending || readContent());
      pending = 0;
      if (next < 1 || width === next) return;
      const narrow = next < dockThreshold, crossed = narrow !== (width < dockThreshold);
      width = next;
      if (crossed) onDockChange?.(narrow);
      change();
    };
    const request = (next: number) => {
      if (disposed) return;
      pending = next;
      if (!raf) raf = requestAnimationFrame(commit);
    };
    const read = () => request(0);
    const resize = root && typeof ResizeObserver !== "undefined" ? new ResizeObserver(entries => {
      const rect = entries[entries.length - 1]?.contentRect;
      if (rect) request(rect.width);
    }) : null;
    if (resize && root) resize.observe(root);
    else window.addEventListener("resize", read);
    document.addEventListener("visibilitychange", read);
    read();
    return () => {
      disposed = true;
      resize?.disconnect();
      if (!resize) window.removeEventListener("resize", read);
      document.removeEventListener("visibilitychange", read);
      if (raf) cancelAnimationFrame(raf);
    };
  }
  return { value: () => width, subscribe };
}

/** 与 useSyncExternalStore 配对：面板实际约束、密度、显隐均未变化时复用对象。
 * 纯 CSS 拉伸的每个像素不触发应用根重渲染。 */
export function layoutSnapshot(width: () => number, left: number, right: number,
  collapsed: boolean, expanded: boolean, fullscreen: boolean, legacy: boolean) {
  let previous: ReturnType<typeof solveLayout> | undefined;
  let lastWidth = 0;
  return () => {
    const size = width();
    if (previous && lastWidth === size) return previous;
    lastWidth = size;
    const value = solveLayout(size, left, right, collapsed, expanded, fullscreen);
    if (legacy) {
      // 回退入口仍用原侧栏宽和右侧全屏模式；至少保留约 320px 给正文。
      value.compact = value.navDrawer = size < Math.max(640, left + 328);
      value.fits = !value.compact && size >= value.reserve + (collapsed ? 0 : left) + paneLimits.right + paneLimits.gutters;
      if (value.compact) value.left = Math.max(0, Math.min(size - paneLimits.edge, paneLimits.leftDrawer));
    }
    if (previous && previous.density === value.density && previous.fits === value.fits &&
        previous.full === value.full && previous.navDrawer === value.navDrawer &&
        previous.toolDrawer === value.toolDrawer && previous.left === value.left &&
        (previous.right === value.right || value.full)) return previous;
    previous = value;
    return value;
  };
}

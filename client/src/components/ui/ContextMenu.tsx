/** ContextMenu - 统一上下文菜单（三个点触发） */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";
import { Popover } from "./Popover";
import { pointMenuBounds } from "../../../../frontend/src/core/pointMenu";

export interface MenuItem {
  label: string;
  onClick: () => void;
  danger?: boolean;
  icon?: ReactNode;
  /** 右键菜单项要把焦点交给另一个面板时设为 false。取消菜单一律回原位置。 */
  restoreFocus?: boolean;
}

type PointItemsProps = { items: MenuItem[]; onClose(): void; view?: PointMenuView };
export type PointMenuView = React.ComponentType<{
  rows: readonly Pick<MenuItem, "label" | "danger">[]; pick(index: number): void;
}>;

/** 菜单真正挂载后再接住键盘。外层 open 时，退场状态机可能还没有挂载子树。 */
function PointMenuItems({ open, items, onClose, view: View }: PointItemsProps & { open: boolean }) {
  const region = useRef<HTMLDivElement>(null);
  const restore = useRef(true);
  // 等提交完成后再接管/归还；布局清理期间的 focus 会被 React 的提交后选区还原撤销。
  useEffect(() => {
    if (!open) return;
    const item = region.current?.querySelector<HTMLElement>('[role="menuitem"]');
    const menu = item?.closest('[role="menu"]');
    if (!item || !menu) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    restore.current = true;
    item.focus({ preventScroll: true });
    return () => {
      // 取消时回到原控件。点击别处或把焦点显式交给主输入区时，不要再抢回。
      if (restore.current && menu.contains(document.activeElement) && previous?.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open, View]);

  function pick(index: number) {
    const item = items[index];
    if (!open || !item) return;
    restore.current = item.restoreFocus !== false;
    onClose();
    item.onClick();
  }

  // 兼容调用方以 ReactNode 自定义图标；不把它或回调对象交给显示插件。
  return <div ref={region} style={{ display: "contents" }}>
    {View && !items.some(item => item.icon != null)
      ? <View rows={items.map(({ label, danger }) => ({ label, danger }))} pick={pick} />
      : items.map((item, i) => (
        <Button key={item.label} role="menuitem" size="sm" variant={item.danger ? "danger" : "ghost"}
          icon={item.icon} onClick={() => pick(i)}>
          {item.label}
        </Button>
      ))}
  </div>;
}

const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });

function usePointViewport(open: boolean) {
  const [size, setSize] = useState(viewport);
  useLayoutEffect(() => {
    if (!open) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const next = viewport();
      setSize(old => old.width === next.width && old.height === next.height ? old : next);
    };
    const resize = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [open]);
  return size;
}

/** plan-771-3177：虚拟列表行可能在滚动时卸载，菜单锚定窗口坐标。 */
export function PointContextMenu({ point, items, onClose, view }: PointItemsProps & {
  point: { x: number; y: number } | null;
}) {
  const position = useRef({ x: 0, y: 0 });
  const menuItems = useRef<MenuItem[]>([]);
  if (point) { position.current = point; menuItems.current = items; }
  const open = point != null;
  const { width, height } = usePointViewport(open);
  const bounds = pointMenuBounds(position.current, width, height);
  return createPortal(
    <div className="point-menu-anchor" style={{ left: bounds.x, top: bounds.y }}>
      <Popover open={open} onClose={onClose} placement={bounds.placement} geometryKey={bounds.geometryKey}
        className="point-menu" role="menu"
        style={{ maxHeight: `min(70vh, 360px, calc(${bounds.room}px - var(--pop-gap, 6px)))`, maxWidth: "calc(100vw - 16px)" }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
          if (!buttons.length) return;
          event.preventDefault();
          const current = buttons.indexOf(document.activeElement as HTMLElement);
          buttons[(current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
        }}>
        <PointMenuItems open={open} items={menuItems.current} onClose={onClose} view={view} />
      </Popover>
    </div>,
    document.body,
  );
}

export function ContextMenu({ items, children, align = "right" }: {
  items: MenuItem[];
  children: ReactNode;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // 浮层规范（CLAUDE.md §2）：点击外部与 Esc 均关闭
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="ctx-menu-trigger" ref={ref}>
      <span onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{children}</span>
      {open && (
        <div className={"ctx-menu" + (align === "left" ? " align-left" : "")} onClick={() => setOpen(false)}>
          {items.map((item, i) => (
            <div
              key={i}
              className={"ctx-menu-item" + (item.danger ? " danger" : "")}
              onClick={(e) => { e.stopPropagation(); item.onClick(); setOpen(false); }}
            >
              {item.icon}
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

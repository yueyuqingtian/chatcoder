/** ChatCollapse（plan-248-1258 M1）：消息流内联展开块（工具输出 / 思考全文 / 工具簇明细）
 *  的统一动画容器。
 *
 * 设计动机：此前这些块一律 `{expanded && <X/>}` 条件渲染，挂载即呈现，
 * 展开/折叠是瞬跳（生硬）。本组件把「是否渲染」与「是否展开」解耦：
 *
 * - plan-20261213-collab-flow-overhaul：展开与挂载在同一次渲染完成，避免首帧空白；
 * - 折叠：data-open 先置 false 播完过渡，transitionend 后再卸载内容——
 *   既保留懒加载收益（如 InlineDiff 折叠时不发请求），又拿到平滑收起动画；
 * - 减少动态效果档（--motion-scale=0）下时长为 0，transitionend 立即触发，
 *   等价瞬时切换，无残留。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { motionDisabled } from "../ui/usePresence";

interface InertProps {
  /** React 18 的 DOM 类型未内置 inert，用字符串透传（关闭态禁止内部元素被聚焦/点击） */
  inert?: string;
}

export function ChatCollapse({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: React.ReactNode | (()=>ReactNode);
}) {
  const [mounted, setMounted] = useState(open);

  // 展开时立即挂载，让内容参与随后的高度过渡
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  // 兜底卸载：元素被隐藏或动效关闭时 transitionend 可能不触发，内容会一直挂着。
  // 按动效系数估算过渡时长后卸载；transitionend 先到时由下方清理函数取消定时器。
  useEffect(() => {
    if (open || !mounted) return;
    // 子折叠结束会冒泡；只响应本层过渡，无动效档立即释放明细。
    if (motionDisabled()) {
      setMounted(false);
      return;
    }
    const scale = Number(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale"));
    const wait = 200 * (Number.isFinite(scale) && scale > 0 ? scale : 1) + 160;
    const timer = window.setTimeout(() => setMounted(false), wait);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  return (
    <div
      className={"tc-collapse" + (className ? " " + className : "")}
      data-open={open ? "true" : "false"}
      aria-hidden={!open}
      onTransitionEnd={(e) => {
        // 仅响应高度行的过渡结束（opacity/transform 会先结束，避免提前卸载闪一下）
        if (e.target === e.currentTarget && e.propertyName === "grid-template-rows" && !open) setMounted(false);
      }}
    >
      <div
        className="tc-collapse-inner"
        style={{ pointerEvents: open ? undefined : "none" }}
        {...(!open ? ({ inert: "" } as InertProps) : {})}
      >
        {open || mounted ? (typeof children==="function"?children():children) : null}
      </div>
    </div>
  );
}

/** 过程段的折叠容器（plan-586-2374）：折叠态不再保留内部 DOM。
 *
 *  为什么不用 ui/Collapse 直接替换 `.turn-process-container`：`.ui-collapse` 的样式在
 *  components.css 里、`.turn-process-container` 在 global.css 里，两者都是单类选择器且
 *  components.css 晚加载——类名叠在一起时 transition / grid-template-rows / 折叠态的
 *  margin 负值补偿（global.css:4897）会互相覆盖，无法保证视觉零差异。
 *  因此这里保留现有外壳与 `.turn-process-inner`（同一套 grid 0fr↔1fr 过渡），只补上
 *  ui/Collapse 的 lazy 挂载语义：展开时同一次渲染就挂上内容（过渡从 0fr 起步），
 *  收起时先播完过渡再卸载（绝不 0 动画瞬跳）。安全性前提：折叠态容器高度恒为 0
 *  （global.css:1102-1108），卸载内部 DOM 不改变虚拟列表测到的高度，不会引发总高跳变。
 *  children 传函数：已卸载时不会被调用，不为不可见内容白白构造 React 元素。 */
export function ProcessCollapse({ collapsed, children }: { collapsed: boolean; children: () => ReactNode }) {
  /** 内容是否挂载：展开即挂载，收起过渡结束才卸载 */
  const [mounted, setMounted] = useState(!collapsed);
  /** 收起过渡期间的内容快照（与 ui/Collapse 的 frozen 同语义）：
   *  收起那一刻起内容冻结为最后一次展开态，避免 200ms 动画途中数据更新让文字变样。 */
  const frozen = useRef<ReactNode>(null);

  // 派生状态：展开时同一次渲染里就挂上内容，高度过渡从 0 开始而不是先空转再突然撑开
  if (!collapsed && !mounted) setMounted(true);

  // 兜底卸载：transitionend 在「动画效果：关闭」档或元素被隐藏时可能不触发
  useEffect(() => {
    if (!collapsed || !mounted) return;
    const finish = () => {
      frozen.current = null; // 卸载后不留快照，避免长期持有已废弃的元素树
      setMounted(false);
    };
    if (motionDisabled()) {
      finish();
      return;
    }
    // 减弱档（×0.6）时过渡同比缩短；读不到系数时按完整时长
    const scale = Number(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale"));
    const wait = 200 * (Number.isFinite(scale) && scale > 0 ? scale : 1) + 160;
    const timer = window.setTimeout(finish, wait);
    return () => window.clearTimeout(timer);
  }, [collapsed, mounted]);

  // 展开期每次都取最新内容并更新快照；收起过渡期沿用快照
  let body: ReactNode = null;
  if (!collapsed) {
    body = children();
    frozen.current = body;
  } else if (mounted) {
    body = frozen.current;
  }

  return (
    <div
      className={`turn-process-container${collapsed ? " collapsed" : ""}`}
      aria-hidden={collapsed}
      {...(collapsed ? ({ inert: "" } as InertProps) : {})}
      onTransitionEnd={(e) => {
        // 只认本容器自己的高度过渡（段内折叠块会冒泡上来）
        if (collapsed && e.target === e.currentTarget && e.propertyName === "grid-template-rows") {
          frozen.current = null;
          setMounted(false);
        }
      }}
    >
      {/* plan-353-1738 M4a：内层承载 flex + gap 布局，外层（grid）只负责 0fr↔1fr 的真实高度过渡 */}
      <div className="turn-process-inner">{body}</div>
    </div>
  );
}

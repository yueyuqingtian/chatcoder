/** 内容列几何的运行时编排（plan-156-619 S3 · 需求 C1；plan-20261018 抖动根治）。
 *
 * 职责边界：
 *   · **何时重算** —— 宿主宽度变化（窗口缩放 / 拖面板 / 折叠展开）与用户改内容宽度；
 *   · **谁来布局** —— 只写两个输入变量，宽度与位置由 CSS 在布局阶段实时求解；
 *   · 把结果写成 `.chat-panel` 上的 CSS 变量，供 `.mf-list` 与 `.composer` 消费。
 *
 * 【plan-20261018：为什么把宽度与位置从 JS 移到 CSS】
 *   旧实现每帧在 rAF 里把 `--content-col-w` / `--content-col-left` 写成 px。
 *   实测（真实分隔条 mousedown/mousemove 序列）一次拖拽收尾里内容列左缘出现了
 *   `421 → 173 → 297` 的跳变，幅度 248px —— 就是用户看到的「左右抖动」。原因有三：
 *     1. **滞后半帧到一帧**：RO 回调给出的宿主宽要先经 rAF 才写入，写入时宿主又变成了新宽度；
 *        左移量按 `(H−W)/2` 的 0.5 斜率变化，宿主宽每帧变 8px，位置就跟着错 4px。
 *     2. **口径不一致**：RO 的 contentRect 已扣掉 `scrollbar-gutter: stable` 预留，
 *        旧代码又用 `clearanceIn()` 减了一次 gutter，于是短fall 判定与实际布局差一个 gutter，
 *        卡片形态在临界宽度上提前降级、来回切换。
 *     3. **宿主宽度骤变时写出不自洽的中间值**：面板提交宽度 / 滚动条切换时
 *        `clientWidth` 会短暂读到 0 或旧值，那一帧写下的宽度与位置组合彼此矛盾。
 *   现在宽度 = `min(100% − 32px, max(560px, 偏好))`、位置 = `居中量 − 避让量`
 *   全部由 CSS 的 min/max/calc 表达：**浏览器在布局阶段按当前包含块一次算完**，
 *   不存在「JS 算的是上一帧」这回事，拖面板时内容列与宿主同帧变化，抖动从根上消失。
 *   本控制器 只保留两件 JS 才能做的事：写用户偏好 / 卡片形态需求，以及算 shortfall 判定形态。
 *
 * 为什么仍然用 CSS 变量而不是 界面 state 下发：变量只影响布局，界面不参与；
 * 形态判定带滞回，且只在「放得下 / 放不下」档位真正变化时才 通知工具区。
 */
import {
  CLEARANCE_EXPANDED, contentColumnGeometry, COLUMN_PAD, MIN_CAPSULE_HOST_W, MIN_COL_W,
} from "./contentColumnGeometry";

/** 宿主宽度变化小于该值视为抖动（字体 hinting 取整），不重新求解。 */
const HOST_WIDTH_EPSILON = 0.5;

/** 形态档位滞回：已判定「放得下」后，需越界超过该像素才降级。
 *  否则临界宽度上 expanded ↔ capsule 每次拖拽都反复切换，卡片与内容列一起跳。 */
const SHORTFALL_HYSTERESIS = 12;

export const UNMEASURED: ContentColumnHandle = {
  expandedShortfall: Number.POSITIVE_INFINITY,
  capsuleShortfall: Number.POSITIVE_INFINITY,
};

/** 内容宽度拖拽柄的实时预览事件（ContentWidthResizer 派发，detail.width 为 px）。 */
export const CONTENT_WIDTH_PREVIEW_EVENT = "chatcoder:content-width-preview";

/** 滚动条 gutter 的缓存时长：拖拽期每帧 getComputedStyle 会触发样式重算。 */
const GUTTER_CACHE_MS = 1000;

/** 读取滚动条 gutter 预留宽（与 `--scrollbar-gutter-w` 同源，内容列与输入框靠它对齐中轴）。
 *  CSS 侧的 `--content-col-avail` 用的也是这个变量，两边必须同源，否则卡片形态判定
 *  与实际布局差一个 gutter，临界宽度上会来回切换（plan-20261018 审查发现）。 */
function gutterOf(el: HTMLElement): number {
  const v = parseFloat(getComputedStyle(el).getPropertyValue("--scrollbar-gutter-w"));
  return Number.isFinite(v) && v > 0 ? v : 12;
}

/** 形态探针滞回：判据只看符号（>0 表示放不下），越界 12px 内维持「放得下」。 */
function settleShortfall(prev: number, next: number): number {
  const value = Math.round(next);
  if (!Number.isFinite(prev)) return value;
  if (prev > 0 && value <= 0) return 0;
  if (prev <= 0 && value > 0 && value <= SHORTFALL_HYSTERESIS) return 0;
  return value;
}

export interface ContentColumnHandle {
  /** 展开卡片在最大左移后仍缺的空间（>0 → 只能降级为胶囊）。 */
  expandedShortfall: number;
  /** 宿主比胶囊的最小可用宽度还窄多少（>0 → 胶囊会盖住半个消息列，采用紧凑按钮）。
   *  plan-20261019-toolcard-v2：胶囊悬浮不让位，此值只由宿主宽度决定。 */
  capsuleShortfall: number;
}

/** plan-20261216：主会话（Vue）和协作/旧壳（React）共用同一个无框架控制器。
 * 同步推送首个有效尺寸。未测量 Infinity 和正缺口不等价：首次窄屏也要显示紧凑按钮。 */
export function observeColumn(
  host: HTMLElement,
  preferred: number,
  clearance: number,
  notify: (fit: ContentColumnHandle) => void,
) {
  const owner = host.ownerDocument.defaultView ?? window;
  let mounted = true, ticket = 0, hostWidth = 0, gutter = 0, readGutterAt = 0;
  let maxToken = "", writtenClearance = NaN, preview: number | null = null;
  let previous = UNMEASURED;

  function apply() {
    if (!mounted) return;
    if (!(hostWidth > 0)) hostWidth = host.clientWidth;
    if (!Number.isFinite(hostWidth) || hostWidth <= 0) return;
    const now = owner.performance.now();
    if (!gutter || now - readGutterAt > GUTTER_CACHE_MS) {
      gutter = gutterOf(host);
      readGutterAt = now;
    }
    const wanted = preview ?? preferred;
    const token = wanted > 0 ? wanted + "px" : "100cqw";
    if (maxToken !== token) {
      host.style.setProperty("--content-col-max", token);
      maxToken = token;
    }
    if (writtenClearance !== clearance) {
      host.style.setProperty("--content-col-clearance", clearance + "px");
      writtenClearance = clearance;
    }

    // 可用宽先扣掉滚动条；形态探针永远按展开态求解，不能反过来受当前开合影响。
    const expanded = contentColumnGeometry({
      hostW: Math.max(0, hostWidth - gutter), preferredW: wanted,
      clearance: CLEARANCE_EXPANDED, pad: COLUMN_PAD, minColW: MIN_COL_W,
    }).shortfall;
    const capsule = Math.max(0, MIN_CAPSULE_HOST_W - hostWidth);
    const next = {
      expandedShortfall: settleShortfall(previous.expandedShortfall, expanded),
      capsuleShortfall: settleShortfall(previous.capsuleShortfall, capsule),
    };
    if (previous === UNMEASURED
      || (previous.expandedShortfall > 0) !== (next.expandedShortfall > 0)
      || (previous.capsuleShortfall > 0) !== (next.capsuleShortfall > 0)) {
      previous = next;
      notify(next);
    }
  }

  function schedule() {
    if (ticket || !mounted) return;
    ticket = owner.requestAnimationFrame(() => { ticket = 0; apply(); });
  }
  const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
    const width = entries[0]?.contentRect.width;
    if (!Number.isFinite(width) || Math.abs(width - hostWidth) < HOST_WIDTH_EPSILON) return;
    hostWidth = width;
    schedule();
  });
  function resized() {
    // 没有容器观察能力的旧内核只在窗口事件时补读，不能永久沿用挂载宽度。
    if (!ro) hostWidth = 0;
    schedule();
  }
  function onPreview(event: Event) {
    const value = Number((event as CustomEvent<{ width?: number }>).detail?.width);
    if (!Number.isFinite(value) || value <= 0 || preview === value) return;
    preview = value;
    apply();
  }
  ro?.observe(host);
  owner.addEventListener("resize", resized);
  owner.addEventListener(CONTENT_WIDTH_PREVIEW_EVENT, onPreview);
  apply();

  return {
    prefer(value: number) {
      if (value === preferred && preview == null) return;
      preferred = value;
      preview = null;
      apply();
    },
    reserve(value: number) {
      if (clearance === value) return;
      clearance = value;
      apply();
    },
    dispose() {
      if (!mounted) return;
      mounted = false;
      if (ticket) owner.cancelAnimationFrame(ticket);
      ro?.disconnect();
      owner.removeEventListener("resize", resized);
      owner.removeEventListener(CONTENT_WIDTH_PREVIEW_EVENT, onPreview);
    },
  };
}

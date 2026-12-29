/** StreamingText（v20→v40）：流式渲染共享组件——主会话与子代理面板共用。
 * - 思考中：与 ThinkingBlock 同款紧凑行（脑图标 +「正在思考」+ 单行 ticker 随产字速度滚动），
 *   不再展示展开式 mono 大块，排版与工具行完全一致；
 * - 正文：块缓存增量 Markdown（StreamingMarkdown）+ 自适应"产字"平滑；
 * - 状态行：统一"进行中"提示（呼吸点 + 文案），四态共用——重试/事务提示（statusLabel）、
 *   有正文「处理中…」、无内容「等待响应…」。正文与思考流并存时尾部同样保留该行，
 *   不与上方思考行互相抑制（plan-282-1421 第4项：三点光标已移除，由本行统一承担）。
 */
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { rewriteDsmlForStream } from "./dsmlStream";
import { IconChevronRight } from "../icons";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { liveClock } from "../../../../frontend/src/core/live";
import { watchMotion } from "../../../../frontend/src/core/motion";
import { workDuration } from "../../../../frontend/src/core/workDuration";
import { browserClock, onIdle } from "../../perf/streamClock";
import { ThinkingTicker } from "./ThinkingTicker";
import { ThinkingExpanded } from "./ThinkingExpanded";
import { ChatCollapse } from "./ChatCollapse";
import { useLiveThinkingExpand } from "../../store/flowExpand";
import { Dada } from "../mascot/Dada";
import { useRunningTicker } from "./useRunningTicker";

export interface StreamingTextProps {
  /** 是否处于运行中（不运行返回 null） */
  active: boolean;
  /** 实时思考内容（空字符串则不显示思考块） */
  thinking: string;
  /** 实时正文（空字符串则不显示正文） */
  text: string;
  /** 有正文时的处理中文案（默认「处理中…」） */
  processingLabel?: string;
  /** 无任何内容时的等待文案（默认「等待响应…」） */
  waitingLabel?: string;
  /** v35: turn 级瞬态状态提示（如「调用异常，正在重试 1/2…」）；设置时优先展示，覆盖默认文案 */
  statusLabel?: string;
  /** 子代理线程 id（主会话不传）：流式思考的展开态按线程区分 */
  threadId?: number;
  /** plan-flow-redesign：当前轮次起始时间戳（毫秒），用于在加载动画右侧实时显示「· 已工作 X 分 Y 秒」 */
  workStartMs?: number;
}

/**
 * 兼容视图仍用 React 展示。原先每次 delta 触发 effect 清理并取消上一帧，
 * 高频流会等整轮停止才首次出字。改成与 Vue 尾部同一纯调度器，挂载一份时钟，
 * 正文和思考只推值；同步在绘制前撤下已落库、清空或改写的旧文本。
 */
function useSmoothTail(text:string,thinking:string) {
  const [shown,publish]=useState(()=>({text,thinking}));
  const first=useRef(shown);
  const engine=useRef<ReturnType<typeof liveClock> | null>(null);
  useLayoutEffect(()=>{
    const clock=liveClock(first.current,browserClock,publish);
    engine.current=clock;
    const stop=onIdle(clock.wake);
    const release=watchMotion(clock.reduce);
    return ()=>{
      engine.current=null;
      stop();release();clock.close();
    };
  },[]);
  useLayoutEffect(()=>{
    engine.current?.write({text,thinking});
  },[text,thinking]);
  return shown;
}

export function StreamingText({ active, thinking, text, processingLabel = "处理中…", waitingLabel = "等待响应…", statusLabel, threadId, workStartMs }: StreamingTextProps) {
  const thinkingText = thinking.trim();
  // plan-511-2182：思考行是否出现改用原始缓冲判定。平滑器要下一帧才追上 target，
  // 若仍用平滑后的文本，状态行卸载与思考行出现会落在两次提交里，中间出现高度为 0 的空窗。
  // 用原始缓冲后，状态切换与数据到达同帧；思考落库（缓冲清空）时本行同样在同一次渲染里卸载。
  const hasThinking = thinkingText !== "";
  const {text:smoothBody,thinking:smoothThinking}=useSmoothTail(text,thinkingText);
  // plan-511-2182：正文可见性与正文渲染同帧判定，避免槽位折叠与正文出现错帧
  const hasBody = smoothBody !== "";
  // plan-511-2182：槽位内「等待状态行」与「正在思考行」两层同格叠放，槽位高度由格内最高层决定。
  // 状态层只在既无思考也无正文时显示；思考行一到就由它接棒，状态层淡出但不退出布局，
  // 于是槽位在任何时刻都至少撑起一行，切换过程中没有 0 高度窗口。
  const slotStateShown = !hasThinking && !hasBody;
  // plan-511-2182：有正文且无思考时槽位整体折叠为 0（样式侧同时抵消它在 flex gap 中的一份间距），
  // 否则正文上方会多留一行空白。
  const slotEmpty = !hasThinking && hasBody;
  // plan-20261112-loading-home-sidebar：思考或工具准备期间同样保留底部三点，
  // 否则正文落库后仅剩思考行时，运行提示会再次消失；空缓冲由槽位状态层承接。
  const tailStateShown = hasBody || hasThinking;
  // plan-20261016-ux（问题 5）：正文里以 DSML 标签写出的工具调用（DeepSeek / 智谱）在流式期间改写成
  // 「正在准备 …」+ 代码块——正在输出的代码直接进代码框，而不是夹着标签的普通文本（见 dsmlStream）
  const displayBody = useMemo(() => rewriteDsmlForStream(smoothBody), [smoothBody]);

  if (!active) return null;

  return (
    <div className="turn-group turn-flow streaming-tail">
      {/* plan-511-2182：把「等待响应…」状态行与「正在思考」紧凑行放进同一个 grid 单元（同格叠放），
          槽位在任何时刻都至少撑起一行。原来状态行是 .turn-flow 的独立子项，思考行出现的那一帧
          状态行被卸载、而 ChatCollapse 的 children 要到下一次提交才挂载，中间出现 0 高度空窗，
          虚拟列表两次测高、贴底跟随两次修正，看起来就是整块先下移一行再上移一行。
          叠放后状态层只淡出、不退出布局，高度由格内最高层决定，空窗不存在。 */}
      <div className="stream-state-slot" data-empty={slotEmpty ? "true" : undefined}>
        <div className="stream-state-grid">
          {/* 思考层：可点击展开 + 单行滚动 ticker（思考落库后此行消失，思考块按时间顺序出现在消息流中）；
              plan-511-2182：槽位内部是 grid 且无 gap，折叠间距只需由槽位自己抵消，无需再给折叠容器加间距类 */}
          <div className="stream-state-layer" data-show={hasThinking ? "true" : "false"}>
            <ChatCollapse open={hasThinking}>
              <StreamingThinkingRow text={smoothThinking} threadId={threadId} />
            </ChatCollapse>
          </div>
          {/* 状态层：思考行出现前的「等待响应…」/ 瞬时提示；被思考层接棒后仍留在格内撑住一行高度 */}
          <div className="stream-state-layer" data-show={slotStateShown ? "true" : "false"}>
            <RunStatusLine label={statusLabel ?? waitingLabel} workStartMs={workStartMs} />
          </div>
        </div>
      </div>
      {displayBody && (
        <div className="turn-item turn-item-text">
          <div className="turn-agent-text">
            <StreamingMarkdown>{displayBody}</StreamingMarkdown>
            {/* plan-282-1421（第4项）：移除流式尾部三点光标（.stream-caret）。
                它与状态行的呼吸点在语义上重复、且不同步；现统一由下方状态行
                （呼吸点 + 文案）承担"进行中"表达，视觉只保留一种语言。 */}
          </div>
        </div>
      )}
      {/* plan-282-1421（第4项）：进行中状态统一为**唯一一条**状态行。
          四态（重试中/处理中/等待响应/补充提示）共用同一结构与同一动画，
          不再与三点光标并存。

          修复：门控此前写作 `statusLabel || !smoothThinking`——只要存在思考流，
          状态行被整条跳过。而思考行渲染在**正文上方**，当「思考流 + 正文同时产出」
          （典型：AI 边思考边写方案文档/正文）时，正文尾部既无三点光标、又无状态行，
          消息流底部完全静默，用户看不到"还在进行"。

          plan-20261112-loading-home-sidebar：有正文或思考时固定保留尾部状态行；
          两者均为空时交给槽位状态层，工具调用和正文落库的间隙仍有三点反馈。 */}
      {tailStateShown && <RunStatusLine label={statusLabel ?? processingLabel} workStartMs={workStartMs} />}
    </div>
  );
}

/** 思考中的紧凑行：可展开查看实时更新的思考全文。展开态按流式键记在 flowExpand 中——
 *  思考落库时移交给落库后的思考块（同一段思考），本行随之卸载；下一段思考从收起开始。 */
export function StreamingThinkingRow({ text, threadId }: { text: string; threadId?: number }) {
  // v41: 展开后隐藏右侧刷字 ticker，下方渲染实时更新的思考全文
  const [open, setOpen] = useLiveThinkingExpand(threadId);
  return (
    <div className="tc-node thinking-node">
      <div
        className={`tc-row has-output thinking-row${open ? " expanded" : ""} active`}
        data-tool-state="running"
        onClick={() => setOpen(!open)}
      >
        <span className="tc-icon"><ToolGlyph tool="thinking" size={16} /></span>
        <span className="tc-verb text-shine">思考</span>
        {!open && (
          <span className="thinking-ticker-wrap">
            <span className="thinking-breath-dot" />
            <ThinkingTicker text={text} />
          </span>
        )}
        <span className={`tc-chevron${open ? " open" : ""}`}>
          <IconChevronRight size={11} />
        </span>
      </div>
      <ChatCollapse open={open}>
        <ThinkingExpanded text={text} />
      </ChatCollapse>
    </div>
  );
}

/** plan-flow-redesign（方案 A）：底部轻量“小嗒嗒轻跃”加载标记（复用 mascot.css 跳动与共享 Dada 组件）。 */
export function DadaHopMark() {
  return (
    <span className="dada-loader-figure is-mini" aria-hidden style={{ ["--dl-size" as string]: "18px" }}>
      <span className="dada-loader-shadow" />
      <span className="dada-loader-hop">
        <Dada variant="icon" size={18} blink={false} />
      </span>
    </span>
  );
}

/** 统一"进行中"状态行：小嗒嗒轻跃 + 流动状态文案 + 工作时长（四态共用，唯一样式出口）。 */
export function RunStatusLine({ label, workStartMs, className }: { label: string; workStartMs?: number; className?: string }) {
  const hasTimer = typeof workStartMs === "number" && workStartMs > 0;
  useRunningTicker(hasTimer);
  let elapsedLabel = "";
  if (hasTimer) {
    elapsedLabel = workDuration(Date.now() - workStartMs);
  }
  return (
    <div className={"turn-status-line bottom-loader-line" + (className ? " " + className : "")}
      role="status" aria-live="polite">
      <DadaHopMark />
      <span className="thinking-block-status text-shine">{label}</span>
      {elapsedLabel && <span className="loader-worktime">· 已工作 {elapsedLabel}</span>}
    </div>
  );
}

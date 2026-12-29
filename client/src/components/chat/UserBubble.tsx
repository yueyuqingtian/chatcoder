/** 用户消息气泡（plan-128-518）：超长文本自动折叠。
 *  · 文本区超过约 6 行才折叠，短消息零控件、零开销；
 *  · 折叠态底部渐隐（mask，不叠色块，深浅主题通吃）+ 居中圆形箭头按钮，点击展开 / 收起；
 *  · 展开/收起只改单个气泡高度，由消息流虚拟器的尺寸测量补偿滚动位置；
 *  · 展开状态按消息 id 存在模块级 Map（会话内保持，不落库）。附件卡 / 引用芯片不参与折叠。 */
import { UserPort,nativeUser } from "../../plugins/UserMessagePort";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconChevronDown } from "../icons";
import { MessageFileCards, RefChips, TokenText, attachmentsOf, refsOf, stripRefLines, fmtSize, isImageAtt } from "./AttachmentCard";
import { msgText } from "./timeline";
import type { MessageOut } from "../../api/client";
import { Button, Tooltip } from "../ui";
import { isBusy, subscribe } from "../../perf/bus";
import { COLLAPSE_LINES, isLongUserMessage } from "./userBubbleClamp";

const expandedIds = new Map<number | string, boolean>();

export function UserBubble({ msg }: { msg: MessageOut }) {
  const content = msg.content as Record<string, unknown>;
  const refs = refsOf(content);
  const text = stripRefLines(msgText(content), refs.length > 0);
  if(nativeUser)return <UserPort text={text} identity={msg.id} session={msg.session_id}
    files={attachmentsOf(content).filter(a=>!isImageAtt(a))} refs={refs} size={fmtSize}/>;
  return (
    <PromptBubble text={text} identity={msg.id}>
      <MessageFileCards atts={attachmentsOf(content)} sessionId={msg.session_id} messageId={msg.id} />
      <RefChips refs={refs} />
    </PromptBubble>
  );
}

/** plan-20261213-collab-parity：复用同一测高、折叠和展开动画，使用独立标识，避免污染常规会话状态。 */
export function PromptBubble({ text, identity, children }: {
  text: string;
  identity: string | number;
  children?: React.ReactNode;
}) {
  if(nativeUser&&!children)return <UserPort text={text} identity={identity}/>;
  return <LegacyPrompt text={text} identity={identity}>{children}</LegacyPrompt>;
}

function LegacyPrompt({text,identity,children}:{text:string;identity:string|number;children?:React.ReactNode}) {
  /** plan-631-2594：不依赖布局的下限判据（见 userBubbleClamp）——明细见下方测量注释。
   *  只作兜底，真正的边界判定仍交给像素测量（宽度变化时它会重新量）。 */
  const longByText = useMemo(() => isLongUserMessage(text), [text]);
  const textRef = useRef<HTMLDivElement>(null);
  // plan-631-2594：初值直接取文本判据——超长消息首帧即折叠，不依赖测量结果先后
  const [overflow, setOverflow] = useState(longByText);
  const [expanded, setExpanded] = useState(() => expandedIds.get(identity) ?? false);
  /** plan-20261019-motion-sweep：只有用户点过展开 / 收起之后才挂高度过渡——
   *  首次测出「超长」时的那次折叠（挂载即发生）若也走过渡，每条长消息出现时都会从全高「缩」到 6 行。 */
  const [animate, setAnimate] = useState(false);

  // 避免每一条虚拟行在挂载时通过 scrollHeight 强制刷新整列布局。
  // 明确超长由文本兜底直接折叠。边界文本必须有首次可见测量，且不受运动门控影响。
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || longByText) { setOverflow(longByText); return; }
    let first = true, missed = false, disposed = false, timer = 0;
    function measurePrompt() {
      if (disposed || !el || !el.isConnected || !el.clientWidth) return;
      const line = parseFloat(getComputedStyle(el).lineHeight) || 24;
      // 收起后仍须看完整 scrollHeight，不能用观察器报告的六行裁切高度清除状态。
      const tall = Math.max(el.scrollHeight, el.clientHeight) > line * COLLAPSE_LINES + 2;
      first = missed = false;
      setOverflow(tall);
    }
    function delayed() {
      if (disposed || timer) return;
      timer = window.setTimeout(() => {
        timer = 0;
        if (!first && isBusy()) { missed = true; return; }
        measurePrompt();
      }, 120);
    }
    const ro = new ResizeObserver(entries => {
      if (disposed || !entries[0]?.contentRect.width) return;
      if (timer) { clearTimeout(timer); timer = 0; }
      if (!first && isBusy()) { missed = true; delayed(); return; }
      measurePrompt();
    });
    ro.observe(el);
    delayed();
    const off = subscribe(busy => {
      if (busy || !missed) return;
      if (timer) { clearTimeout(timer); timer = 0; }
      delayed();
    });
    return () => {
      disposed = true;
      ro.disconnect();
      off();
      if (timer) clearTimeout(timer);
    };
  }, [text, longByText]);

  const toggle = () => {
    // 只是单个气泡的高度变化：由虚拟器的尺寸测量（ResizeObserver）自行补偿滚动位置；
    // 不派发 pane-change 事件——那组事件需要 applyPaneUpdate 的收尾配对，单独派发会让锚点状态悬挂。
    const next = !expanded;
    expandedIds.set(identity, next);
    setAnimate(true);
    setExpanded(next);
  };

  const collapsed = overflow && !expanded;
  return (
    <div className="turn-user-bubble" data-message-id={identity}>
      {children}
      {text && (
        <div
          className={"turn-user-text ub-text" + (overflow ? " is-overflow" : "") + (collapsed ? " is-collapsed" : "") + (animate ? " is-animating" : "")}
          ref={textRef}
        >
          <TokenText text={text} />
        </div>
      )}
      {overflow && (
        <Tooltip content={expanded ? "收起长消息" : "展开完整消息"}><Button
          type="button"
          size="xs"
          variant="subtle"
          pill
          className={"ub-toggle" + (expanded ? " is-open" : "")}
          aria-expanded={expanded}
          aria-label={expanded ? "收起" : "展开全文"}
          onClick={toggle}
        >
          <IconChevronDown size={14} />
          <span>{expanded ? "收起" : "展开全文"}</span>
        </Button></Tooltip>
      )}
    </div>
  );
}

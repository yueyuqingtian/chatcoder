import { useRef, type KeyboardEvent } from "react";
import { useRunningTicker } from "./useRunningTicker";
import { IconClock, IconArrowToggle } from "../icons";
import { Tooltip } from "../ui";
import type { FlowSegment, TurnItem } from "./timeline";
import { getTurnById } from "./timeline";
import { TimePort,nativeActions } from "../../plugins/MessageActionsPort";
import { useFlowValue } from "./convoScope";
import { parseUtc } from "../../utils/time";
import { workDuration } from "../../../../frontend/src/core/workDuration";

/** plan-586-2374：无最终汇报时前两段不参与渲染，用同一个空数组占位。 */
const EMPTY_SEGMENTS: FlowSegment[] = [];

/** plan-20261020-bgtask：系统唤醒一轮时的分隔线文案（按唤醒原因）。缺省 = 子代理完成唤醒（历史口径）。 */
const WAKEUP_DIVIDER_TEXT: Record<string, string> = {
  bg_command_done: "后台命令已完成，继续执行",
  subsession_question: "子会话有新提问，继续处理",
  // plan-20261022-release-ci：派出去的子会话全部结束 → 叫醒主代理汇总
  subsession_result: "子会话已全部结束，继续汇总",
  main_reply: "主会话已答复，继续执行",
};

/** plan-20261022-subagent-dispatch-fail：这次 spawn_subagent 的结果是否表示「派发失败」。
 *
 *  背景：子代理卡片的**存在**由工具调用消息决定（调用先落库、再执行），而被后端拒绝的派发
 *  不会产生任何子代理记录。此前这类卡片匹配不到 meta 就兜底成「执行中」，且沿用主代理的
 *  sender_id 当 agentId——点击后打开一个空面板，看起来像「并发上限没生效」。
 *  成功派发返回 "Subagent #N dispatched…" / "Exploration subagent #N finished…"，
 *  失败一律以 "Error:" 开头。 */
function subagentDispatchError(result?: Extract<TurnItem, { kind: "subagent" }>["result"]): string | null {
  if (!result) return null;
  const rc = (result.content ?? {}) as Record<string, unknown>;
  const output = typeof rc.output === "string" ? rc.output : "";
  const firstLine = output.trim().split("\n")[0]?.trim() ?? "";
  const errText = typeof rc.error === "string" ? rc.error.trim() : "";
  // 历史消息里 ok 恒为 true（旧后端缺陷），因此同时保留文本前缀判定
  const failed = rc.ok === false || /^Error[：:]/i.test(firstLine);
  if (!failed) return null;
  return (firstLine || errText || "派发失败").replace(/^Error[：:]\s*/i, "").slice(0, 200);
}

/** plan-282-1421：turn 的「已结束」状态集合——AI 操作行必须在本轮进入这些状态后才显示。 */
const TERMINAL_TURN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

/** 「已工作 X 分 X 秒」计时条与工作过程折叠切换（对齐图 8）。
 *
 * v36 修复（用户反馈）：flow="subagent"（右面板）时起止时间改取 subagentMeta
 * （与面板头部「用时」同源）。此前固定查主会话 `turns`，而右面板的 turnId 是子代理
 * 消息的 turn_id：切会话/刷新/主会话列表未覆盖该 id 时 `turn` 为空 → 整条 return null，
 * 计时条消失且过程区再无折叠入口。现在无时间数据也不再整条消失（退化为「工作过程」
 * 文案），保证折叠入口始终可点。 */
function WorkTimer({
  turnIds,
  agentId,
  flow = "main",
  isRunning,
  endFloorMs = 0,
  canCollapse,
  collapsed,
  onToggleCollapsed,
}: {
  /** 整轮的 turn id（含并入的续跑轮）：计时从最早开始算起，到最晚完成为止 */
  turnIds: readonly number[];
  agentId?: number;
  flow?: "main" | "subagent";
  /** 整轮是否仍在进行（含主代理已收工、后台工作流 / 子代理仍在跑）：进行中计时走动、箭头隐藏 */
  isRunning: boolean;
  /** plan-20261014-actions-wait：整轮含后台程序时的终点下限（毫秒）——已结束时终点取「最晚完成轮」与它较晚者。
   *  工作流在后台跑，主代理那一轮早已结束；用户中途停止工作流、之后也没有唤醒轮时，只取最晚完成轮会让用时
   *  从走动中的数字倒退回主代理那一轮的时长。0 = 无。 */
  endFloorMs?: number;
  /** 本轮结构上可折叠（有过程且有最终汇报）：据此预留箭头槽位，运行中也占位、不显示 */
  canCollapse?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}) {
  // plan-20261014-fix4：运行中不可折叠——箭头槽位保留（隐藏），完成后淡入，计时条宽度不跳动
  const toggleable = Boolean(canCollapse) && !isRunning;
  const subagentFlow = flow === "subagent";
  const fallbackEnd = useRef(Date.now());
  // plan-75-334 阶段1：只订阅**起止时间 primitive**。此前返回整个 turn / subagentMeta 对象，
  // turns 列表或 meta 上任何字段变化都会让每个可见计时条重渲染；primitive 只在起止时间
  // 真正变化时才触发更新，共享秒级 ticker 的行为不变。
  const subStart = useFlowValue((s) =>
    subagentFlow && agentId != null ? s.subagentMeta[agentId]?.startedAt ?? null : null
  );
  const subEnd = useFlowValue((s) =>
    subagentFlow && agentId != null ? s.subagentMeta[agentId]?.endedAt ?? null : null
  );
  // 整轮起止（plan-282-1530）：起点取最早开始，终点取最晚完成——续跑轮并入后计时不因唤醒而重置
  const turnStart = useFlowValue((s) => {
    if (subagentFlow) return null;
    let best: string | null = null;
    let bestMs = Infinity;
    for (const id of turnIds) {
      const raw = getTurnById(s.turns, id)?.started_at;
      const ms = raw ? parseUtc(raw) : 0;
      if (ms > 0 && ms < bestMs) { best = raw ?? null; bestMs = ms; }
    }
    return best;
  });
  const turnEnd = useFlowValue((s) => {
    if (subagentFlow) return null;
    let best: string | null = null;
    let bestMs = 0;
    for (const id of turnIds) {
      const raw = getTurnById(s.turns, id)?.completed_at;
      const ms = raw ? parseUtc(raw) : 0;
      if (ms > bestMs) { best = raw ?? null; bestMs = ms; }
    }
    return best;
  });
  // S8c：改用共享秒级 ticker（原先每处各自 setInterval，运行期多处独立唤醒 + 各自重渲染）。
  useRunningTicker(isRunning);

  // 起止时间：子代理面板取 meta（事件 + REST 回填），主会话取 turn 行
  const startRaw = subagentFlow ? subStart : turnStart;
  const endRaw = subagentFlow ? subEnd : turnEnd;
  const start = startRaw ? parseUtc(startRaw) : 0;

  let label = "";
  if (start > 0) {
    let end = isRunning ? Date.now() : Math.max(fallbackEnd.current, endFloorMs);
    if (!isRunning && endRaw) {
      const completed = parseUtc(endRaw);
      if (completed > 0) end = Math.max(completed, endFloorMs);
    }
    label = workDuration(end - start, false, true);
  }

  // 既无时间数据又不可折叠时：主消息流维持旧行为（不渲染，避免乐观发送期闪现徒条）；
  // 子代理面板的条是唯一折叠入口——只要可折叠就继续渲染（无秒数时展示「工作过程」）。
  if (!label && !canCollapse) return null;
  if(nativeActions)return <TimePort view={{duration:label,canCollapse:!!canCollapse,enabled:toggleable,
    collapsed:!!collapsed,change:onToggleCollapsed}}/>;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!toggleable || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    onToggleCollapsed?.();
  };

  // plan-20261213-2：有过程可回看时明确标识折叠入口，时长是辅助信息。
  return (
    <div className="turn-worktime-bar">
      <Tooltip content={collapsed ? "展开工作过程" : "折叠工作过程"} disabled={!toggleable}>
        <div
          className={`turn-worktime${toggleable ? " clickable" : ""}`}
          onClick={toggleable ? onToggleCollapsed : undefined}
          onKeyDown={onKeyDown}
          role={toggleable ? "button" : undefined}
          tabIndex={toggleable ? 0 : undefined}
          aria-expanded={toggleable ? !collapsed : undefined}
        >
          <IconClock size={15} />
          {canCollapse && <span className="turn-worktime-label">工作过程</span>}
          {label && <span>{canCollapse ? "· " : "用时 "}{label}</span>}
          {canCollapse && (
            <span className={`turn-worktime-arrow${toggleable ? "" : " is-hidden"}`} aria-hidden>
              <IconArrowToggle open={!collapsed} size={12} />
            </span>
          )}
        </div>
      </Tooltip>
    </div>
  );
}

export { EMPTY_SEGMENTS, TERMINAL_TURN_STATUSES, WAKEUP_DIVIDER_TEXT, WorkTimer, subagentDispatchError };

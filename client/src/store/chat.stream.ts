import { isBusy } from "../perf/bus";
import { chatRuntime } from "./chat.runtime";
import { type ChatState } from "./chat.contracts";

/**
 * 性能优化（rAF 批量合并）：token.delta / thinking.delta 高频到达时，
 * 先累积到模块级 pending 缓冲，每帧仅一次 set() 合并进 store，
 * 将"每 token 一次全量渲染"降为"每帧一次"，大幅减少 React 重渲染次数。
 */


/** plan-334-1661 S2：运行中工具的实时输出增量（call_key -> 文本）。
 *  原先每个 chunk 直接 set()，高频输出时每 chunk 一次 React 提交；现并入同一帧合流。 */

// v19: agentId -> threadId（子代理流式内容分桶到 subagentStreams/subagentThinking）



/* plan-549-2281 复盘：此处曾有 `_replayGuardUntil = Date.now() + 1000`——
 * 切回会话后 1 秒内**所有** delta 都丢掉，本意是躲开 sync 补发的重放增量。
 * 但它按时间窗一刀切，把同窗口内新到达的真实 token/thinking 也一起丢了：
 * 用户切回正在输出的会话，文字会先停一秒再整段跳出。
 * 现在改由 `WsClient` 给补发批次逐条打 `replay` 标记（见 api/ws.ts），
 * 这里只丢标记为 replay 的增量，判定与时间无关，实时增量一律放行。 */

function _clearPendingDeltas() {
  chatRuntime._pendingToken = {};
  chatRuntime._pendingThinking = {};
  chatRuntime._pendingThread = {};
  chatRuntime._pendingToolOutput = {};
  chatRuntime._streamDoneText = {};
}

/** plan-334-1661 S2：是否还有待 flush 的增量——高负载降级期据此决定是否继续排 rAF，避免空转。 */
function _hasPendingDelta(): boolean {
  return Object.keys(chatRuntime._pendingToken).length > 0
    || Object.keys(chatRuntime._pendingThinking).length > 0
    || Object.keys(chatRuntime._pendingToolOutput).length > 0;
}

/** 主代理 ID 和线程 ID 来自不同的表，不能把同号的两路合并。
 * 主会话保留原有的数字文本键；线程独立分桶，临时快照沿用相同的键。 */
export function streamSlot(agent: number, thread: number | null) {
  return thread == null ? String(agent) : "thread:" + thread;
}

/** 到达正文/思考的终帧时只消耗相同通道。另一类可能已开始写入下一批。 */
function _clearPendingFor(agentId: number, channel: "thinking" | "token", thread: number | null) {
  const slot = streamSlot(agentId, thread);
  if (channel === "thinking") delete chatRuntime._pendingThinking[slot];
  else delete chatRuntime._pendingToken[slot];
  if (!chatRuntime._pendingThinking[slot] && !chatRuntime._pendingToken[slot]) {
    delete chatRuntime._pendingThread[slot];
  }
}

/** 消息落库后允许同一轮的下一段继续流式。 */
function _clearStreamDoneFor(agent: number, channel?: "thinking" | "token", thread: number | null = null) {
  // 兼容回放/重置入口：不传通道时重置两路，落库时只重置本路。
  const slot = streamSlot(agent, thread);
  if (channel !== "thinking") delete chatRuntime._streamDoneText[`token:${slot}`];
  if (channel !== "token") delete chatRuntime._streamDoneText[`thinking:${slot}`];
}

/** 几何运动期判据：统一走 PerfBus（plan-329-1647 S3）。
 *  三个来源——主进程窗口运动（拖窗口 / 最大化补间 / 边缘 resize）、分隔条拖拽、
 *  面板折叠过渡——在 bus 里合并为单一 `isBusy()`，口径与 MessageFlow / TerminalPanel /
 *  ComposerCore / StreamingText 完全一致（此前这几处各读各的 DOM，且多数不认
 *  `panel-animating`）。
 *
 *  为何要门控 flush（问题2「深度前端性能优化」的核心矛盾）：几何变化的每一帧都要
 *  整树重排+绘制，而流式 flush 每帧一次 setState 会触发 markdown 重解析与虚拟列表
 *  重测——两者抢同一份帧预算，叠加时直接吃穿 16ms，表现为"任务执行期间切全屏/
 *  拖面板宽度时鼠标卡顿抖动"。运动期（通常 1~2 秒）暂停 flush，pending 在模块级
 *  继续累积，静止后的下一帧一次性追平：文字最多晚到几十毫秒，换来操作全程跟手。 */
function _geometryBusy(): boolean {
  try { return isBusy(); } catch { return false; }
}

/** S10b（plan-329-1647）：flush 高负载分级。
 *  流式高峰时每帧一次 setState 会与几何动画 / 消息流渲染抢帧预算；当上一次 flush 的
 *  同步耗时超过预算（FLUSH_COST_BUDGET_MS）时，把后续 flush 间隔放宽到约 30fps
 *  （HIGH_LOAD_GAP_MS），保持 HIGH_LOAD_HOLD_MS 后自动恢复逐帧；期间若 pending 已清空
 *  则立即停表，不做 rAF 空转。几何运动期的"完全暂停 + 结束追平"语义不变（见 _geometryBusy）。 */


const FLUSH_COST_BUDGET_MS = 6;

const HIGH_LOAD_GAP_MS = 33;

const HIGH_LOAD_HOLD_MS = 600;

/** 几何运动期间复查 flush 条件的间隔（毫秒） */
const GEOMETRY_POLL_MS = 100;

function _scheduleDeltaFlush() {
  if (chatRuntime._flushScheduled) return;
  chatRuntime._flushScheduled = true;
  const tick = () => {
    if (_geometryBusy()) {
      // 运动期间不做每帧 rAF 空转：pending 留在模块缓冲，每 GEOMETRY_POLL_MS 复查一次。
      // 此前只靠 pointerup / 面板结束事件唤醒：事件被吞或顺序错开时，流式文本会一直留在缓冲里，
      // 直到下一次指针移动才显示（表现为「消息刷新不及时」）。轮询不依赖事件，最多滞后一个周期。
      window.setTimeout(() => requestAnimationFrame(tick), GEOMETRY_POLL_MS);
      return;
    }
    // S10b：高负载降级期降低 flush 频率（逐帧 → 约 30fps）；无待 flush 内容时停表。
    const nowTs = performance.now();
    if (nowTs < chatRuntime._highLoadUntil && nowTs - chatRuntime._lastFlushAt < HIGH_LOAD_GAP_MS) {
      if (_hasPendingDelta()) {
        requestAnimationFrame(tick);
      } else {
        chatRuntime._flushScheduled = false;
      }
      return;
    }
    chatRuntime._flushScheduled = false;
    const tok = chatRuntime._pendingToken;
    const thk = chatRuntime._pendingThinking;
    const thr = chatRuntime._pendingThread;
    const tpo = chatRuntime._pendingToolOutput;
    chatRuntime._pendingToken = {};
    chatRuntime._pendingThinking = {};
    chatRuntime._pendingThread = {};
    chatRuntime._pendingToolOutput = {};
    const tokKeys = Object.keys(tok);
    const thkKeys = Object.keys(thk);
    const tpoKeys = Object.keys(tpo);
    if (tokKeys.length === 0 && thkKeys.length === 0 && tpoKeys.length === 0) return;
    const t0 = performance.now();
    chatRuntime.current().setState((s) => {
      const next: Partial<ChatState> = {};
      // plan-334-1661 S2：运行中工具的实时输出与 token/thinking 共用同一次提交
      if (tpoKeys.length > 0) {
        const runningOutput = { ...s.runningToolOutput };
        for (const k of tpoKeys) runningOutput[k] = (runningOutput[k] || "") + tpo[k];
        next.runningToolOutput = runningOutput;
      }
      // v19: 子代理（thread_id != null）流式内容进独立桶，主消息流不混入
      if (tokKeys.length > 0) {
        const streaming = { ...s.streamingBuffers };
        const subStreams = { ...s.subagentStreams };
        for (const key of tokKeys) {
          const tid = thr[key];
          if (tid != null) subStreams[tid] = (subStreams[tid] || "") + tok[key];
          else {
            const agent = Number(key);
            streaming[agent] = (streaming[agent] || "") + tok[key];
          }
        }
        next.streamingBuffers = streaming;
        next.subagentStreams = subStreams;
      }
      if (thkKeys.length > 0) {
        const thinking = { ...s.thinkingBuffers };
        const subThinking = { ...s.subagentThinking };
        for (const key of thkKeys) {
          const tid = thr[key];
          if (tid != null) subThinking[tid] = (subThinking[tid] || "") + thk[key];
          else {
            const agent = Number(key);
            thinking[agent] = (thinking[agent] || "") + thk[key];
          }
        }
        next.thinkingBuffers = thinking;
        next.subagentThinking = subThinking;
      }
      return next;
    });
    chatRuntime._lastFlushAt = performance.now();
    if (chatRuntime._lastFlushAt - t0 > FLUSH_COST_BUDGET_MS) chatRuntime._highLoadUntil = chatRuntime._lastFlushAt + HIGH_LOAD_HOLD_MS;
  };
  requestAnimationFrame(tick);
}

export { _clearPendingDeltas, _clearPendingFor, _clearStreamDoneFor, _scheduleDeltaFlush };

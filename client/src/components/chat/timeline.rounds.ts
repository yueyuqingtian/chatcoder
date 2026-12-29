import { normalizeToolName } from "./toolLabels";
import type { MessageOut } from "../../api/client";
import { MsgType } from "@chatcoder/shared";
import {
    WRITE_TOOLS, buildLeaf, firstIdOf, isContinuationTurn, isWriteLeaf, leadingUserIndex, leafPathOf, sameRefs,
    type TimelineEntry, type ToolLeaf, type ToolNode, type TurnEntry, type TurnItem, type WorkflowNodeCard,
  } from "./timeline.shared";

/** 工作流节点子代理的落位（plan-20261013-wf-order）。
 *
 *  节点子代理不经 spawn_subagent 工具调用，消息流里没有它的消息。它的创建时刻记为派发时刻
 *  spawnMessageId（线程首条消息的 id）：派发前的主线程消息都已落库（见 _spawn 的 flush 屏障），
 *  其 id 均小于它，派发后产生的消息 id 均大于它。因此：
 *  ① 有派发时刻：挂到派发前最后一个条目之后，即按消息 id 定位的创建位置（首条用户消息不作锚点）；
 *  ② 无派发时刻（旧数据）：挂到同轮、同程序工作流卡之后，同轮优先，否则取该程序在本轮的最后一张卡；
 *  ③ 都找不到的原样放入 unplaced，由调用方兜底。
 *  同一锚点下按子代理创建序（agentId 升序）排列。attached 以 items 下标为键。 */
export function placeWorkflowNodeCards<T extends WorkflowNodeCard>(
  items: readonly TurnItem[],
  cards: readonly T[],
): { attached: Map<number, T[]>; unplaced: T[] } {
  const attached = new Map<number, T[]>(), unplaced: T[] = [];
  if (!cards.length) return { attached, unplaced };

  // plan-20261216：多数轮没有派发时间或仅一个节点。节点多时一次收集编号，
  // 再用「编号上界 + 最大原始下标」定位；编号重复和晚到回填都不能改变画面顺序。
  const firstUser = leadingUserIndex(items);
  const indexed = cards.length > 3 && cards.some(card => card.spawnMessageId != null);
  const anchors: {id:number; index:number}[] = [];
  const programs = new Map<number, { last:number; turns:Map<number | null, number> }>();
  let ordered = true;
  items.forEach((item, index) => {
    if (indexed && index !== firstUser) {
      const id = firstIdOf(item);
      if (id != null && !Number.isNaN(id)) {
        if (anchors.length && id < anchors[anchors.length - 1].id) ordered = false;
        anchors.push({id, index});
      }
    }
    if (item.kind !== "workflow") return;
    let info = programs.get(item.programId);
    if (!info) {
      info = {last:index, turns:new Map()};
      programs.set(item.programId, info);
    }
    info.last = index;
    info.turns.set(item.turnId, index);
  });
  if (!ordered) {
    anchors.sort((a,b) => a.id - b.id);
    for (let i = 1; i < anchors.length; i++)
      anchors[i].index = Math.max(anchors[i].index, anchors[i-1].index);
  }
  function atTime(spawn:number):number | undefined {
    if (!indexed) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (i === firstUser) continue;
        const id = firstIdOf(items[i]);
        if (id != null && id <= spawn) return i;
      }
      return;
    }
    let left = 0, right = anchors.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (anchors[mid].id <= spawn) left = mid + 1;
      else right = mid;
    }
    return left ? anchors[left - 1].index : undefined;
  }
  for (const card of [...cards].sort((a,b) => a.agentId - b.agentId)) {
    const index = card.spawnMessageId != null ? atTime(card.spawnMessageId) : undefined;
    const program = card.programId != null ? programs.get(card.programId) : undefined;
    const target = index ?? program?.turns.get(card.turnId ?? null) ?? program?.last;
    if (target === undefined) unplaced.push(card);
    else {
      const list = attached.get(target) ?? [];
      list.push(card);
      attached.set(target, list);
    }
  }
  return { attached, unplaced };
}

/** 把续跑轮并入紧邻的前一个 AI 轮，使「一轮」只有一个「已工作」计时条与一排操作按钮（plan-282-1530 阶段 D）。
 *
 *  基底 = 带 turnId 的非续跑 turn 条目；其后紧邻的续跑轮依次并入，直到遇到用户气泡、独立消息或新的基底。
 *  无基底的续跑轮原样保留。返回新数组；未参与合并的条目保持原引用。
 *  合并结果按「基底引用 + 各续跑轮引用」缓存：流式更新只动尾部一轮时，其余合并轮的引用不变，下游 memo 继续命中。 */
export function createRoundMerger(): (entries: TimelineEntry[]) => TimelineEntry[] {
  const cache = new WeakMap<TurnEntry, { parts: TurnEntry[]; merged: TurnEntry }>();

  const mergedOf = (parts: TurnEntry[]): TurnEntry => {
    const base = parts[0];
    const hit = cache.get(base);
    if (hit && sameRefs(hit.parts, parts)) return hit.merged;
    const merged: TurnEntry = {
      kind: "turn",
      turnId: base.turnId,
      turnIds: parts.map((p) => p.turnId as number),
      items: parts.flatMap((p) => p.items),
    };
    cache.set(base, { parts, merged });
    return merged;
  };

  return (entries) => {
    const out: TimelineEntry[] = [];
    let group: TurnEntry[] | null = null;
    for (const e of entries) {
      if (group && isContinuationTurn(e)) {
        group.push(e);
        continue;
      }
      if (group) {
        out.push(group.length === 1 ? group[0] : mergedOf(group));
        group = null;
      }
      if (e.kind === "turn" && e.turnId != null && !isContinuationTurn(e)) group = [e];
      else out.push(e);
    }
    if (group) out.push(group.length === 1 ? group[0] : mergedOf(group));
    return out;
  };
}

/** 从一组消息里收集「实际写过的文件」（去重、正斜杠）。
 *
 *  plan-20261116-subagent-live-stats：子代理面板头部的「变更文件数」在运行期用它实时统计——
 *  后端的 files_touched 只在子代理收尾解析汇报文本时才回填，运行期恒为 0，
 *  用户只能等子代理跑完才看到数字（反馈「跑完才显示」）。这里直接看线程消息里的
 *  写盘工具调用与工具结果携带的 change_stat，随消息流实时增长。
 *  失败的写盘不算（同 call_key 的结果 ok=false），避免把没落盘的调用计进去。 */
export function changedFilesOf(messages: MessageOut[]): string[] {
  const norm = (v: unknown) => (typeof v === "string" && v ? v.replace(/\\/g, "/") : "");
  const failed = new Set<string>();
  for (const m of messages) {
    if (m.msg_type !== MsgType.ToolResult) continue;
    const c = (m.content ?? {}) as Record<string, unknown>;
    if (c.ok === false && c.call_key != null) failed.add(String(c.call_key));
  }
  const out = new Set<string>();
  for (const m of messages) {
    const c = (m.content ?? {}) as Record<string, unknown>;
    // 工具结果里的 change_stat：覆盖 terminal_exec 这类「伪装写盘」的路径
    if (m.msg_type === MsgType.ToolResult) {
      const stat = c.change_stat as { path?: unknown } | undefined;
      const p = norm(stat?.path);
      if (p) out.add(p);
      continue;
    }
    if (m.msg_type !== MsgType.ToolCall) continue;
    if (c.call_key != null && failed.has(String(c.call_key))) continue;
    const tool = normalizeToolName(String(c.tool ?? ""));
    if (!WRITE_TOOLS.has(tool)) continue;
    const args = (c.args && typeof c.args === "object" ? c.args : {}) as Record<string, unknown>;
    const direct = norm(args.path) || norm(args.file_path) || norm(args.filepath);
    if (direct) {
      out.add(direct);
      continue;
    }
    // multi_file_edit：一次调用改多个文件，逐个计入
    const edits = args.edits;
    if (Array.isArray(edits)) {
      for (const e of edits) {
        if (!e || typeof e !== "object") continue;
        const rec = e as Record<string, unknown>;
        const p = norm(rec.path) || norm(rec.file_path) || norm(rec.filepath);
        if (p) out.add(p);
      }
    }
  }
  return [...out];
}

/** 将某 turn 的工具调用/结果消息聚合成 ToolNode[]。
 *  v19 聚类规则（用户要求）：
 *  - 写操作独占一行；紧邻且同 path 的连续写合并为 write-merged（+N -M 累加）；
 *  - 连续非写操作 ≥2 合并为 action-cluster（运行中动词滚动，完成后摘要可展开）；
 *  - 单个非写操作退化为 leaf。 */
function buildToolTree(calls: MessageOut[], resultsByKey: Map<string, MessageOut>): ToolNode[] {
  return clusterToolLeaves(calls.map((c) => buildLeaf(c, resultsByKey.get(String((c.content as Record<string, unknown>).call_key ?? c.id)))));
}

/** plan-20261213-collab-parity：两种会话共用聚合边界，避免把协作调用伪造为常规消息。 */
export function clusterToolLeaves(calls: readonly ToolLeaf[]): ToolNode[] {
  const nodes: ToolNode[] = [];
  let i = 0;
  while (i < calls.length) {
    const first = calls[i];
    // v25: 工具伪装写盘（terminal_exec 等带 change_stat）同样按写操作独占一行
    if (isWriteLeaf(first)) {
      // 紧邻同文件连续写合并
      const path = leafPathOf(first);
      let j = i + 1;
      if (path) {
        while (j < calls.length) {
          const lj = calls[j];
          if (!isWriteLeaf(lj) || leafPathOf(lj) !== path) break;
          j++;
        }
      }
      const leaves = calls.slice(i, j);
      if (leaves.length >= 2) nodes.push({ kind: "write-merged", leaves });
      else nodes.push({ kind: "leaf", leaf: leaves[0] });
      i = j;
    } else {
      // 收集连续非写操作
      let j = i + 1;
      while (j < calls.length) {
        const lj = calls[j];
        if (isWriteLeaf(lj)) break;
        j++;
      }
      const leaves = calls.slice(i, j);
      if (leaves.length >= 2) nodes.push({ kind: "action-cluster", leaves });
      else nodes.push({ kind: "leaf", leaf: leaves[0] });
      i = j;
    }
  }
  return nodes;
}

export { buildToolTree };

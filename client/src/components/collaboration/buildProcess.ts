import { chunkProcessIndices, type ProcessItem } from "../chat/timeline";
import type { Job } from "./model";
import { operationTree } from "./operations";
import type { FlowItem } from "./jobFlow";

/** plan-20261213-shared-flow → plan-20261213-collab-v2：
 *  给常规算法提供所需的真实条目；使用按类型计数的稳定锚点，避免执行计划或思考插入时键漂移重置折叠态。 */
export function buildProcess(
  steps: Extract<FlowItem, { kind: "process" }>["steps"],
  job: Job, round: number, root: string, segment: number,
) {
  const jobScope = job.job_id ? `${job.agent}:${job.job_id}` : job.agent;
  const prefix = "collab:" + round + ":" + jobScope + ":segment:" + segment;
  const tools = new Map<number, ReturnType<typeof operationTree>>();
  let thinkOrdinal = 0;
  const items = steps.map((step, index): ProcessItem => {
    if (step.kind === "tools") {
      const tree = operationTree({ ...job, tools: step.tools }, round, root);
      tools.set(index, tree);
      return { kind: "tools", nodes: tree.nodes };
    }
    if (step.kind === "thinking" && (step.active || step.text.trim())) {
      return { kind: "thinking", expandKey: prefix + ":think:" + thinkOrdinal++ };
    }
    // 用量提示不是正文，执行计划也不能折进工具列表。
    return { kind: "boundary" };
  });
  const chunks = chunkProcessIndices(items, items.map((_, i) => i));
  return { items, tools, prefix, chunks };
}

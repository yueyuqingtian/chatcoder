/**
 * 消息时间线聚合（v4 全量重写）：将扁平消息列表重建为 TurnGroup 结构。
 *
 * 核心规则：
 * - 按 turn_id 分组；turn 出现顺序由该组首条消息在输入数组中的位置决定（非 turn_id 数值大小）
 *   —— 这修复了"AI 回复显示在用户消息上方"的顺序 bug（§9.1）
 * - turn 内：消息严格按落库时间序（id 升序）渲染——正常 turn 用户消息天然在开头；
 *   任务执行中注入（排队发送）的用户消息落在实际发送位置，不再强制提升到 turn 顶部
 * - 相邻 tool_call/tool_result 合并为 tool-cluster；AI 文字切段时新开 cluster
 * - tool_tree 中同工具连续 ≥2 次聚为 group 节点
 * - 思考内容（thinking）不进入主消息流文本，由 ThinkingBlock 独立消费
 */
export {
    type ToolLeaf, type ToolNode, WRITE_TOOLS, isWriteLeaf, SEARCH_TOOLS, RUN_TOOLS, type TurnItem,
    type TimelineEntry, SYSTEM_CONTINUATION_KINDS, isOutsideProcess, type FlowSegment, splitFlowSegments,
    type WorkflowNodeCard, subagentIdOf, matchSubagentDispatches, firstIdOf, leadingUserIndex,
    isOrphanContinuation, tailRoundIndex, msgText, lastPersistedText, isShotCall, leafPathOf, pruneModelDividers,
    type ProcessItem, isInlineProcessItem, flattenClusterNodes, countProcessSteps, type ProcessChunk,
    chunkProcessIndices,
  } from "./timeline.shared";
export { placeWorkflowNodeCards, createRoundMerger, changedFilesOf, clusterToolLeaves } from "./timeline.rounds";
export { buildTimeline, createTimelineBuilder, createVisibleTimelineBuilder } from "./timeline.builder";
export { type UserMessagePreview, userMessagePreview, turnPreview, getTurnById } from "./timeline.preview";

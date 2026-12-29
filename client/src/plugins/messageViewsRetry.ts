/** plan-20261216：仅在用户明确要求重试后加载。不能重新导出原门面的静态依赖：
 * Rollup 会把部分导出并入已失败的门面，导致备用入口也指回那个被 Chromium 缓存的错误。 */
export async function recover(): Promise<typeof import("./messageViews")> {
  const [flow, thought, tools, agent, plan, compact] = await Promise.all([
    import("../components/chat/MessageFlow"),
    import("../components/chat/ThinkingBlock"),
    import("../components/chat/ToolTree"),
    import("../components/chat/SubagentCard"),
    import("../components/chat/PlanCard"),
    import("../components/chat/CompactCard"),
  ]);
  return {
    MessageFlow: flow.MessageFlow, ThinkingBlock: thought.ThinkingBlock, ToolTree: tools.ToolTree,
    SubagentCard: agent.SubagentCard, PlanCard: plan.PlanCard, CompactCard: compact.CompactCard,
  };
}

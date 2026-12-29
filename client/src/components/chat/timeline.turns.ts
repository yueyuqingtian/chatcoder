import { normalizeToolName } from "./toolLabels";
import type { MessageOut } from "../../api/client";
import { MsgType, SenderType } from "@chatcoder/shared";
import { SUBAGENT_QUESTION_TOOL, SUBAGENT_REPORT_TOOL, SUBAGENT_COMPLETION_TOOL } from "../../utils/subsessionQuestion";
import {
    BG_NOTICE_KINDS, SUGGESTION_TOOLS, bgNoticeItem, buildLeaf, isInteractiveUiTool, isShotCall,
    isSubagentCompletion, isSubagentQuestion, isSubagentReport, isSubsessionNotice, isSubsessionQuestion,
    mailboxKindOf, msgText, subagentNoticeItem, subsessionNoticeItem, subsessionQuestionItem, type TurnItem,
    userItemOf, workflowProgramsOf,
  } from "./timeline.shared";
import { buildToolTree } from "./timeline.rounds";

/** turn 内消息归类：严格按消息时间序；相邻 tool_call 合并 cluster；系统消息 → divider。 */
function buildTurnItems(msgs: MessageOut[]): TurnItem[] {
  // §3.3: 相邻 tool_call 合并为 tool-cluster，AI 文字切段时新开 cluster
  const items: TurnItem[] = [];
  const pendingTools: MessageOut[] = [];
  const resultsByKey = new Map<string, MessageOut>();
  // plan-20261022-subagent-dispatch-fail：子代理调用结果单独索引——它不进 ToolTree，
  // 但卡片要靠它区分「真的在跑」与「派发已被后端拒绝」。
  const spawnResultsByKey = new Map<string, MessageOut>();
  // plan-interactive-ui：present_ui 的结果单独索引（不进 ToolTree），按 call_key 关联到交互卡片
  const interactiveUiResultsByKey = new Map<string, MessageOut>();
  // plan-20261021-subq-row：工具结果先整体索引一遍，再按时间序归类。
  // 子会话提问 / 后台命令通知等系统消息会落在某个长命令的「调用」与「结果」之间（提问打断前台命令时，
  // 结果要等命令转后台之后才写入）。遇到它们要先 flush 待处理的调用；若结果边走边收，
  // flush 时这条调用还没有结果，叶子就此定格为「运行中」，结果之后到达也不会再回头更新——任务结束了仍转圈。
  for (const m of msgs) {
    if (m.msg_type !== MsgType.ToolResult) continue;
    const rc = m.content as Record<string, unknown>;
    const rawTool = String(rc.tool ?? "");
    const tool = normalizeToolName(rawTool);
    // 子代理结果由 SubagentCard 展示、不进 ToolTree；卡片用它区分「在跑」与「派发被拒」。
    // plan-568-2333：resume_subagent 的结果同样单独索引——续跑也要按时间线入条。
    if (tool === "spawn_subagent" || tool === "resume_subagent") {
      spawnResultsByKey.set(String(rc.call_key ?? ""), m);
      continue;
    }
    if (isInteractiveUiTool(rawTool)) {
      interactiveUiResultsByKey.set(String(rc.call_key ?? ""), m);
      continue;
    }
    // 与下方归类口径一致：建议工具不进时间线
    if (SUGGESTION_TOOLS.has(tool)) continue;
    resultsByKey.set(String(rc.call_key ?? ""), m);
  }
  // 同一轮内同一程序只出一张卡：plan 与 start 常被助手文字隔开，分属两次 flush
  const cardedPrograms = new Set<number>();
  // 本段消息所属轮（工作流卡记下它，节点子代理卡据此挂靠到同轮的卡）
  const turnId = msgs[0]?.turn_id ?? null;

  // 一段连续工具调用 → 一个 tools item（cluster）+ 其中涉及的工作流卡
  const pushCluster = (calls: MessageOut[]) => {
    if (calls.length === 0) return;
    const nodes = buildToolTree(calls, resultsByKey);
    // 簇的创建位置取其首条调用消息（工作流卡与节点子代理卡的定位依据，见 firstIdOf）
    const firstId = Number(calls[0].id);
    items.push({ kind: "tools", nodes, firstId });
    for (const programId of workflowProgramsOf(calls, resultsByKey)) {
      if (cardedPrograms.has(programId)) continue;
      cardedPrograms.add(programId);
      items.push({ kind: "workflow", programId, turnId, firstId });
    }
  };

  // flush 待处理工具调用。plan-20261015-browser-agent：截图类调用之后断开工具簇并插入截图卡——
  // 截图卡固定在该次调用的时间线位置，随所在的「工作过程」一起折叠
  const flushTools = () => {
    if (pendingTools.length === 0) return;
    let start = 0;
    for (let i = 0; i < pendingTools.length; i++) {
      const call = pendingTools[i];
      const result = resultsByKey.get(String((call.content as Record<string, unknown>).call_key ?? call.id));
      if (!isShotCall(call, result)) continue;
      pushCluster(pendingTools.slice(start, i + 1));
      items.push({ kind: "shot", leaf: buildLeaf(call, result), firstId: Number(call.id) });
      start = i + 1;
    }
    pushCluster(pendingTools.slice(start));
    pendingTools.length = 0;
  };

  // §3.3 (plan-548): 全部消息按时间序归类。用户消息不再强制提升到 turn 开头——
  // 正常 turn 其 id 最小天然在前；任务执行中排队注入的消息（id 更大）落在实际发送位置
  // plan-20261019-suggestion-flow：汇报之后调用建议工具，其调用行与调用后的思考都不进入时间线，
  // 汇报与建议卡连续展示；否则这行调用 + 思考会夹在两者之间，还把前面的汇报当成「过程」折叠。
  // 遇到下一条正文 / 用户消息等即恢复（调用后的思考只在紧随其后、正文之前被丢弃）。
  let afterSuggestion = false;
  for (const m of msgs) {
    if (m.sender_type === SenderType.User) {
      afterSuggestion = false;
      flushTools();
      // plan-671 / v39：目标续跑、子代理与工作流唤醒消息都是系统生成的，不渲染为用户气泡
      items.push(userItemOf(m));
      continue;
    }
    const c = m.content as Record<string, unknown>;
    // plan-20261103-fork：历史通知保留文本，不能解析出可操作的源会话入口。
    if (c.fork_history === true && m.sender_type === SenderType.System && m.msg_type === MsgType.Text) {
      flushTools();
      items.push({ kind: "text", msg: m });
      continue;
    }
    // plan-549-2281 复盘修复：子代理三类通知先于子会话分支判定（见 isSubagentQuestion
    // 处的说明——它们与子会话通知共用 content.subsession_report 回放标记）。
    if (isSubagentQuestion(c)) {
      flushTools();
      items.push(subagentNoticeItem(m, c, SUBAGENT_QUESTION_TOOL));
      continue;
    }
    if (m.sender_type === SenderType.System && isSubagentReport(c)) {
      flushTools();
      items.push(subagentNoticeItem(m, c, SUBAGENT_REPORT_TOOL));
      continue;
    }
    if (m.sender_type === SenderType.System && isSubagentCompletion(c)) {
      flushTools();
      items.push(subagentNoticeItem(m, c, SUBAGENT_COMPLETION_TOOL));
      continue;
    }
    // plan-474-2105：子会话治理的两类系统消息先于 System / Text 分支判定——它们带着
    // mailbox 标记但 msg_type 是 text，落到普通正文分支会显示成裸文本。
    // buildTimeline 的完整构建与增量构建都经 buildTurnItems，因此刷新前后判定一致。
    if (isSubsessionQuestion(c)) {
      flushTools();
      items.push(subsessionQuestionItem(m, c));
      continue;
    }
    if (m.sender_type === SenderType.System && isSubsessionNotice(c)) {
      flushTools();
      items.push(subsessionNoticeItem(m, c));
      continue;
    }
    if (BG_NOTICE_KINDS.has(mailboxKindOf(c))) {
      flushTools();
      items.push(bgNoticeItem(m, c));
      continue;
    }
    if ((m.msg_type === MsgType.ToolCall || m.msg_type === MsgType.ToolResult) && SUGGESTION_TOOLS.has(String(c.tool ?? ""))) {
      afterSuggestion = true;
      continue;
    }
    if (m.msg_type === MsgType.ToolCall) {
      afterSuggestion = false; // 建议工具之后又有别的工具调用：其后的思考属于正常过程
      // plan-568-2333：resume_subagent（续跑）与 spawn_subagent 一样，是「派发/续跑」这个
      // 动作本身的时间线锚点——后端在工具执行前就已落库 TOOL_CALL，位置精确。此前只认
      // spawn_subagent，续跑调用被当成普通工具节点混进 ToolTree，卡片只能走 TurnGroup 的
      // 未落位兜底槽位，表现为「子代理卡片始终停在消息流底部」。
      const rawTool = String(c.tool ?? "");
      const tool = normalizeToolName(rawTool);
      if (tool === "spawn_subagent" || tool === "resume_subagent") {
        // v22: spawn_subagent 工具调用独立作为时间线条目，按时间轴精准穿插在消息流中
        // （此前被当成普通工具节点混入 ToolTree，且 SubagentCard 全部堆在用户消息下方）
        flushTools();
        // plan-20261022-subagent-dispatch-fail：带上本次调用自己的工具结果，
        // 卡片据此判断派发是否已被后端拒绝（被拒时没有子代理记录可匹配）
        items.push({
          kind: "subagent", msg: m,
          result: spawnResultsByKey.get(String(c.call_key || m.id)),
        });
      } else if (isInteractiveUiTool(rawTool)) {
        // plan-interactive-ui：present_ui 独立渲染为消息流交互卡片（常显，不进入 ToolTree）
        flushTools();
        const callKey = String(c.call_key || m.id);
        items.push({
          kind: "interactive-ui",
          callKey,
          msg: m,
          result: interactiveUiResultsByKey.get(callKey),
          firstId: Number(m.id),
        });
      } else {
        pendingTools.push(m);
      }
    } else if (m.msg_type === MsgType.ToolResult) {
      // 结果已在循环前整体索引（见 resultsByKey 的说明），这里只需不把它当作任何时间线条目；
      // 子代理结果由 SubagentCard 自身展示，同样不进入 ToolTree
    } else if (m.msg_type === MsgType.Thinking || (m.msg_type === MsgType.Text && c.thinking === true)) {
      // v7: 兼容两种后端写法——agent_loop 写 MsgType.Thinking；
      // agent_runtime 的 _emit_thread(thinking=True) 写 MsgType.Text + content.thinking=true。
      // 否则思考内容会被当作正文展示在消息流中间，导致"思考块与消息/工具调用位置错乱"。
      if (afterSuggestion) continue;
      // plan-20261023-thinking-blank：纯空白思考不产出条目。
      // 历史库里有只含一个空格的 thinking 消息（旧版落库未按 strip 判断），
      // 它们会渲染成「思考过程」行、展开却一片空白；跳过即可让存量会话也恢复正常。
      // 这里不 flushTools：空白块消失后前后工具调用应继续聚成同一簇。
      if (!msgText(m.content).trim()) continue;
      flushTools();
      items.push({ kind: "thinking", msg: m });
    } else if (m.msg_type === MsgType.Summary) {
      flushTools();
      items.push({ kind: "summary", msg: m });
    } else if (m.msg_type === MsgType.Error) {
      flushTools();
      items.push({ kind: "error", msg: m });
    } else if (m.msg_type === MsgType.System) {
      // v2.2 (对齐 zcode 3.11): 系统消息（模型切换 divider 等）渲染为分割线
      flushTools();
      items.push({ kind: "divider", msg: m });
    } else if (m.msg_type === MsgType.Artifact) {
      // plan-548: 产物变更统一在输入框上方任务面板（TaskStatusPanel）展示，消息流不再渲染
      continue;
    } else if (m.msg_type === MsgType.Text) {
      afterSuggestion = false;
      // plan-20261023-thinking-blank：纯空白正文不产出条目。
      // 思考块空白同源：结束帧的空白占位曾直接当正文落库，渲染成一个看不到内容的空行。
      if (!msgText(m.content).trim()) continue;
      flushTools();
      items.push({ kind: "text", msg: m });
    } else if (m.msg_type === MsgType.Plan) {
      // plan-865: 计划预览/确认消息——时间线独立条目，按数据库位置渲染计划卡
      flushTools();
      items.push({ kind: "plan", msg: m });
    } else {
      flushTools();
      items.push({ kind: "text", msg: m });
    }
  }

  // 3. flush 剩余工具调用
  flushTools();

  return items;
}

export { buildTurnItems };

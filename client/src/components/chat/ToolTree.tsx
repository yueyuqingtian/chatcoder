import { ToolHeading,nativeTools } from "../../plugins/ToolHeading";
import { memo, useContext, useMemo } from "react";
import { ViewportBlock } from "../ui/ViewportBlock";
import { useRunningTicker } from "./useRunningTicker";
import type { ToolLeaf, ToolNode } from "./timeline";
import { SEARCH_TOOLS, RUN_TOOLS } from "./timeline";
import { useFlowGroupExpand } from "../../store/flowExpand";
import { splitFilePath } from "./FileBadge";
import { FileIcon } from "../iconkit/FileIcon";
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { ChatCollapse } from "./ChatCollapse";
import { SubsessionQuestionRow } from "./SubsessionQuestionRow";
import { SUBSESSION_NOTICE_TOOLS, SUBAGENT_NOTICE_TOOLS } from "../../utils/subsessionQuestion";
import { toolLabel } from "./toolLabels";
import { Tooltip } from "../ui/Tooltip";
import { IconChevronRight } from "../icons";
import {
    CLUSTER_TOOL, ChangeStat, ClusterGlyph, ToolFailure, ToolLiveContext, clusterVerb, countDiffLines, disclosureProps,
    interruptTagOf, leafFallbackDiff, leafPath, leafSummary,
  } from "./ToolTree.shared";
import { LeafRow } from "./ToolTree.leaf";

/** v19: 操作合并行（两次思考间的连续非写操作）：
 *  运行中——动词区每 1.2s 轮播最新操作（translateY 滚动动效）；
 *  完成后——「已执行 N 个操作（…）」摘要行，可展开查看全部明细。 */
const ActionClusterRow = memo(function ActionClusterRow({ leaves }: { leaves: ToolLeaf[] }) {
  const [expanded, setExpanded] = useFlowGroupExpand(`group:${leaves[0].callKey}`, leaves.map((l) => l.callKey));
  // 结果缺失只在本轮真在运行时才算执行中（历史消息缺结果不该亮扫光与轮播）
  const live = useContext(ToolLiveContext);
  const running = live && leaves.some((l) => l.ok === null);
  // plan-474-2105 组 C：转后台 / 让出等待不是失败，聚合行不要因此亮红叉
  const failed = leaves.some((l) => l.ok === false && !interruptTagOf(l));
  // 问题2: 轮播只在未执行完成的命令（ok===null）间切换，不再切到已完成命令
  const runningLeaves = leaves.filter((l) => l.ok === null);
  const rollingPool = runningLeaves.length > 0 ? runningLeaves : leaves;
  // 轮播索引：运行中循环展示最近若干条
  // S8c：轮播节拍改用共享秒级 ticker（原为各自 1200ms setInterval）。
  const tick = useRunningTicker(running&&runningLeaves.length>1);

  // plan-20261025-shell（需求 1）：「查阅 · 1 搜索, 2 文件」——两字动作词 + 间隔点 + 分类计数
  const summary = useMemo(() => {
    const search = leaves.filter((l) => SEARCH_TOOLS.has(l.tool)).length;
    const run = leaves.filter((l) => RUN_TOOLS.has(l.tool)).length;
    const read = leaves.filter((l) => ["fs_read", "read_file_range", "fs_list", "view_image", "read_attachment", "read_session_context", "outline"].includes(l.tool)).length;
    const web = leaves.filter((l) => l.tool.startsWith("browser_")).length;
    const other = leaves.length - search - run - read - web;
    const parts: string[] = [];
    if (web > 0) parts.push(`${web} 网页`);
    if (search > 0) parts.push(`${search} 搜索`);
    if (read > 0) parts.push(`${read} 文件`);
    if (run > 0) parts.push(`${run} 命令`);
    if (other > 0) parts.push(`${other} 调用`);
    return parts.join(", ") || `${leaves.length} 次调用`;
  }, [leaves]);
  const verb = useMemo(() => clusterVerb(leaves), [leaves]);

  const rolling = rollingPool[Math.min(tick % Math.max(1, rollingPool.length), rollingPool.length - 1)];
  const rollingPath = rolling ? leafPath(rolling) : null;
  const rollingText = rolling
    ? `${toolLabel(rolling.tool).verb} ${rollingPath ? splitFilePath(rollingPath).name : leafSummary(rolling)}`.trim()
    : "";

  return (
    <div className="tc-node tc-explore">
      {nativeTools?<ToolHeading kind="explore" tool={CLUSTER_TOOL[verb]??"cluster"} verb={running?rollingText||verb:verb}
        summary={running?undefined:summary} tick={tick} expanded={expanded} toggle={()=>setExpanded(!expanded)}
        expandable running={running} write={false} failed={!running&&failed}/>:
      <div className={"tc-row has-output tc-explore-row" + (expanded ? " expanded" : "")}
          data-tool-state={running ? "running" : failed ? "fail" : "done"} {...disclosureProps(expanded, setExpanded)}>
        <span className="tc-icon"><ClusterGlyph verb={verb} /></span>
        {running ? (
          <span className="tc-verb-roll" key={tick}>
            <span className="tc-verb text-shine">{rollingText || verb}</span>
          </span>
        ) : (
          <>
            <span className="tc-verb">{verb}</span>
            <span className="tc-sep" aria-hidden>·</span>
            <span className="tc-explore-summary">{summary}</span>
          </>
        )}
        {!running && failed && <ToolFailure />}
        <span className={"tc-chevron" + (expanded ? " open" : "")}><IconChevronRight size={12} /></span>
      </div>}
      <ChatCollapse open={expanded}>
        <div className="tc-explore-detail">
          <WindowedToolLeaves leaves={leaves} />
        </div>
      </ChatCollapse>
    </div>
  );
});

/** v19: 同文件连续写合并行：文件徽标 + 累加 +N -M（滚动动效），展开看每次写明细（各自内联 diff） */
const WriteMergedRow = memo(function WriteMergedRow({ leaves }: { leaves: ToolLeaf[] }) {
  const [expanded, setExpanded] = useFlowGroupExpand(`group:${leaves[0].callKey}`, leaves.map((l) => l.callKey));
  const live = useContext(ToolLiveContext);
  const running = live && leaves.some((l) => l.ok === null);
  // plan-474-2105 组 C：同上——打断标记不计入失败，避免合并行亮红叉
  const failed = leaves.some((l) => l.ok === false && !interruptTagOf(l));
  const path = leafPath(leaves[0]) ?? "";
  // plan-20261019-diff: 合并行按「changeStat → 调用参数兜底」取每行统计。
  // 历史消息缺 change_stat 时，折叠态整行此前不显示 +N -M。
  const statOf = (l: ToolLeaf): { additions: number; deletions: number } | null => {
    if (l.changeStat && (l.changeStat.additions > 0 || l.changeStat.deletions > 0)) return l.changeStat;
    if (l.tool === "editor_apply_diff" || l.tool === "multi_file_edit") {
      const fb = leafFallbackDiff(l, leafPath(l));
      if (fb && fb.length > 0) {
        const c = countDiffLines(fb);
        if (c.additions > 0 || c.deletions > 0) return c;
      }
    }
    return null;
  };
  // 缺统计的历史修改需从差异重算，避免每次打开和轮询各解析两次。
  const {add,del}=useMemo(()=>{
    let add=0,del=0;
    for(const leaf of leaves){
      const stat=statOf(leaf);
      if(stat){add+=stat.additions;del+=stat.deletions;}
    }
    return {add,del};
  },[leaves]);
  const { dir, name } = path ? splitFilePath(path) : { dir: "", name: "" };

  return (
    <div className="tc-node">
      {nativeTools?<ToolHeading kind="changes" tool="fs_write" verb="编辑" expanded={expanded}
        toggle={()=>setExpanded(!expanded)} expandable running={running} write failed={!running&&failed}
        path={path||undefined} dir={dir} name={name} meta={"×"+leaves.length}
        stat={add>0||del>0?{additions:add,deletions:del}:null}/>:
      <div className={"tc-row has-output tc-write" + (expanded ? " expanded" : "")}
          data-tool-state={running ? "running" : failed ? "fail" : "done"} {...disclosureProps(expanded, setExpanded)}>
        <span className="tc-icon"><ToolGlyph tool="fs_write" size={16} /></span>
        {/* plan-20261025-shell（需求 1）：「编辑 文件名 目录 ×3 +N -M」——次数放到对象之后作计数 */}
        <span className={"tc-verb" + (running ? " text-shine" : "")}>编辑</span>
        {path && (
          <span className="tc-filelink">
            <FileIcon name={path} size={16} />
            <span className={"tc-filename" + (running ? " text-shine" : "")}>{name}</span>
          </span>
        )}
        {path && dir && <Tooltip content={path}><span className="tc-dir">{dir}</span></Tooltip>}
        <span className="tc-meta">×{leaves.length}</span>
        {(add > 0 || del > 0) && <ChangeStat additions={add} deletions={del} />}
        {!running && failed && <ToolFailure />}
        <span className={"tc-chevron" + (expanded ? " open" : "")}><IconChevronRight size={12} /></span>
      </div>}
      <ChatCollapse open={expanded}>
        <div className="tc-explore-detail">
          <WindowedToolLeaves leaves={leaves} />
        </div>
      </ChatCollapse>
    </div>
  );
});

/** plan-20261101-performance：聚合工具展开后也按小组挂载，整轮虚拟化覆盖不到簇内上千行。 */
const WindowedToolLeaves = memo(function WindowedToolLeaves({ leaves }: { leaves: ToolLeaf[] }) {
  if (leaves.length <= 40) return <>{leaves.map((leaf) => <LeafRow key={leaf.callKey} leaf={leaf} />)}</>;
  const groups = [];
  for (let start = 0; start < leaves.length; start += 20) {
    const group = leaves.slice(start, start + 20);
    groups.push(<ViewportBlock key={group[0].callKey} windowed contentVersion={group.map((leaf) => `${leaf.callKey}:${leaf.ok}:${leaf.output.length}`).join("|")} estimate={group.length * 28}>
      <div className="tc-leaf-window">{group.map((leaf) => <LeafRow key={leaf.callKey} leaf={leaf} />)}</div>
    </ViewportBlock>);
  }
  return <>{groups}</>;
});

export const ToolTree = memo(function ToolTree({ nodes, live = false }: { nodes: ToolNode[]; live?: boolean }) {
  if (nodes.length === 0) return null;
  // plan-20261114-message-flow：过程组展平后仍复用工具叶窗口，展开千条记录不一次挂满 DOM。
  if (nodes.length > 40 && nodes.every((node) => node.kind === "leaf")) {
    return (
      <ToolLiveContext.Provider value={live}>
        <div className="tool-flat"><WindowedToolLeaves leaves={nodes.map((node) => (node as Extract<ToolNode, { kind: "leaf" }>).leaf)} /></div>
      </ToolLiveContext.Provider>
    );
  }
  return (
    <ToolLiveContext.Provider value={live}>
    <div className="tool-flat">
      {nodes.map((n, i) =>
        n.kind === "action-cluster"
          ? <ActionClusterRow key={`e${i}`} leaves={n.leaves} />
          : n.kind === "write-merged"
            ? <WriteMergedRow key={`w${i}`} leaves={n.leaves} />
            : n.kind === "group"
              ? <WindowedToolLeaves key={`g${i}`} leaves={n.leaves} />
              // plan-20261021-subq-row：子会话提问是单叶子条目（时间线单独生成，不会并入聚合行）；
              // plan-20261022-release-ci：子会话汇报 / 结论同一行版式
              // plan-549-2281：子代理的提问 / 进度上报也走这一行（它已接替子会话的通知角色）
              : (SUBSESSION_NOTICE_TOOLS.has(n.leaf.tool) || SUBAGENT_NOTICE_TOOLS.has(n.leaf.tool))
                ? <SubsessionQuestionRow key={`l${i}`} leaf={n.leaf} />
                : <LeafRow key={`l${i}`} leaf={n.leaf} />,
      )}
    </div>
    </ToolLiveContext.Provider>
  );
});

export { ToolSurface } from "./ToolTree.shared";

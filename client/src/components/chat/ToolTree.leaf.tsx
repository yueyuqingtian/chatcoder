import { ToolHeading,nativeTools } from "../../plugins/ToolHeading";
import { memo, useContext, useMemo, useState } from "react";
import type { ToolLeaf } from "./timeline";
import { ComposerAttachments } from "./ComposerAttachments";
import { ConvoScopeContext, useScoped } from "./convoScope";
import { isWriteLeaf } from "./timeline";
import { api } from "../../api/client";
import { usePanelStore } from "../../store/panel";
import { useChatStore } from "../../store/chat";
import { useFlowExpand } from "../../store/flowExpand";
import { splitFilePath } from "./FileBadge";
import { FileIcon } from "../iconkit/FileIcon";
import { lazy, Suspense } from "react";
import { ErrorBoundary } from "../ErrorBoundary";

const StyledCode=lazy(()=>import("./CodeView").then(m=>({default:m.CodeView})));
function CodeView(props:{path:string;text:string}){
  // 语法高亮不是首屏必需，模块就绪前及加载异常时仍能查看、折叠和复制纯文本。
  const plain=<ClampBlock text={props.text} preClassName="tc-plain" copyText={props.text}/>;
  return <ErrorBoundary variant="panel" resetKey={props.path} fallback={plain}>
    <Suspense fallback={plain}><StyledCode {...props}/></Suspense>
  </ErrorBoundary>;
}
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { ChatCollapse } from "./ChatCollapse";
import { toolLabel } from "./toolLabels";
import { MicroAppCallView } from "./toolcard/MicroAppCallView";
import { ClampBlock } from "./ClampBlock";
import { Tooltip } from "../ui/Tooltip";
import { Button } from "../ui/Button";
import { IconChevronRight, IconInfo } from "../icons";
import {
    COMMAND_TOOLS, ChangeStat, CommandHead, FILE_CONTENT_TOOLS, ToolFailure, ToolLiveContext, ToolSurface,
    countDiffLines, disclosureProps, interruptTagOf, leafFallbackDiff, leafMeta, leafPath, leafSummary,
    parseGrepLines,
  } from "./ToolTree.shared";
import { InlineDiff, SqlResultView } from "./ToolTree.changes";

const LeafRow = memo(function LeafRow({ leaf }: { leaf: ToolLeaf }) {
  const surface = useContext(ToolSurface);
  const sessionId = useScoped("currentSessionId");
  const setPreviewPath = usePanelStore((s) => s.setPreviewPath);
  const setDiffPreview = usePanelStore((s) => s.setDiffPreview);
  const openPanel = usePanelStore((s) => s.openPanel);
  const openTab = usePanelStore((s) => s.openTab);
  // v7(B/H): 订阅运行中实时输出/结果（按 call_key 索引），运行中即可展开看到内容
  // 协作和侧聊有自己的消息源；相同 call_key 不是跨会话读取主区输出的许可。
  const side = useContext(ConvoScopeContext);
  const live = useContext(ToolLiveContext);
  const useMain = live && !surface && side === null;
  const liveOutput = useChatStore((s) => useMain && sessionId===s.currentSessionId ? s.runningToolOutput[leaf.callKey] : undefined);
  const liveResult = useChatStore((s) => useMain && sessionId===s.currentSessionId ? s.runningToolResults[leaf.callKey] : undefined);
  // 展开状态按调用身份记忆：新消息使它被并入聚合行、或换段重挂载后，仍保持用户刚展开的样子
  const [expanded, setExpanded] = useFlowExpand(leaf.callKey);
  const path = leafPath(leaf);
  const ok = leaf.ok ?? liveResult?.ok ?? null;
  /** 结果缺失（ok===null）只有在本轮真在运行时才算「执行中」，见 ToolLiveContext 说明 */
  const running = ok === null && live;
  // plan-474-2105 组 C：先算打断标记——它必须比 ok===false 的失败态更早生效，
  // 否则「已让出等待」（ok=false）会被渲染成红色失败。
  const interruptTag: string | null = interruptTagOf(leaf);
  // v25: 工具伪装写盘（terminal_exec 等带 change_stat）按写操作渲染——可展开行内 diff
  const isWrite = isWriteLeaf(leaf);
  // plan-89-387: 展开后从服务端拿到的「本次变更」统计（行上无 changeStat 时回填展示，
  // 覆盖历史消息缺统计的情况）；同一调用的 args 落库后不再变化，依赖 call_key 即可
  const [loadedStat, setLoadedStat] = useState<{ additions: number; deletions: number } | null>(null);
  const fallbackLines = useMemo(
    () => (isWrite ? leafFallbackDiff(leaf, path) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isWrite, leaf.callKey, path],
  );
  // plan-20261019-diff: 折叠态统计兜底——历史消息缺 change_stat 时，用调用参数
  // 计算本次编辑的 +N -M。只有 editor_apply_diff / multi_file_edit 的参数能精确
  // 表达一次编辑；fs_write 是整篇覆盖，参数只有 after，无法反映删改，不能用它兜底。
  const fallbackStat = useMemo(() => {
    if (!isWrite || !fallbackLines || fallbackLines.length === 0) return null;
    if (leaf.tool !== "editor_apply_diff" && leaf.tool !== "multi_file_edit") return null;
    return countDiffLines(fallbackLines);
  }, [isWrite, leaf.tool, fallbackLines]);
  const hasOutput = (leaf.output && leaf.output.length > 0) || !!leaf.error;
  const isCommand = COMMAND_TOOLS.has(leaf.tool);
  // v7(B): 运行中（ok===null）恒可展开——即使 output 尚未落库，也能看实时输出
  // plan-20261016-ux（问题 4）：命令类工具完成后无输出也可展开，展开区显示「没有输出」提示卡
  // plan-693-2868（P1）：微应用调用即使无输出也要能展开——「查看界面」按钮在展开区里
  const expandable = !!surface || hasOutput || isWrite || running || isCommand || leaf.tool === "microapp_call";
  const exitNote = leaf.exitNote ?? liveResult?.exit_note ?? null;
  const grepHits = useMemo(
    () => (leaf.tool === "fs_grep" && leaf.output ? parseGrepLines(leaf.output) : []),
    [leaf.tool, leaf.output],
  );
  const grepGroups = useMemo(() => {
    if (grepHits.length === 0) return [];
    const map = new Map<string, Array<{ line: number; rest: string }>>();
    for (const h of grepHits.slice(0, 30)) {
      const list = map.get(h.path) ?? [];
      list.push({ line: h.line, rest: h.rest });
      map.set(h.path, list);
    }
    return Array.from(map.entries()).map(([filePath, hits]) => ({ path: filePath, hits }));
  }, [grepHits]);
  const summary = path ? "" : leafSummary(leaf);
  const label = toolLabel(leaf.tool);
  // 补充说明：只在没有对象（文件 / 命令 / 查询词）时出现；连接器 / 未知工具的名称本身是信息，始终显示
  const noun = !path && label.noun && (label.alwaysNoun || !summary) ? label.noun : "";
  const grepSummaryMeta = grepHits.length > 0
    ? `${grepGroups.length} 个文件 · ${grepHits.length} 处匹配`
    : "";
  const meta = exitNote || grepSummaryMeta || leafMeta(leaf);
  /** 命令类工具展开区的命令头：行内只放得下首行，完整命令在展开卡片顶部给出（可复制） */
  const cmdText = isCommand ? String(leaf.args?.command ?? leaf.args?.cmd ?? "").trim() : "";
  const showsLive = running && liveOutput != null && liveOutput.length > 0;
  const isBenignEmptyOut = !!exitNote && (!leaf.output || leaf.output === "未找到匹配项（退出码 1）" || leaf.output === "检测到文件差异（退出码 1）");
  /** 展开区是否有任何实际内容；没有时渲染提示卡（此前只剩 .tc-output 上下边框贴成的一根细线） */
  const hasBody = showsLive || grepHits.length > 0 || leaf.tool.startsWith("db_") || leaf.tool === "ask_user_question"
    || leaf.tool === "microapp_call" || (!!leaf.output && !isBenignEmptyOut) || !!leaf.error || (isWrite && path == null && !!liveResult?.change_stat);
  // plan-474-2105 组 C：打断标记优先于失败文案，空态不能说成「执行失败」
  const emptyText = exitNote
    ? (exitNote.includes("无匹配")
        ? "命令退出码为 1（未找到匹配项，已按正常空结果处理）"
        : "命令退出码为 1（检测到差异，已按正常结果处理）")
    : interruptTag === "已转后台"
      ? "命令已转后台继续运行，可用 terminal_bg_status 查看日志"
      : interruptTag === "已让出等待"
        ? "本次等待已让出，可按需重新调用该工具"
        : running
          ? (isCommand ? "命令执行中，暂时还没有输出" : "正在执行，暂时还没有返回内容")
          : ok === false
            ? "执行失败，没有返回错误信息"
            : (isCommand ? "命令已执行完成，没有输出" : "执行完成，没有返回内容");

  // plan-20261103-attachment-preview：相对工具路径以该调用的工作目录解析。
  const toolPath = (p: string) => {
    if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(p)) return p;
    const cwd = leaf.args?.cwd ?? leaf.args?.workdir ?? leaf.args?.working_directory;
    return typeof cwd === "string" && cwd && cwd !== "." ? `${cwd.replace(/[\\/]$/,"")}/${p}` : p;
  };
  const openGrepHit = (e: React.MouseEvent, hit: { path: string; line: number }) => {
    e.stopPropagation();
    setPreviewPath(toolPath(hit.path), hit.line);
    openPanel();
    openTab("files");
  };

  // 点击文件名/徽标：写入工具 = 右面板 Monaco DiffEditor 查看变更（plan-89-387: 带 call_key 取本次编辑）；其余查看文件
  const openFilePreview = async (p: string) => {
    if (surface) return surface.openFile(p, isWrite ? "diff" : "content");
    const opened = toolPath(p);
    const bucket = usePanelStore.getState().activeBucket;
    setPreviewPath(opened);
    const ticket=usePanelStore.getState().buckets[bucket]?.previewRequestId;
    openPanel();
    openTab("files");
    if (isWrite && leaf.turnId != null) {
      try {
        const d = await api.getFileDiff(leaf.turnId, p, leaf.callKey);
        // 连点同一文件两次，路径相同并不足以判断旧版本的差异仍有效。
        const active=usePanelStore.getState();
        if(ticket==null||active.activeBucket!==bucket||active.previewPath!==opened
            ||active.buckets[bucket]?.previewRequestId!==ticket)return;
        setDiffPreview({ path: opened, before: d.before, after: d.after, truncated: d.truncated });
      } catch { /* 回退普通预览 */ }
    }
  };

  const { dir, name } = path ? splitFilePath(path) : { dir: "", name: "" };
  const stat = [leaf.changeStat, liveResult?.change_stat, loadedStat, fallbackStat]
    .find((s) => s && (s.additions > 0 || s.deletions > 0)) ?? null;

  return (
    <div className="tc-node">
      {nativeTools?<ToolHeading kind="item" verb={label.verb} tool={leaf.tool} expanded={expanded}
        toggle={()=>setExpanded(!expanded)} expandable={expandable} running={running} write={isWrite}
        name={name} dir={dir} path={path??undefined} openFile={path?()=>void openFilePreview(path):undefined}
        noun={noun||undefined} summary={summary||undefined} meta={meta?"· "+meta:undefined}
        stat={stat} failed={ok===false} note={interruptTag??undefined}/>:
      <div className={"tc-row" + (expandable ? " has-output" : "") + (expanded ? " expanded" : "") + (isWrite ? " tc-write" : "")}
          data-tool-state={running ? "running" : interruptTag ? "noted" : ok === false ? "fail" : "done"}
          {...(expandable && !path ? disclosureProps(expanded, setExpanded) : {})}
          onClick={() => expandable && setExpanded(!expanded)}>
        <span className="tc-icon"><ToolGlyph tool={leaf.tool} /></span>
        {/* plan-flow-redesign：运行态工具的动作词与核心对象统一启用文字流动效果 */}
        <span className={"tc-verb" + (running ? " text-shine" : "")}>{label.verb}</span>
        {path && (
          <Tooltip content={`${path}（点击查看${isWrite ? "变更" : "文件或目录"}）`}>
            <Button type="button" size="xs" variant="ghost" className="tc-filelink" aria-label={(isWrite ? "查看变更 " : "查看文件 ") + path} onClick={(e) => {e.stopPropagation();void openFilePreview(path);}}>
              <FileIcon name={path} size={16} />
              <span className={"tc-filename" + (running ? " text-shine" : "")}>{name}</span>
            </Button>
          </Tooltip>
        )}
        {path && dir && <Tooltip content={path}><span className="tc-dir">{dir}</span></Tooltip>}
        {noun && <span className={"tc-tool-name" + (running ? " text-shine" : "")}>{noun}</span>}
        {!path && summary && <Tooltip content={summary}><span className={"tc-query" + (running ? " text-shine" : "")}>{summary}</span></Tooltip>}
        {meta && <span className="tc-meta">· {meta}</span>}
        {stat && <ChangeStat additions={stat.additions} deletions={stat.deletions} />}
        {interruptTag ? (
          <span className="tc-state-tag">{interruptTag}</span>
        ) : ok === false ? (
          <ToolFailure />
        ) : null}
        {expandable && (path ? (
          <Button variant="ghost" size="xs" type="button" iconOnly aria-expanded={expanded}
            aria-label={(expanded ? "收起" : "展开") + label.verb + "详情"}
            onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}
            icon={<IconChevronRight className={"tc-chevron" + (expanded ? " open" : "")} size={12} />} />
        ) : <span className={"tc-chevron" + (expanded ? " open" : "")}><IconChevronRight size={12} /></span>)}
      </div>}
      {expandable ? (
        <ChatCollapse open={expanded}>{()=>
          <div className="tc-output">
            {surface ? surface.detail(leaf) : isWrite && path && ok !== false ? (
            <InlineDiff
              turnId={leaf.turnId}
              path={path}
              callKey={leaf.callKey}
              fallbackLines={fallbackLines}
              onStat={leaf.changeStat || liveResult?.change_stat ? undefined : setLoadedStat}
            />
          ) : (
            <>
              {/* plan-20261025-shell（需求 1）：命令头——完整命令（多行原样）在卡片顶部，与输出之间一条细分隔 */}
              {cmdText && <CommandHead text={cmdText} />}
              {/* v7(H): 写操作但无 path（如 change_stat 路径缺失）时显示实时结果概要 */}
              {isWrite && path == null && liveResult?.change_stat && (
                <pre className="tc-plain tc-live">已变更 +{liveResult.change_stat.additions} -{liveResult.change_stat.deletions}</pre>
              )}
              {/* v7(B): 运行中命令行的实时输出。
                  plan-522-2209 R10：折叠与截断标注统一交给 ClampBlock（头 12 + 尾 4），
                  实时输出的数据源本身是全量，copyText 直接给全文。 */}
              {showsLive && (
                <ClampBlock text={liveOutput!} preClassName="tc-plain tc-live" copyText={liveOutput!} />
              )}
              {/* plan-20261016-ux（问题 4）：没有任何内容时的提示卡（运行中 / 完成 / 失败三态文案） */}
              {!hasBody && (
                <div className="tc-empty" data-state={running ? "running" : interruptTag ? "noted" : ok === false ? "fail" : "done"}>
                  <IconInfo size={14} />
                  <span className={running ? "text-shine" : undefined}>{emptyText}</span>
                </div>
              )}
              {grepGroups.length > 0 && (
                <div className="tc-grep-groups">
                  {grepGroups.map((grp) => (
                    <div key={grp.path} className="tc-grep-group">
                      <div className="tc-grep-file">
                        <span className="tc-grep-file-path">{grp.path}</span>
                        <span className="tc-grep-file-count">{grp.hits.length} 处</span>
                      </div>
                      {grp.hits.map((hit, i) => (
                        <button key={i} type="button" className="tc-grep-hit" onClick={(e) => openGrepHit(e, { path: grp.path, line: hit.line })}>
                          <span className="tc-grep-ln">{hit.line}</span>
                          <span className="tc-grep-text">{hit.rest}</span>
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              )}
              {/* plan-282-1441（#7）：数据库工具（db_*）的结构化呈现——
                  用户必须能看清"AI 执行了什么语句、影响了什么、返回了什么"。
                  语句从 args.sql 取（调用参数），结果从工具结果的结构化数据取。 */}
              {leaf.tool.startsWith("db_") && (
                <SqlResultView tool={leaf.tool} args={leaf.args ?? {}} output={leaf.output} />
              )}
              {/* plan-693-2868（P1）：微应用调用——appId + method + 参数回显 + 「查看界面」入口。
                  卡片自己不打开面板：只有用户点按钮才 openMicroApp（同 appId 去重）。 */}
              {leaf.tool === "microapp_call" && (
                <MicroAppCallView args={leaf.args ?? {}} output={leaf.output} ok={ok} />
              )}
              {/* 对齐图四、图五：ask_user_question 展开为结构化问答详情。
                  plan-278-1391: 改为扁平文本（不再套独立卡片），与 fs_read/文件编辑展开同构；
                  底部原始 JSON 输出由下方通用分支对 ask_user_question 跳过。 */}
              {leaf.tool === "ask_user_question" && (
                (() => {
                  const qs = (leaf.args?.questions as Array<{ question?: string }> | undefined) || [];
                  /** 解析工具结果中的答案映射（形如 `用户回答:\n{ "0": "..." }`）。
                   *  多选的答案是字符串数组，这里统一压成展示文本（顿号连接）。 */
                  const parseAnswers = (): Record<string, string> => {
                    if (!leaf.output) return {};
                    const jsonMatch = leaf.output.split(/\n\n(?:回答附件|注意)：/u, 1)[0].match(/\{[\s\S]*\}/);
                    if (!jsonMatch) return {};
                    try {
                      const parsed = JSON.parse(jsonMatch[0]);
                      if (!parsed || typeof parsed !== "object") return {};
                      const out: Record<string, string> = {};
                      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
                        out[k] = Array.isArray(v)
                          ? v.map((x) => String(x ?? "")).filter((x) => x.trim() !== "").join("、")
                          : String(v ?? "");
                      }
                      return out;
                    } catch {
                      return {};
                    }
                  };
                  const answerMap = parseAnswers();
                  const hasAnswers = Object.keys(answerMap).length > 0;
                  // 后端最多只问 _MAX_QUESTIONS 题，多出的会被截掉、从未真正提问，而参数里仍是模型写的完整列表。
                  // 有回答记录时只列出有答案的题（提问向导要求每道实际问到的题都作答），避免把没问过的题显示成「已回答」
                  const rows = qs
                    .map((q, idx) => ({
                      q, idx,
                      hit: answerMap[Object.hasOwn(answerMap, "0") ? String(idx) : String(idx + 1)],
                      files: leaf.questionAttachments?.filter((file) => file.question_index === idx) ?? [],
                    }))
                    .filter((r) => !hasAnswers || r.hit != null);
                  // 没有回答记录时按工具状态给占位：等待中 / 取消或超时 都不能显示成「已回答」
                  const emptyHint = running ? "等待回答…" : ok === false ? "未回答" : "已回答";
                  return (
                    <div className="tc-question-qa">
                      {rows.map(({ q, idx, hit, files }) => (
                        <div key={idx} className="tc-question-qa-item">
                          <span className="tc-qa-label">问题 {idx + 1}</span>
                          <span className="tc-qa-q">{typeof q?.question === "string" ? q.question : ""}</span>
                          <span className="tc-qa-label">回答</span>
                          <span className={"tc-qa-val" + (hit == null ? " is-empty" : "")}>
                            {hit == null ? emptyHint : (hit || "附件回答")}
                          </span>
                          <ComposerAttachments files={files} sessionId={sessionId ?? null} />
                        </div>
                      ))}
                    </div>
                  );
                })()
              )}
              {/* plan-278-1391: ask_user_question 的 output 是 `用户回答:\n{json}`，
                  问答已由上方结构化列表呈现，这里跳过原文，避免重复且可读性差的 JSON。 */}
              {/* plan-20261016-ux（问题 5）：读文件类工具只要有路径一律走代码视图——此前按扩展名白名单判断，
                  xml / yml / sql / properties 等（子代理调研 MyBatis 映射、配置文件时最常见）都退化成纯文本 */}
              {leaf.output && !isBenignEmptyOut && grepGroups.length === 0 && leaf.tool !== "ask_user_question" && (path && (FILE_CONTENT_TOOLS.has(leaf.tool) || /\.(ts|tsx|js|jsx|py|json|md|css|html|go|rs|java|c|cpp|sh)$/i.test(path)) ? (
                <CodeView path={path} text={leaf.output} />
              ) : (
                // plan-522-2209 R10：统一走 ClampBlock；copyText 传完整 output，
                // 兑现「折叠只影响显示、复制仍是完整输出」的承诺。
                <ClampBlock text={leaf.output} preClassName="tc-plain" copyText={leaf.output} />
              ))}
              {/* plan-474-2105 组 C：「已让出等待」不是错误，用普通文本展示说明，不套红色错误块 */}
              {leaf.error && (interruptTag
                ? <ClampBlock text={leaf.error} preClassName="tc-plain" copyText={leaf.error} />
                : <pre className="tc-error-output">{leaf.error}</pre>)}
            </>
          )}
          </div>}
        </ChatCollapse>
      ) : null}
    </div>
  );
});

export { LeafRow };

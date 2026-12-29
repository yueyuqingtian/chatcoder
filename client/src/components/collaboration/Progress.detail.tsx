import { useMemo, useState } from "react";
import { notify } from "../../store/toast";
import { ClampBlock } from "../chat/ClampBlock";
import { CodeView } from "../chat/CodeView";
import { operationArguments, operationKind, operationPaths, operationSummary } from "./operations";
import { ToolParameters } from "./ToolParameters";
import { ChatCollapse } from "../chat/ChatCollapse";
import { IconChevronRight, IconInfo } from "../icons";
import { Button, Tooltip } from "../ui";
import { icon } from "./Common";
import { formatDuration, statusLabel, type Tool } from "./model";
import { CollabCommandHead, DiffPreview, parseCollabGrepGroups, toolKindGlyph, toolLabel } from "./Progress.shared";

/** plan-20261213-collab-flow-overhaul：全面对齐常规模式 ToolTree 展开面板——
 *  命令类走 `$ 命令头 + ClampBlock`，读文件走 `CodeView`，搜索走分组命中，写文件走编辑器式 `DiffPreview`。 */
function ToolDetail({ tool, root, onOpenFile }: { tool: Tool; root: string; onOpenFile?: (path: string) => void }) {
  const [copied, setCopied] = useState(false);
  const running = tool.state === "running";
  const kind = operationKind(tool);
  const paths = useMemo(() => operationPaths(tool, root), [tool, root]);
  const info = useMemo(() => operationArguments(tool), [tool]);
  const grepGroups = useMemo(
    () => (kind === "search" && tool.output ? parseCollabGrepGroups(tool.output, root) : []),
    [kind, tool.output, root],
  );
  const copyText = tool.diff || tool.output || info.command || info.text
    || (!info.partial && tool.args ? JSON.stringify(info.value, null, 2) : "");
  const copyOut = async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      notify.error("复制失败，请检查剪贴板权限");
    }
  };

  // 纯读文件且有代码输出：直接走常规模式同款编辑器 CodeView（自带文件头/行号/高亮/自动换行）
  if (kind === "read" && paths.length === 1 && tool.output && !tool.diff) {
    return (
      <div className="co-detail co-detail-code" data-result={tool.state}>
        <CodeView path={paths[0]} text={tool.output} />
        {onOpenFile && (
          <div className="co-detail-foot co-row co-between">
            <small className="co-clip">{statusLabel[tool.state]} {formatDuration(tool.started, tool.ended)}</small>
            <Button size="xs" variant="ghost" icon={icon("fileText", 12)} onClick={() => onOpenFile(paths[0])}>
              在右侧打开
            </Button>
          </div>
        )}
      </div>
    );
  }

  // 命令类工具：复用常规模式 $ 命令头 + ClampBlock 折叠输出
  const commandText = kind === "command" ? (info.command || info.argv || "").trim() : "";
  const extraRows = commandText ? info.rows.filter((r) => !/^(命令|command|cmd)$/i.test(r.label)) : info.rows;
  const hasAnyContent = Boolean(commandText || extraRows.length || tool.args || tool.diff || tool.output);

  return (
    <div className="co-detail" data-result={tool.state}>
      {commandText && <CollabCommandHead command={commandText} />}

      {!commandText && (
        <div className="co-row co-between co-detail-bar">
          <small className="co-clip">
            {toolLabel(tool.name)} · {statusLabel[tool.state]} {formatDuration(tool.started, tool.ended)}
            {tool.path ? ` · ${tool.path}` : ""}
          </small>
          <div className="co-row co-detail-actions">
            {onOpenFile && paths.length === 1 && (
              <Button size="xs" variant="ghost" icon={icon("fileText", 12)} onClick={() => onOpenFile(paths[0])}>预览</Button>
            )}
            <Button size="xs" variant="ghost" disabled={!copyText} icon={icon(copied ? "check" : "copy", 12)} onClick={() => void copyOut()}>
              {copied ? "已复制" : "复制"}
            </Button>
          </div>
        </div>
      )}

      {paths.length > 1 && onOpenFile && (
        <div className="co-files-strip">
          {paths.map((path) => (
            <Button size="xs" key={path} variant="outline" onClick={() => onOpenFile(path)}>
              <span className="co-clip">{path}</span>
            </Button>
          ))}
        </div>
      )}

      {!hasAnyContent && !running && (
        <div className="tc-empty" data-state={tool.state === "failed" ? "fail" : "done"}>
          <IconInfo size={14} />
          <span>{tool.state === "failed" ? "执行失败，没有返回错误信息" : `${statusLabel[tool.state]}，没有输出`}</span>
        </div>
      )}

      {!!(extraRows.length || (!commandText && tool.args)) && (
        <ToolParameters info={commandText ? { ...info, rows: extraRows } : info} running={running} />
      )}

      {tool.diff && <DiffPreview diff={tool.diff} />}

      {grepGroups.length > 0 ? (
        <div className="tc-grep-groups co-grep-box">
          {grepGroups.map((grp) => (
            <div key={grp.rel || grp.path} className="tc-grep-group">
              <div className="tc-grep-file">
                <span className="tc-grep-file-path">{grp.rel || grp.path}</span>
                <span className="tc-grep-file-count">{grp.hits.length} 处</span>
              </div>
              {grp.hits.map((hit, idx) => (
                <Button
                  key={idx}
                  type="button"
                  size="xs"
                  className="tc-grep-hit"
                  disabled={!onOpenFile || !grp.rel}
                  onClick={() => grp.rel && onOpenFile?.(grp.rel)}
                >
                  <span className="tc-grep-ln">{hit.line}</span>
                  <span className="tc-grep-text">{hit.rest}</span>
                </Button>
              ))}
            </div>
          ))}
        </div>
      ) : tool.output ? (
        <div className="co-detail-output">
          <ClampBlock text={tool.output} preClassName="tc-plain" copyText={tool.output} />
        </div>
      ) : running ? (
        <div className="tc-empty" data-state="running">
          <IconInfo size={14} />
          <span className="text-shine">{kind === "command" ? "命令执行中，暂时还没有输出…" : "正在执行，等待返回…"}</span>
        </div>
      ) : commandText ? (
        <div className="tc-empty" data-state={tool.state === "failed" ? "fail" : "done"}>
          <IconInfo size={14} />
          <span>{tool.exit_note || (tool.state === "failed" ? "命令执行失败，没有输出" : "命令已执行完成，没有输出")}</span>
        </div>
      ) : null}
    </div>
  );
}

export function ToolRow({ tool, root, onOpenFile }: {
  tool: Tool;
  root: string;
  onOpenFile: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const active = tool.state === "running";
  const kind = operationKind(tool);
  const verb = kind === "command" ? "运行" : kind === "write" ? "编辑" : kind === "read" ? "读取" : toolLabel(tool.name) || "调用";
  const summary = operationSummary(tool, root);
  const shown = kind === "write" || kind === "read" ? summary.split("/").pop() : summary;
  return (
    <div className="tc-node" data-state={tool.state}>
      <Button size="sm" block className="tc-row has-output" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="tc-icon">{icon(toolKindGlyph(kind), 15)}</span>
        <span className={"tc-verb" + (active ? " text-shine" : "")}>{verb}</span>
        {summary && <Tooltip content={summary}><span className="tc-query co-clip">{shown}</span></Tooltip>}
        {tool.state === "failed" && <span className="tc-status fail">失败</span>}
        <IconChevronRight className={"tc-chevron" + (open ? " open" : "")} size={12} />
      </Button>
      <ChatCollapse open={open}>
        <div className="tc-output co-wb-tool-out">
          <ToolDetail tool={tool} root={root} onOpenFile={onOpenFile} />
        </div>
      </ChatCollapse>
    </div>
  );
}

export { ToolDetail };

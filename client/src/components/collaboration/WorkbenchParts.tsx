/** plan-20261213-panel-detail：文件列表与变更共用文本轴；模型用量按需展开，未上报不能误作 0%。 */
import { useState, type ReactNode } from "react";
import { FileIcon } from "../iconkit/FileIcon";
import { IconChevronDown } from "../icons";
import { Button, Collapse, Tooltip } from "../ui";
import { contextTone, names, type Job, type Member } from "./model";
import { pathParts, usageInfo } from "./workbenchData";

export function WorkbenchFile({ path, origin, deleted = false, onOpen, children }: {
  path: string; origin?: string; deleted?: boolean; onOpen: () => void; children: ReactNode;
}) {
  const { name, directory } = pathParts(path);
  return (
    <div className={"co-row co-wb-file-row" + (origin ? " co-change" : "")}>
      <Tooltip content={origin ? path + " · " + origin : path} side="left">
        <Button block size="sm" onClick={onOpen} aria-label={(deleted ? "查看删除差异 " : "预览文件 ") + path}>
          <span className="co-wb-file-icon"><FileIcon name={name} size={16} /></span>
          <span className="co-grow">
            <span className="co-clip">{name}</span>
            {(directory || origin) && <small className="co-wb-location">
              {origin && <span className="co-clip">{origin}</span>}
              {directory && <bdi className="co-clip">{directory}</bdi>}
            </small>}
          </span>
        </Button>
      </Tooltip>
      {children}
    </div>
  );
}

export function MemberUsage({ member, job, context }: { member: Member; job?: Job; context: string }) {
  const [expanded, setExpanded] = useState(false);
  const { summary, percent, rows } = usageInfo(job, member.window);
  const label = names[member.agent] + " 的上下文";
  const hasDetails = rows.length > 0 || Boolean(context);
  const headline = <>
    <span className="co-ctx-label">上下文</span>
    <span className="co-ctx-num">{summary}</span>
    {percent != null && <span className="co-ctx-percent">{percent}%</span>}
    {hasDetails && <IconChevronDown size={12} className="co-wb-disclosure" />}
  </>;
  return (
    <div className="co-ctx-meter" data-tone={contextTone(percent)}>
      {hasDetails
        ? <Button block size="xs" className="co-ctx-meter-head" aria-expanded={expanded}
            aria-label={label + "：" + summary + "，" + (expanded ? "收起" : "展开") + "用量明细"}
            onClick={() => setExpanded(!expanded)}>{headline}</Button>
        : <div className="co-ctx-meter-head">{headline}</div>}
      {percent != null && (
        <div className="co-ctx-track" role="meter" aria-label={label + "占用"}
          aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          <div className="co-ctx-fill" style={{ width: percent + "%" }} />
        </div>
      )}
      <Collapse open={hasDetails && expanded} lazy>
        <dl className="co-ctx-stats">
          {context && <div><dt>上下文</dt><dd>#{context.slice(0, 8)}</dd></div>}
          {rows.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </Collapse>
    </div>
  );
}

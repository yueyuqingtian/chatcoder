/** plan-20261213-tool-arguments：面板和主消息使用同一份参数，原始结构按需展开。 */
import { useId, useState } from "react";
import { ChatCollapse } from "../chat/ChatCollapse";
import { inspectArguments } from "../chat/toolArguments";
import { IconChevronRight } from "../icons";
import { Button } from "../ui";
import "../../styles/tool-parameters.css";

export function ToolParameters({ info, running, review = false }: {
  info: ReturnType<typeof inspectArguments>;
  running?: boolean;
  review?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const structured = info.value != null && typeof info.value === "object";
  const rows = review ? info.rows : info.rows.slice(0, 10);
  return (
    <div className="co-parameters">
      {rows.length > 0 && (
        <dl className="co-parameters-fields">
          {rows.map(({ label, value }, index) => (
            <div key={index} className="co-parameter">
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {info.partial && <small>{running ? "正在接收参数…" : "参数预览不完整"}</small>}
      {structured && (
        <>
          <Button size="xs" type="button" variant="ghost" aria-expanded={open} aria-controls={id}
            icon={<IconChevronRight className={"tc-chevron" + (open ? " open" : "")} size={12} />}
            onClick={() => setOpen(!open)}>
            {open ? "收起原始参数" : "查看原始参数"}
            {info.rows.length > rows.length ? "（另有 " + (info.rows.length - rows.length) + " 项）" : ""}
          </Button>
          <div id={id}>
            <ChatCollapse open={open}>
              <pre className="tc-plain" tabIndex={0}>{JSON.stringify(info.value, null, 2)}</pre>
            </ChatCollapse>
          </div>
        </>
      )}
    </div>
  );
}

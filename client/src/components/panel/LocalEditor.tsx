/** plan-20261213-panel-detail：预览和对比共用本地编辑器；资源损坏仍提供可复制的原文。 */
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import Editor, { DiffEditor as Diff } from "@monaco-editor/react";
import { ResourceLoading } from "./ResourceLoading";
import { Button } from "../ui";

function Ready({ children, text }: { children: ReactNode; text: string | (() => string) }) {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    if (status !== "loading") return;
    let alive = true;
    import("./localMonaco").then(
      () => { if (alive) setStatus("ready"); },
      () => { if (alive) setStatus("failed"); },
    );
    return () => { alive = false; };
  }, [status]);
  if (status === "ready") return <>{children}</>;
  if (status === "loading") return <ResourceLoading />;
  return <div style={{ height: "100%", overflow: "auto" }}>
    <div className="resource-notice" role="alert">本地编辑器未能加载，已切换到纯文本。 <Button size="xs" onClick={() => setStatus("loading")}>重试</Button></div>
    <pre style={{ margin: 0, padding: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{typeof text === "function" ? text() : text}</pre>
  </div>;
}

export default function LocalEditor(props: ComponentProps<typeof Editor>) {
  return <Ready text={props.value ?? ""}><Editor {...props} loading={<ResourceLoading />} /></Ready>;
}

export function DiffEditor(props: ComponentProps<typeof Diff>) {
  return <Ready text={() => ["修改前", props.original, "", "修改后", props.modified].join("\n")}>
    <Diff {...props} loading={<ResourceLoading />} />
  </Ready>;
}

/** plan-20261216：替代插件仍可同步注册和替换；只有真实显示时才请求消息组件。
 * 订阅不携带 sid、文本或旧线程回调，延迟完成时只用当前 props，不阻塞草稿与导航。 */
import { memo, useSyncExternalStore, type Attributes, type ComponentProps, type ComponentType } from "react";
import { createDeferredClient } from "../../../frontend/src/core/deferredClient";
import { useUiStore } from "../store/ui";
import "./deferredMessages.css";

type Views = typeof import("./messageViews");
// Chromium 缓存首次失败的模块 URL。同一文档里再次 import 同一路径不会重发请求。
// 重试只走另一个编译期入口，仍依赖相同的六个本地组件，不拼接动态路径或重载整页。
let attempted = false, retryUsed = false;
const client = createDeferredClient<Views>(() => {
  if (attempted) {
    retryUsed = true;
    return import("./messageViewsRetry").then(m => m.recover());
  }
  attempted = true;
  return import("./messageViews");
});

function Notice({ failed }: { failed: boolean }) {
  const en = useUiStore(s => s.language === "en");
  if (!failed) return <div className="deferred-flow" role="status" data-message-loader="loading">
    {en ? "Loading conversation…" : "正在载入对话…"}
  </div>;
  return <div className="deferred-flow" role="alert" data-message-loader="failed">
    <span>{en ? "Conversation view unavailable. You can still edit your draft." : "对话视图暂时无法载入，仍可编辑草稿。"}</span>
    {retryUsed
      ? <span>{en ? "Copy your draft before restarting." : "请先复制草稿，再重新打开应用。"}</span>
      : <button type="button" onClick={client.retry}>{en ? "Retry" : "重试"}</button>}
  </div>;
}

function deferred<K extends keyof Views>(name: K) {
  type Props = ComponentProps<Views[K]>;
  function View(props: Props & Attributes) {
    const state = useSyncExternalStore(client.subscribe, client.read, client.read);
    if (state.phase !== "ready") {
      return name === "MessageFlow" || state.phase === "failed" ? <Notice failed={state.phase === "failed"} /> : null;
    }
    const Active = state.views[name] as ComponentType<Props>;
    return <Active {...props} />;
  }
  View.displayName = "Deferred" + name;
  return memo(View);
}

export const MessageFlow = deferred("MessageFlow");
export const ThinkingBlock = deferred("ThinkingBlock");
export const ToolTree = deferred("ToolTree");
export const SubagentCard = deferred("SubagentCard");
export const PlanCard = deferred("PlanCard");
export const CompactCard = deferred("CompactCard");

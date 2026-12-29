/** 工作树弹窗由真实意图触发；打开前不加载比较器，也不拉取仓库、预览或历史。 */
import { useSyncExternalStore, type ComponentProps, type ComponentType } from "react";
import { createDeferredClient } from "../../../frontend/src/core/deferredClient";
import { Button, Dialog } from "../components/ui";
import { useUiStore } from "../store/ui";
import { createViews } from "./viewSlots";

type Create = ComponentProps<typeof import("../components/worktree/WorktreeCreateDialog").WorktreeCreateDialog>;
type Merge = ComponentProps<typeof import("../components/worktree/MergeDialog").MergeDialog>;
const idle = () => () => {};

function prepare<P extends { open: boolean; onClose(): void }>(
  name: "create" | "merge", first: () => Promise<ComponentType<P>>, fallback: () => Promise<ComponentType<P>>,
) {
  let attempts = 0;
  const client = createDeferredClient(() => (++attempts === 1 ? first() : fallback()));
  return function Deferred(props: P) {
    // 关闭后取消订阅，若磁盘读取迟到，只保留模块本身。不持有项目路径、会话或回调。
    const state = useSyncExternalStore(props.open ? client.subscribe : idle, client.read, client.read);
    if (state.phase === "ready") {
      const View = state.views;
      return <View {...props}/>;
    }
    if (!props.open) return null;
    return <Waiting name={name} close={props.onClose} failed={state.phase==="failed"}
      retry={attempts===1 ? () => client.retry() : undefined}/>;
  };
}

function Waiting({name,close,failed,retry}:{
  name:"create"|"merge"; close():void; failed:boolean; retry?:()=>void;
}) {
  const en=useUiStore(s=>s.language==="en");
  const title=name==="create" ? (en?"Create worktree":"新建工作树") : (en?"Merge worktree":"合并工作树");
  return <Dialog open onClose={close} title={title} size="compact" footer={<>
    <Button variant="secondary" onClick={close}>{en?"Cancel":"取消"}</Button>
    {failed && retry && <Button onClick={retry} data-tree-retry="">{en?"Retry":"重试"}</Button>}
  </>}>
    <div role={failed?"alert":"status"} data-tree-wait={name} aria-busy={!failed}>
      {failed ? (en?"Could not load the dialog. No changes were made.":"窗口载入失败，未更改任何文件。")
        : (en?"Opening…":"正在打开…")}
    </div>
  </Dialog>;
}

const views=createViews("workbench.worktree-dialogs",{
  create: prepare<Create>("create",
    () => import("./worktreeCreateView").then(m=>m.view()),
    () => import("../components/worktree/WorktreeCreateDialog").then(m=>m.WorktreeCreateDialog)),
  merge: prepare<Merge>("merge",
    () => import("./worktreeMergeView").then(m=>m.view()),
    () => import("../components/worktree/MergeDialog").then(m=>m.MergeDialog)),
});
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

export function WorktreeCreateDialog(props: Create) {
  const View=views.useView("create");
  return <View {...props}/>;
}

export function MergeDialog(props: Merge) {
  const View=views.useView("merge");
  return <View {...props}/>;
}

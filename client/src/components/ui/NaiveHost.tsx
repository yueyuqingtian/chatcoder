import { useLayoutEffect, useRef, type HTMLAttributes } from "react";
import { render, type VNode } from "vue";
import { notifyTailBatch } from "../../perf/tailBatch";

// plan-20261212-1：React 管理受控值和宿主，Vue 只更新内部节点。复用同一个根才能保留拖动和键盘焦点。
export function NaiveHost({ node, coalesceMount = false, ...attrs }: HTMLAttributes<HTMLDivElement> & {
  node: VNode; coalesceMount?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current!;
    return () => render(null, el);
  }, []);
  useLayoutEffect(() => {
    const el = host.current!;
    if (!coalesceMount) { render(node, el); return; }
    // 仅用于静态消息段。将同批虚拟行中的 Vue 写入放在布局读之后、下一帧绘制之前。
    // 旧提交的微任务不得在卸载或更换正文后恢复旧节点。
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || host.current !== el) return;
      render(node, el);
      notifyTailBatch(el);
    });
    return () => { cancelled = true; };
  }, [node, coalesceMount]);
  return <div ref={host} {...attrs} />;
}

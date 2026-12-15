import { useLayoutEffect, useRef, type HTMLAttributes } from "react";
import { render, type VNode } from "vue";

// plan-20261212-1：React 管理受控值和宿主，Vue 只更新内部节点。复用同一个根才能保留拖动和键盘焦点。
export function NaiveHost({ node, ...attrs }: HTMLAttributes<HTMLDivElement> & { node: VNode }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current!;
    return () => render(null, el);
  }, []);
  useLayoutEffect(() => {
    render(node, host.current!);
  }, [node]);
  return <div ref={host} {...attrs} />;
}

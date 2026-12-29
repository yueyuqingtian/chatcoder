/** plan-20261216：多个可替换视图共用一个受审导入。注册、枚举、切回首页都不应触发重模块求值。 */
export type ModuleState<T> =
  | { phase: "idle" | "loading" | "failed" }
  | { phase: "ready"; views: T };

export function createDeferredClient<T>(load: () => Promise<T>) {
  let state: ModuleState<T> = { phase: "idle" };
  const listeners = new Set<() => void>();
  function update(next: ModuleState<T>) {
    state = next;
    for (const notify of [...listeners]) notify();
    if (state.phase === "ready") listeners.clear();
  }
  function start() {
    // 只有新挂载首次请求，或者用户明确重试，才进入这里。失败不在高频更新中反复发请求。
    if (state.phase !== "idle" && state.phase !== "failed") return;
    update({ phase: "loading" });
    Promise.resolve().then(load).then(
      views => update({ phase: "ready", views }),
      () => update({ phase: "failed" }),
    );
  }
  return {
    read: () => state,
    subscribe(notify: () => void) {
      if (state.phase === "ready") return () => {};
      listeners.add(notify);
      if (state.phase === "idle") start();
      return () => { listeners.delete(notify); };
    },
    retry() { if (state.phase === "failed" && listeners.size) start(); },
  };
}

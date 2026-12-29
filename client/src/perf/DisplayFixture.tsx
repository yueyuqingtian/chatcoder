/** 仅测试构建：保留完整真实组件树，把唯一可调用的窗口信息服务替换为计数桩。 */
import { DisplayExtension } from "../plugins/dsh/DisplayExtension";
import type { DisplayHost } from "../plugins/dsh/DisplayAddon";

export function displayFixture() {
  const stats = { mounted: 0, unmounted: 0, reads: 0, aborted: 0 };
  const host: DisplayHost = {
    lifecycle(phase) { stats[phase]++; },
    async read(method, signal) {
      if (method !== "display.snapshot") throw new Error("未授予此服务");
      stats.reads++;
      await new Promise(resolve => window.setTimeout(resolve, stats.reads === 1 ? 5 : 1200));
      if (signal.aborted) { stats.aborted++; signal.throwIfAborted(); }
      return { dark: true, motionReduced: true, width: 1401, height: 902 };
    },
  };
  Object.assign(window, { displayStats: () => ({ ...stats }) });
  return <div className="settings-card-stack sc-stack"><DisplayExtension host={host} /></div>;
}

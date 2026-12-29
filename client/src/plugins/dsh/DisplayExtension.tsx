/** 单独的设置扩展容器：随设置页卸载，不污染应用注册表。 */
import * as React from "react";
import { DISPLAY_SLOT, DSH_RELEASE } from "../../../../frontend/src/core/dsh";
import { WebKernel } from "../../../../frontend/src/core/slots";
import { Section, CardRow, Switch } from "../../components/ui";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { displayModules } from "./displayModules";
import { DisplayContext, windowDisplay, type DisplayHost } from "./DisplayAddon";

const preference = "chatcoder.display-card.v1";
export function DisplayExtension({ host = windowDisplay }: { host?: DisplayHost }) {
  const [enabled, setEnabled] = React.useState(() => {
    try { return localStorage.getItem(preference) !== "off"; } catch { return true; }
  });
  const [kernel] = React.useState(() => new WebKernel({ react: React }));
  const [error, setError] = React.useState(false);
  const version = React.useSyncExternalStore(kernel.slots.subscribe, () => kernel.slots.version(DISPLAY_SLOT));
  React.useEffect(() => {
    if (!enabled) return;
    try {
      setError(false);
      return kernel.boot(displayModules());
    } catch { setError(true); }
  }, [enabled, kernel]);
  function toggle(value: boolean) {
    try { localStorage.setItem(preference, value ? "on" : "off"); } catch { /* 仅本次生效 */ }
    setEnabled(value);
  }
  const root = enabled && kernel.slots.resolve("root")[0];
  const items = root ? kernel.slots.resolveChild(root, DISPLAY_SLOT) : [];
  return <Section>
    <CardRow title="显示检查卡片" desc={error ? "卡片加载失败，请重新启用。" : "由本地扩展提供，仅在点击检查时读取窗口信息。"}>
      <Switch checked={enabled} onChange={toggle} aria-label="显示检查卡片" />
    </CardRow>
    <DisplayContext.Provider value={host}>
      {items.length > 0 && <div data-slot={DISPLAY_SLOT} data-dsh-release={DSH_RELEASE}>{items.map(item => {
        const Card = item.component as React.ComponentType;
        return <ErrorBoundary key={item.id} variant="panel" resetKey={version}>
          <div data-slot-item={item.id} data-slot-id={item.id} data-plugin={item.owner}><Card /></div>
        </ErrorBoundary>;
      })}</div>}
    </DisplayContext.Provider>
  </Section>;
}

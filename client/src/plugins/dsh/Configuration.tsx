/** 本地安装目录的设置使用真实 settings.section 管线，而不向界面模块传递桌面 API。 */
import * as React from "react";
import { h } from "vue";
import { SETTINGS_MODULE, type ReviewedSettingsAddon } from "../../../../frontend/src/core/dsh";
import { createReviewedPages, selectReviews, type Page } from "../../../../frontend/src/installed/reviewedPages";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { action, choice, row } from "../../../../frontend/src/plugins/settingRows";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { Dialog } from "../../components/ui";
import type { DesktopPlugin } from "../settings/useCordisDesk";
import { reviewedPackages, type Client, type Settings, type Config } from "./ReviewedPackages";

type Level = "12" | "24" | "48";

const preference = "chatcoder.dsh.catalog-size.v1";
const Size = React.createContext<{ size: Level; edit(value: Level): void; status: string } | null>(null);
const sectionId = "chatcoder.catalog";
const levels: [Level, string][] = [["12", "12 条"], ["24", "24 条"], ["48", "48 条"]];
function savedSize(): Level {
  try {
    const value = localStorage.getItem(preference);
    if (value === "24" || value === "48") return value;
  } catch { /* 本地存储不可用时仍可浏览。 */ }
  return "12";
}

function CatalogOptions({ close }: Settings) {
  const model = React.useContext(Size);
  if (!model) return null;
  const node = h(WorkbenchTheme, null, { default: () => [
    row("每页展示", "只影响当前设备的第三方插件目录。", choice("每页展示", model.size, levels, model.edit)),
    h("div", { class: "wb-setting-actions" }, [
      h("span", { role: "status" }, model.status),
      action("完成", close, false, true),
    ]),
  ] });
  return <NaiveHost node={node} />;
}

const catalog: ReviewedSettingsAddon<Client> = {
  manifest: {
    name: "@chatcoder/catalog-preferences",
    exports: { "./client": "./lib/client.js" },
    dsh: { client: { platform: "web", inject: [SETTINGS_MODULE] } },
  },
  grants: [{ name: "settings.section", id: sectionId }],
  factory: () => ({
    inject: ["slots"],
    apply(ctx) {
      return ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section", id: sectionId, label: () => "列表设置", order: 100,
      }, CatalogOptions));
    },
  }),
};

function render(item: Page<Client>) {
  if ("close" in item.props) {
    const Section = item.component as React.ComponentType<Settings>;
    return <Section {...item.props} />;
  }
  const Config = item.component as React.ComponentType<Config>;
  return <Config {...item.props} />;
}

export function useClientConfiguration(detail: DesktopPlugin | undefined, rows: readonly DesktopPlugin[]) {
  const selection = React.useMemo(() => selectReviews(reviewedPackages, rows), [rows]);
  const { pages, invalid } = React.useMemo(() => {
    const core = [{ addon: catalog }];
    try {
      return { pages: createReviewedPages<Client>([...core, ...selection.accepted], { react: React }), invalid: false };
    } catch {
      return { pages: createReviewedPages<Client>(core, { react: React }), invalid: true };
    }
  }, [selection.revision]);
  const version = React.useSyncExternalStore(pages.subscribe, pages.version);
  const [error, setError] = React.useState(false);
  React.useEffect(() => {
    setError(false);
    try { return pages.boot(); }
    catch { setError(true); }
  }, [pages]);
  const [size, setSize] = React.useState(savedSize);
  const [status, setStatus] = React.useState("");
  const [active, open] = React.useState<{ owner: string; id: string; target?: string }>();
  const close = React.useCallback(() => { open(undefined); setStatus(""); }, []);
  const sections = React.useMemo(() => pages.settingsPages(close), [pages, close, version]);
  const target = detail && JSON.stringify([detail.id, detail.name, detail.version, detail.dir]);
  const configs = detail?.status === "loaded" && detail.version
    ? pages.packagePages(detail.name, detail.version, close) : [];
  const selected = active && (active.target === undefined ? sections : active.target === target ? configs : [])
    .find(page => page.id === active.id && page.owner === active.owner);
  React.useEffect(() => { if (active && !selected) close(); }, [active, selected, close]);
  function edit(value: Level) {
    if (!levels.some(([id]) => id === value)) return;
    setSize(value);
    try { localStorage.setItem(preference, value); setStatus("已保存"); }
    catch { setStatus("无法保存，仅本次生效。"); }
  }
  function controls(items: Page<Client>[], key?: string) {
    return items.map(({ id, owner, label }) => ({
      id: JSON.stringify([owner, id]), label, open: () => open({ id, owner, target: key }),
    }));
  }
  const dialog = <Dialog open={!!selected} title={selected?.label || "插件设置"} width={500} onClose={close}>
    {selected && <div data-slot-item={selected.id} data-plugin={selected.owner}>
      <ErrorBoundary variant="panel" resetKey={version + selected.id}>
        <Size.Provider value={{ size, edit, status }}>{render(selected)}</Size.Provider>
      </ErrorBoundary>
    </div>}
  </Dialog>;
  return { size: Number(size), sections: controls(sections), configs: controls(configs, target), dialog, error: error || invalid };
}

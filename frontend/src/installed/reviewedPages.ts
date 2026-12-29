/** 按 DSH dsh-v0.3.0-rc.2 收集已经审阅并静态链接的设置入口，不按安装目录加载代码。 */
import { PLUGIN_MANAGER_MODULE, SETTINGS_MODULE, reviewedSettingsLinker, type ReviewedSettingsAddon } from "../core/dsh";
import { WebKernel, type ClientPlugin } from "../core/slots";

export type Registration<T> = {
  addon: ReviewedSettingsAddon<T>;
  // 仅匹配随构建审过的确切包版本。只读桌面状态不能自己声明浏览器授权。
  bundles?: readonly { pkg: string; version: string; rows?: readonly { id: string; label: string }[] }[];
};
export type Page<T> = {
  owner: string;
  id: string;
  label: string;
  component: T;
  props: { close: () => void } | { view: "page" | "summary" };
};

type Installed = { name: string; id: string; version: string | null; status: string; dir: string };

/** 安装状态只用于减小编译时的授权集合。重名、未加载、版本不合均不授予入口。 */
export function selectReviews<T>(approved: readonly Registration<T>[], installed: readonly Installed[]) {
  const accepted: Registration<T>[] = [];
  if (!approved.length) return { accepted, revision: "" };
  const catalog = new Map<string, Installed | null>();
  for (const item of installed) catalog.set(item.name, catalog.has(item.name) ? null : item);
  const active: [number, string, string, string][] = [];
  approved.forEach(({ addon, bundles }, index) => {
    const available = bundles?.filter(({ pkg, version }) => {
      const item = catalog.get(pkg);
      if (!item?.id || !item.dir || item.status !== "loaded" || !version || item.version !== version) return false;
      active.push([index, item.id, version, item.dir]);
      return true;
    });
    if (available?.length) accepted.push({ addon, bundles: available });
  });
  // 不把桌面路径或状态传给界面模块；只用此签名区分是否需释放并重挂。
  return { accepted, revision: JSON.stringify(active) };
}

const section = "settings.section";
const view = "settings.section.view";
const bundle = "plugins.bundle.config";
const row = "plugins.row.config";

function ownerModule(name: string, init: ClientPlugin["activate"]): ClientPlugin {
  return {
    manifest: { name, exports: { "./client": "./lib/client.js" },
      dsh: { client: { platform: "web", immediately: true } } },
    activate: init,
  };
}

export function createReviewedPages<T>(entries: readonly Registration<T>[], platform: Record<string, unknown>) {
  const kernel = new WebKernel(platform);
  const slots = kernel.slots;
  const link = reviewedSettingsLinker(entries.map(item => item.addon));
  const directory = entries.map(item => ({
    plugin: link(item.addon),
    bundles: (item.bundles ?? []).map(b => ({ ...b, rows: b.rows?.map(r => ({ ...r })) ?? [] })),
  }));
  const settings = ownerModule(SETTINGS_MODULE, ({ slots }) => {
    slots.declare(section, "list");
    const cache = new Map<string, ReturnType<typeof slots.resolve>[number] | null>();
    let version = -1;
    slots.registerFactory(view, ({ id, close }) => {
      if (typeof id !== "string" || typeof close !== "function") return;
      if (version !== slots.version(section)) {
        version = slots.version(section);
        cache.clear();
        for (const item of slots.resolve(section)) cache.set(item.id, cache.has(item.id) ? null : item);
      }
      const item = cache.get(id);
      if (!item) return;
      const label = item.metadata?.label;
      const title = typeof label === "function" ? label() : label;
      if (typeof title !== "string" || !title.trim()) return;
      return { owner: item.owner, id, label: title, component: item.component as T, props: { close } };
    });
  });
  const manager = ownerModule(PLUGIN_MANAGER_MODULE, ({ slots }) => {
    slots.declare(bundle, "keyed");
    slots.declare(row, "keyed");
  });

  function settingsPages(close: () => void) {
    const result: Page<T>[] = [];
    for (const item of slots.resolve(section)) {
      try {
        const page = slots.renderFactorySlot<Page<T> | undefined>(view, { id: item.id, close });
        if (page) result.push(page);
      } catch { /* 单项标签失效不能使整个设置面板白屏。 */ }
    }
    return result;
  }

  function packagePages(pkg: string, version: string, close: () => void) {
    const pages: Page<T>[] = [];
    let sections: Page<T>[] | undefined;
    for (const { plugin, bundles } of directory) {
      const owner = plugin.manifest.name;
      const approved = bundles.find(item => item.pkg === pkg && item.version === version);
      if (!approved) continue;
      const config = slots.resolve(bundle, pkg).find(item => item.owner === owner);
      if (config) {
        pages.push({ owner, id: bundle + ":" + pkg, label: "插件配置", props: { view: "page" },
          component: config.component as T });
      } else if (owner === pkg && !approved.rows.length) {
        sections ??= settingsPages(close);
        pages.push(...sections.filter(item => item.owner === owner));
      }
      for (const target of approved.rows) {
        const key = pkg + "#" + target.id;
        const item = slots.resolve(row, key).find(item => item.owner === owner);
        if (!item) continue;
        pages.push({ owner, id: row + ":" + key, label: target.label,
          props: { view: "page" }, component: item.component as T });
      }
    }
    return pages;
  }

  return {
    boot: () => kernel.boot([settings, manager, ...directory.map(item => item.plugin)]),
    settingsPages, packagePages,
    subscribe: slots.subscribe,
    version: () => [section, view, bundle, row].map(name => slots.version(name)).join(":"),
  };
}

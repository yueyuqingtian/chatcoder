/** 只进入 reading-config.mjs 的独立测试构建；绝不注入普通应用或把测试包当外部授权。 */
import type { Client, Settings, Config } from "../../../client/src/plugins/dsh/ReviewedPackages";
import type { Registration } from "../../src/installed/reviewedPages";
import { SETTINGS_MODULE, PLUGIN_MANAGER_MODULE } from "../../src/core/dsh";

const pkg = "@chatcoder-qa/chapter-count";
const section = { name: "settings.section", id: "chapter.display" } as const;
const bundle = { name: "plugins.bundle.config", key: pkg } as const;
const row = { name: "plugins.row.config", key: pkg + "#reading" } as const;
const trace = (kind: string) => window.dispatchEvent(new CustomEvent("chapter-fixture", { detail: kind }));

export const reviewedPackages: readonly Registration<Client>[] = [{
  bundles: [{ pkg, version: "1.2.3", rows: [{ id: "reading", label: "章节显示" }] }],
  addon: {
    manifest: {
      name: pkg, exports: { "./client": "./client.mjs" },
      dsh: { client: { platform: "web", inject: [SETTINGS_MODULE, PLUGIN_MANAGER_MODULE] } },
    },
    grants: [section, bundle, row],
    factory(require) {
      const React = require("react") as typeof import("react");
      const h = React.createElement;
      function Entry({ close }: Settings) {
        return h("button", { onClick: close }, "返回阅读列表");
      }
      function preference(key: string, unit: string) {
        return function Setting({ view }: Config) {
          const [value, set] = React.useState(() => localStorage.getItem(key) ?? "");
          return h("div", { "data-mode": view }, [
            h("button", { key: "apply", onClick() {
              localStorage.setItem(key, unit);
              set(unit);
            } }, "采用" + unit),
            h("output", { key: "result", role: "status" }, value || "未设置"),
          ]);
        };
      }
      return {
        inject: ["slots"],
        apply(ctx) {
          trace("mount");
          ctx.slots.inject(section.name, () => ctx.slots.register({
            ...section, order: 30, label: "阅读选项",
          }, Entry));
          ctx.slots.inject(bundle.name, () => ctx.slots.register(bundle, preference("fixture.bundle", "书签")));
          ctx.slots.inject(row.name, () => ctx.slots.register(row, preference("fixture.row", "章")));
          return () => { trace("release"); };
        },
      };
    },
  },
}];

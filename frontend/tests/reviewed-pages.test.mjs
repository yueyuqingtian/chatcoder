import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { buildSync } = require("esbuild");
const modules = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/installed/reviewedPages.ts", import.meta.url))],
  bundle: true, format: "esm", write: false, platform: "node", target: "es2022",
});
const { createReviewedPages, selectReviews } = await import("data:text/javascript;base64," +
  Buffer.from(modules.outputFiles[0].contents).toString("base64"));

const plugin = "@demo/reading";
const base = "@deepseek-ai/dsh-client-ui-settings";
const manager = "@deepseek-ai/dsh-client-ui-plugin-manager";
const section = { name: "settings.section", id: "reading" };
const bundle = { name: "plugins.bundle.config", key: plugin };
const row = { name: "plugins.row.config", key: plugin + "#measure" };

function fixture(options = {}) {
  const events = [];
  const registers = options.registers ?? [section, bundle, row];
  const addon = {
    manifest: { name: plugin, dsh: { client: { platform: "web", inject: [base, manager] } },
      exports: { "./client": "./lib/client.js" } },
    grants: registers,
    factory: () => ({
      inject: ["slots"],
      apply(ctx) {
        events.push("boot");
        for (const slot of registers) {
          ctx.slots.inject(slot.name, () => ctx.slots.register({
            ...slot, order: slot.id === "top" ? 7 : 12,
            label: () => {
              if (slot.id === "fault") throw Error("仅模拟单项标签失败");
              return slot.id === "top" ? "首页" : "阅读体验";
            },
          }, owner => owner));
        }
        return () => events.push("dispose");
      },
    }),
  };
  return { events, addon, entry: { addon, bundles: [{
    pkg: plugin, version: "1.0", rows: options.rows ?? [{ id: "measure", label: "页宽" }],
  }] } };
}

test("设置分区按顺序挂载，单项标签异常不影响其他项；处理 close 与热释放", () => {
  const { entry, events } = fixture({ registers: [section, { ...section, id: "fault" }, { ...section, id: "top" }] });
  const client = createReviewedPages([entry], {});
  const old = client.version();
  const boot = client.boot();
  const close = () => events.push("close");
  const pages = client.settingsPages(close);
  assert.deepEqual(pages.map(p => p.label), ["首页", "阅读体验"]);
  assert.deepEqual(pages[0].component(pages[0].props), { close });
  pages[1].props.close();
  assert.notEqual(old, client.version());
  boot();
  boot();
  assert.equal(client.settingsPages(close).length, 0);
  const again = client.boot();
  assert.equal(client.settingsPages(close).length, 2);
  again();
  assert.deepEqual(events, ["boot", "close", "dispose", "boot", "dispose"]);
});

test("插件配置严格匹配已审阅的包名、版本和行 id，未知包及卸载不生成入口", () => {
  const { entry } = fixture();
  const client = createReviewedPages([entry], {});
  const off = client.boot();
  const close = () => {};
  const pages = client.packagePages(plugin, "1.0", close);
  assert.deepEqual(pages.map(p => p.label), ["插件配置", "页宽"]);
  for (const item of pages) {
    assert.equal(item.owner, plugin);
    assert.deepEqual(item.component(item.props), { view: "page" });
  }
  assert.deepEqual(client.packagePages("@demo/other", "1.0", close), []);
  assert.deepEqual(client.packagePages(plugin, "1.1", close), []);
  off();
  assert.deepEqual(client.packagePages(plugin, "1.0", close), []);
});

test("安装状态只提供匹配依据；没有已确认行时不会凭空增加配置页", () => {
  const unsupported = fixture({ registers: [row], rows: [{ id: "font", label: "字体" }] });
  const client = createReviewedPages([unsupported.entry], {});
  const off = client.boot();
  assert.deepEqual(client.packagePages(plugin, "1.0", () => {}), []);
  off();
  const sectionOnly = fixture({ registers: [section], rows: [] });
  const other = createReviewedPages([sectionOnly.entry], {});
  const release = other.boot();
  assert.deepEqual(other.packagePages(plugin, "1.0", () => {}).map(p => p.label), ["阅读体验"]);
  release();
});

test("安装清单只能缩小预审集合；未载入、重名、错版均不初始化，换目录触发释放", () => {
  const { entry, events } = fixture();
  const link = [{ ...entry, bundles: [...entry.bundles, { pkg: "@demo/other", version: "1.0" }] }];
  const active = { name: plugin, version: "1.0", status: "loaded", dir: "book", id: "book" };
  const pick = rows => selectReviews(link, rows);
  for (const rows of [[], [active, { ...active, id: "other" }], [{ ...active, status: "disabled" }],
    [{ ...active, version:"1.1" }], [{ ...active, dir: "" }], [{ ...active, status:"failed" }]]) {
    assert.deepEqual(pick(rows).accepted, []);
  }
  assert.deepEqual(selectReviews([], [active]).accepted, []);
  assert.deepEqual(events, []);
  const selected = pick([active]);
  assert.deepEqual(selected.accepted, [entry]);
  assert.equal(selected.revision, pick([active, { ...active, name: "@demo/unknown" }]).revision);
  assert.notEqual(selected.revision, pick([{ ...active, dir: "book2" }]).revision);
  const service = createReviewedPages(selected.accepted, {});
  const release = service.boot();
  assert.equal(service.packagePages(plugin, "1.0", () => {}).length, 2);
  release();
  assert.deepEqual(events, ["boot", "dispose"]);
});

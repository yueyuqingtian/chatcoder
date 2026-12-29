import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../src");
const read = rel => fs.readFileSync(path.join(srcRoot, rel), "utf8");

test("settingRows.css is eagerly imported before design/index.css", () => {
  const styles = read("native/styles.ts");
  const rowsIdx = styles.indexOf('import "../plugins/settingRows.css"');
  const designIdx = styles.indexOf('import "../design/index.css"');
  assert.ok(rowsIdx !== -1, "styles.ts must eagerly import ../plugins/settingRows.css");
  assert.ok(designIdx !== -1 && rowsIdx < designIdx, "settingRows.css must load before design/index.css so design overrides keep winning");

  const css = read("plugins/settingRows.css");
  const rule = css.match(/\.wb-setting-row,\s*\.wb-setting-actions\s*\{([^}]*)\}/);
  assert.ok(rule, "settingRows.css must define .wb-setting-row, .wb-setting-actions");
  assert.match(rule[1], /display\s*:\s*flex\b/);
  assert.match(rule[1], /gap\s*:\s*var\(--sp-2\)/);
});

test("ModelsPage teleports header buttons directly into #native-page-actions", () => {
  const vue = read("features/settings/ModelsPage.vue");
  const match = vue.match(/<Teleport[^>]*to="#native-page-actions"[^>]*>([\s\S]*?)<\/Teleport>/);
  assert.ok(match, "ModelsPage.vue must teleport actions to #native-page-actions");
  assert.doesNotMatch(match[1], /wb-model-actions|wb-setting-actions/, "page actions should sit directly in .ui-page-head-actions for unified 4px toolbar gap");
  assert.match(match[1], /刷新/);
  assert.match(match[1], /添加供应商/);
});

test("Fixed multi-button containers declare flex layout and non-zero gap", () => {
  const checks = [
    ["features/collaboration/CollaborationSettings.vue", /\.co-inline-alert\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*4px 8px/],
    ["installed/InstalledInventory.vue", /\.wb-installed-alert\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*4px 8px/],
    ["installed/ManifestShelf.vue", /class="wb-local-nav"/],
    ["design-support/extension-choices.css", /\.wb-extension\s+\.wb-local-nav\s*\{[^}]*display\s*:\s*inline-flex[^}]*gap\s*:\s*var\(--sp-1\)/],
    ["native-inspector/flow.css", /div\.ni-flow-error\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*4px 8px/],
    ["features/shell/SurfaceBoundary.vue", /\.surface-error-actions\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*8px/],
    ["features/inspector/InspectorAddMenu.vue", /\.ni-menu-pages\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*6px/],
    ["features/settings/UsageRangePicker.vue", /\.usage-drp-head\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*4px/],
    ["native-stream/NativeToolLine.vue", /\.tc-raw-pages\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*6px/],
    ["features/settings/DatabaseSettings.vue", /\.desk-tools\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*4px/],
    ["features/collaboration/AccountLogin.vue", /\.desk-tools\s*\{[^}]*display\s*:\s*flex[^}]*gap\s*:\s*4px/],
  ];
  for (const [rel, pattern] of checks) {
    assert.match(read(rel), pattern, `${rel} must match ${pattern}`);
  }
});

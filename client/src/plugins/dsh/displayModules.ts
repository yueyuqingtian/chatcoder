/** 本地组合：不是外部 Host 签发的图；模块对象只来自本仓库的显式导入。 */
import { DISPLAY_SLOT, SETTINGS_MODULE } from "../../../../frontend/src/core/dsh";
import { scheduleReviewed } from "../../../../frontend/src/core/bootGraph";
import type { ClientPlugin } from "../../../../frontend/src/core/slots";
import { displayAddon, linkApproved } from "./DisplayAddon";

const settings: ClientPlugin = {
  manifest: {
    name: SETTINGS_MODULE,
    exports: { "./client": "./lib/client.js" },
    dsh: { client: { platform: "web", immediately: true } },
  },
  activate({ slots }) {
    slots.declare("root", "single");
    slots.register({
      slot: "root", id: SETTINGS_MODULE, component: SETTINGS_MODULE,
      children: { [DISPLAY_SLOT]: { kind: "list", scope: "root" } },
    });
  },
};

const rev = "chatcoder-display-1";
const base = { id: SETTINGS_MODULE, url: "plugins/local-settings.js", rev, immediately: true };
const card = { id: "@chatcoder/display-card", url: "plugins/local-display.js", rev, inject: [SETTINGS_MODULE] };

export function displayModules() {
  return scheduleReviewed({
    rev, entries: [base, card],
    batches: [
      { phase: "bootstrap", url: base.url, rev, entries: [base.id] },
      { phase: "application", url: card.url, rev, entries: [card.id] },
    ],
  }, {
    rev, platform: ["react"],
    linked: [
      { plugin: settings, url: base.url, rev },
      { plugin: linkApproved(displayAddon), url: card.url, rev },
    ],
  });
}

import type {Component} from "vue";
import DisplayCard from "./DisplayCard.vue";
import {DISPLAY_SLOT,SETTINGS_MODULE,reviewedLinker,type ReviewedAddon} from "../core/dsh";
import {scheduleReviewed} from "../core/bootGraph";
import type {ClientPlugin} from "../core/slots";

const displayAddon:ReviewedAddon<Component>={
  manifest:{name:"@chatcoder/display-card",dsh:{client:{platform:"web",inject:[SETTINGS_MODULE]}},
    exports:{"./client":"./lib/client.js"}},
  factory(){
    return {inject:["slots"],apply(ctx){ctx.slots.inject(DISPLAY_SLOT,()=>ctx.slots.register({
      name:DISPLAY_SLOT,id:"chatcoder.display",order:20},DisplayCard));}};
  }
};
const linkApproved=reviewedLinker([displayAddon]);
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
    rev, platform: [],
    linked: [
      { plugin: settings, url: base.url, rev },
      { plugin: linkApproved(displayAddon), url: card.url, rev },
    ],
  });
}

/** plan-20261216：Vue 3 负责窗口骨架、区域生命周期、主题与首用流程。 */
import { createApp, defineComponent, h, ref, onBeforeUnmount, type Component } from "vue";
import { drawerEscape, useDrawerFocus } from "./core/drawerFocus";
import { useEnglish, WorkbenchTheme } from "./theme";
import { makeBridge, type Target } from "./core/host";
import { desktop, slots } from "./core/slots";
import { localClient } from "./core/plugins";
import { Home } from "./plugins/home";
import { SettingsNavigation } from "./plugins/settingsNavigation";
import "./workbench.css";

const builtin = (name: string, component: Component) => localClient(name, ({ slots: api }) => {
  api.declare(name, "single");
  api.register({ slot: name, id: name, component, priority: 100 });
});

export function mountWorkbench(root: HTMLElement) {
  const bridge = makeBridge();
  const stop = desktop.boot([
    builtin("workbench.home", Home),
    builtin("workbench.settings-navigation", SettingsNavigation),
  ]);
  const Toolbar = (key: Target) => h("div", { class: "wb-pass wb-" + key, key, ref: bridge.ref(key), "data-region": key });
  const Workbench = defineComponent({
    setup() {
      useDrawerFocus(root,bridge);
      const english = useEnglish();
      const revision = ref(0);
      const refresh = () => { revision.value++; };
      const offHome = slots.subscribeTo("workbench.home", refresh);
      const offSettings = slots.subscribeTo("workbench.settings-navigation", refresh);
      function escape(event: KeyboardEvent) {
        const f = bridge.frame.value;
        if ((f?.drawer || f?.layout.toolDrawer) && drawerEscape(event)) f.dismiss();
      }
      window.addEventListener("keydown", escape);
      onBeforeUnmount(() => {
        offHome(); offSettings();
        window.removeEventListener("keydown", escape);
      });
      return () => {
        const f = bridge.frame.value;
        if (!f) return null;
        const { layout, hidden, shown, full, drawer } = f;
        const sheet = layout.toolDrawer;
        const left = hidden ? "0px" : layout.left + "px";
        const right = shown ? full ? "auto" : layout.right + "px" : "0px";
        void revision.value;
        const Start = slots.component<Component>("workbench.home");
        const Settings = slots.component<Component>("workbench.settings-navigation");
        return h("div", {
          class: ["app-shell", "wb-shell", { "rp-shown": shown, "rp-full": full, "sidebar-collapsed": hidden || drawer }],
          "data-wc": f.available ? "panel" : "win", "data-size": layout.density,
          style: { "--pane-w": drawer ? "0px" : left },
        }, [
          Toolbar("overlay"),
          (drawer || sheet) && h("div", { class: "wb-scrim", onClick: f.dismiss, "aria-hidden": "true" }),
          h("div", {
            class: ["app-pane app-pane-left collapsible", { collapsed: hidden, "wb-drawer": drawer }],
            style: { "--left-w": layout.left + "px", width: left, flexBasis: left },
            ref: bridge.ref("left"), "data-region": "left", inert: hidden, tabindex: drawer ? -1 : undefined,
          }, f.settings && Settings ? [h(Settings, { catalog: f.settings, hidden })] : undefined),
          Toolbar("leftGrip"),
          h("div", { class: "app-right" }, [
            h("div", { class: ["app-center", { "wb-tool-covered": sheet }], inert: drawer || full || sheet }, [
              Toolbar("header"),
              h("main", { class: ["app-main", { "right-panel-collapsed": !shown }], "aria-label": english.value ? "Workspace" : "工作区", tabindex: -1 }, [
                f.home && Start
                  ? h(Start, { frame: f, bridge })
                  : h("div", { ref: bridge.ref("main"), class: "wb-pass", "data-region": "main" }),
              ]),
            ]),
            Toolbar("rightGrip"),
            h("div", {
              class: ["app-pane app-pane-right", { collapsed: !shown, fullscreen: full, "wb-inspector-drawer": sheet }],
              tabindex: sheet ? -1 : undefined,
              style: { width: right, flexBasis: right }, "data-region": "right",
              ref: bridge.ref("right"), inert: !shown || drawer,
            }),
          ]),
          Toolbar("mini"), Toolbar("windows"),
        ]);
      };
    },
  });
  const driver = document.createElement("div");
  driver.className = "wb-pass";
  const app = createApp({ render: () => h(WorkbenchTheme, null, { default: () => h(Workbench) }) });
  app.mount(root);
  root.appendChild(driver);
  return { driver, bridge, destroy() { driver.remove(); app.unmount(); stop(); } };
}

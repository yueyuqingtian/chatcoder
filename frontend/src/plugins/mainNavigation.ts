/** 新任务、搜索与导航共用同一套键盘操作；搜索是动作而不是路由。 */
import { h, defineComponent, type PropType } from "vue";
import "./mainNavigation.css";
import { useNavigationPins } from "./navigationPins";
import { glyph, iconGlyph } from "../design/glyph";

export type MainAction = {
  key: string; selected: boolean; label: string; glyph: string;
  shortcut?: string; run(): void;
};

function navigate(e: KeyboardEvent) {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const root = e.currentTarget as HTMLElement;
  const targets = Array.from(root.querySelectorAll<HTMLButtonElement>("button[data-nav]"));
  const active = targets.indexOf(e.target as HTMLButtonElement);
  if (active < 0) return;
  const index = e.key === "Home" ? 0 : e.key === "End" ? targets.length - 1
    : (active + (e.key === "ArrowDown" ? 1 : -1) + targets.length) % targets.length;
  e.preventDefault();
  targets[index]?.focus();
}

function renderItems(items: readonly MainAction[]) {
  const icons:Record<string,()=>ReturnType<typeof glyph>>={
    chat:()=>iconGlyph("compose",16,"newchat"),search:()=>iconGlyph("search"),
    scheduled:()=>iconGlyph("schedule",16,"auto"),skills:()=>iconGlyph("appstoreAdd",16,"ext"),
  };
  return items.map(item => h("button", {
    type:"button",key:item.key,onClick:item.run,
    class:["btn btn-ghost btn-lg btn-block sb-nav-item",{active:item.selected}], "data-nav":item.key,
    "aria-label":item.label,"aria-current":item.selected?"page":undefined,
    "aria-keyshortcuts":item.shortcut?.replace("Ctrl+", "Control+"),
  }, [
    h("span",{class:"sb-nav-icon"},[Object.hasOwn(icons,item.key)?icons[item.key]():glyph(item.key,16,item.glyph)]),
    h("span", { class: "sb-nav-label" }, item.label),
    item.shortcut && h("kbd", { class: "sb-kbd", "aria-hidden": "true" }, item.shortcut),
  ]));
}

// plan-20261219-sidebar：仅在旧壳定制导航开关启用时挂载 pin 监听，避免主侧栏出现重复的搜索/自动化浮层菜单。
const PinnedNavigation = defineComponent({
  name: "PinnedMainNavigation",
  props: {
    items: { type: Array as PropType<MainAction[]>, required: true },
    label: { type: String, required: true },
    en: { type: Boolean, required: true },
  },
  setup(input) {
    const pins = useNavigationPins(input);
    return () => h("div", {
      class: "sb-nav wb-primary", "aria-label": input.label, role: "group", onKeydown: navigate,
    }, [...renderItems(input.items.filter(item => pins.isVisible(item.key))), pins.more()]);
  },
});

export const MainNavigation = defineComponent({
  name: "MainNavigation",
  props: {
    items: { type: Array as PropType<MainAction[]>, required: true },
    label: { type: String, required: true },
    en: { type: Boolean, required: true },
    customizable: { type: Boolean, default: true },
  },
  setup(input) {
    return () => input.customizable
      ? h(PinnedNavigation, { items: input.items, label: input.label, en: input.en })
      : h("div", {
        class: "sb-nav wb-primary is-static", "aria-label": input.label, role: "group", onKeydown: navigate,
      }, renderItems(input.items));
  },
});

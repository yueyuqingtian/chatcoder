import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, type PropType } from "vue";
import { action, row } from "../plugins/settingRows";
import { RoleCatalog, createAction, type Catalog } from "./Library";
import { RoleDialog, type RoleSelection } from "./RoleDialog";
import type { Logos, Role } from "./shared";

export type RoleEntry = {
  role: Role;
  edit(): RoleSelection;
  remove?: () => Promise<void>;
};
export interface DirectoryPort {
  symbol: Logos["symbol"];
  subscribe(receive: () => void): () => void;
  read(): { items: readonly RoleEntry[]; loading: boolean; busy: boolean; warning: string };
  refresh(): void;
  create(): RoleSelection;
  success(message: string): void;
}

export const RoleSettings = defineComponent({
  name: "RoleSettings",
  props: { port: { type: Object as PropType<DirectoryPort>, required: true } },
  setup({ port }, {slots}) {
    const snapshot = shallowRef(port.read());
    const selection = shallowRef<RoleSelection>();
    const region = ref<HTMLElement>();
    let trigger: HTMLElement | null = null;
    let retired = false;
    const update = () => { snapshot.value = port.read(); };
    const stop = port.subscribe(update);
    onMounted(() => port.refresh());
    onBeforeUnmount(() => { retired = true; trigger = null; stop(); });

    function open(begin: () => RoleSelection) {
      if (retired || selection.value || snapshot.value.busy) return;
      trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      selection.value = begin();
    }
    function close(message?: string) {
      if (retired) return;
      selection.value = undefined;
      if (message) port.success(message);
      const previous = trigger;
      trigger = null;
      void nextTick(() => {
        if (selection.value || retired) return;
        const available = previous?.isConnected && !previous.matches(":disabled");
        const focus = available ? previous : region.value?.querySelector<HTMLElement>("input,button:not(:disabled)");
        focus?.focus({ preventScroll: true });
      });
    }

    // 草稿、光标和异步错误均在子组件内。编辑一个字不重建目录，也不把执行提示词放入搜索索引。
    const view = computed<Catalog>(() => {
      const { items, loading, busy } = snapshot.value;
      return {
        symbol: port.symbol, pending: loading,
        items: items.map(({ role, edit, remove }) => ({
          role, disabled: busy,
          edit: () => open(edit),
          remove: role.builtIn || !remove ? undefined :
            () => open(() => ({ kind: "remove", label: role.name, remove })),
        })),
      };
    });
    return () => h("section", {
      ref: region, class: "wb-role-library", "aria-label": "协作角色库", "data-role-library": "vue",
    }, [
      !slots.catalog && row("协作角色库", "配置前端、后端、审查等角色及自定义角色。新建协作或规划编排时，可为不同 Agent 指派对应角色。",
        createAction(port.symbol, () => open(port.create), snapshot.value.busy)),
      snapshot.value.warning && h("div", { class: "co-acct-err", role: "alert" }, [
        snapshot.value.warning, action("重新读取角色", port.refresh, snapshot.value.loading || snapshot.value.busy),
      ]),
      slots.catalog?.({view:view.value,create:()=>open(port.create),busy:snapshot.value.busy}) ?? h(RoleCatalog, { view: view.value }),
      selection.value && h(RoleDialog, { selection: selection.value, close }),
    ]);
  },
});

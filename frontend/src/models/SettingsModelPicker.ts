import {
  computed, defineComponent, h, nextTick, onBeforeUnmount, ref, shallowRef, watch, type PropType,
} from "vue";
import { NButton, NInput, NPopover, NSelect } from "naive-ui";
import { Models, type ModelsView } from "../composer-menus/Models";
import { indexSettingsModels, selectedLabel, type SettingModel, type SettingsModelPort } from "../core/settingsModels";
import "../composer-menus/floats.css";
import "./settingsPicker.css";

const props = {
  models: { type: Array as PropType<SettingModel[]>, required: true },
  value: { type: Number as PropType<number | null>, default: null },
  inherit: { type: String, required: true },
  port: { type: Object as PropType<SettingsModelPort>, required: true },
  pick: { type: Function as PropType<(id: number | null) => void>, required: true },
} as const;

const Choices = defineComponent({
  name: "SettingsModelChoices",
  props: { ...props, close: { type: Function as PropType<() => void>, required: true } },
  setup(p) {
    const panel = ref<HTMLElement>();
    const query = ref(""), provider = ref("");
    const catalog = computed(() => indexSettingsModels(p.models));
    const results = computed(() => catalog.value.search(provider.value, query.value));
    const groups = computed(() => [
      { value: "", label: "全部供应商" },
      ...Array.from(catalog.value.providers.values(), group =>
        ({ value: group.value, label: group.label + " · " + group.count })),
    ]);
    watch(catalog, next => { if (provider.value && !next.providers.has(provider.value)) provider.value = ""; });

    const account = computed(() => {
      const list = catalog.value;
      const key = provider.value || (p.value == null ? "" : list.byId.get(p.value)?.provider);
      if (key) return list.providers.get(key);
      const options = [...list.providers.values()].filter(group => group.creditId != null);
      return options.length === 1 ? options[0] : undefined;
    });
    const credit = shallowRef<number | null>(null), busy = ref(false), issue = ref(false);
    let retired = false, revision = 0;
    async function refresh() {
      const id = account.value?.creditId;
      if (!id || retired || busy.value) return;
      const token = ++revision;
      busy.value = true;
      issue.value = false;
      try {
        const sum = await p.port.credits(id);
        if (token === revision) credit.value = sum;
      } catch {
        if (token === revision) issue.value = true;
      } finally {
        if (token === revision) busy.value = false;
      }
    }
    watch(() => account.value?.creditId, () => {
      ++revision;
      credit.value = null;
      busy.value = false;
      issue.value = false;
      void refresh();
    }, { immediate: true });
    onBeforeUnmount(() => { retired = true; ++revision; });
    function choose(id: number | null) {
      if (retired || (id != null && !catalog.value.byId.has(id))) return;
      if (id !== p.value) p.pick(id);
      p.close();
    }
    const rows = computed<ModelsView>(() => {
      const entries = results.value, all = !provider.value;
      return {
        title: "可用模型", count: entries.length,
        selected: entries.findIndex(row => row.id === p.value),
        get(index) {
          const item = entries[index];
          return { id: item.id, name: all ? item.title : item.name,
            labels: item.labels, pick: () => choose(item.id) };
        },
      };
    });
    function keys(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || !results.value.length) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const target = event.key === "ArrowDown" ? 0 : results.value.length - 1;
        panel.value?.querySelector<HTMLButtonElement>('[data-choice="' + target + '"]')?.focus();
      } else if (event.key === "Enter" && query.value.trim() && results.value.length === 1) {
        event.preventDefault();
        choose(results.value[0].id);
      }
    }
    function credits() {
      const group = account.value;
      if (!group?.creditId) return null;
      const amount = credit.value == null ? "未获取" : credit.value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
      return h("div", { class: "wb-picker-credits" }, [
        h("span", { role: "status" }, group.label + " · " +
          (busy.value ? "积分刷新中…" : issue.value ? "刷新失败" : "积分 " + amount)),
        h(NButton, { size: "tiny", disabled: busy.value, "aria-label": "刷新积分：" + group.label, onClick: refresh },
          { default: () => "刷新" }),
      ]);
    }
    return () => h("div", { ref: panel, class: "wb-settings-model-list", role:"dialog",
      "aria-label":"选择模型",onKeydown:(e:KeyboardEvent)=>{if(e.key==="Escape"){e.stopPropagation();p.close();}} }, [
        h("div", { class: "wb-settings-model-filters" }, [
          h(NInput, { value: query.value, size: "small", clearable: true, autofocus: true,
            inputProps: { "aria-label": "搜索可用模型" }, placeholder: "查找供应商或模型",
            onUpdateValue: (text: string) => { query.value = text; }, onKeydown: keys }),
          h(NSelect, {
            value: provider.value, options: groups.value, size: "small", to:false, filterable: groups.value.length >= 10,
            "aria-label": "按供应商筛选", inputProps: { "aria-label": "按供应商筛选" }, virtualScroll: true,
            onUpdateValue: (value: string) => { provider.value = value; },
          }),
        ]),
        credits(),
        h("div", { class: "wb-settings-model-meta" }, [
          h(NButton, { size: "small", type: p.value == null ? "primary" : "default", secondary: true,
            "aria-pressed": p.value == null, onClick: () => choose(null) }, { default: () => p.inherit }),
          h("span", { role: "status" }, results.value.length + " 个模型"),
        ]),
        results.value.length ? h(Models, { key: JSON.stringify([provider.value, query.value]), view: rows.value }) :
          h("p", { role: "status" }, catalog.value.choices.length ? "没有匹配的模型" : "暂无可用模型，请先配置并启用供应商和模型。"),
      h("div", { class: "wb-settings-model-footer" }, [
        h(NButton, { size: "small", onClick: () => { p.close(); p.port.manage(); } }, { default: () => "管理模型" }),
        h(NButton, { size: "small", onClick: p.close }, { default: () => "取消" }),
      ]),
    ]);
  },
});

/** 未展开时只显示当前选择，不常驻另一个渲染根，也不提前查询积分、挂载菜单或构建大目录。 */
export const SettingsModelPicker = defineComponent({
  name: "SettingsModelPicker",
  props,
  setup(p) {
    const opened = ref(false), wrapper = ref<HTMLElement>();
    const text = computed(() => selectedLabel(p.models, p.value, p.inherit));
    function close() {
      opened.value = false;
      void nextTick(() => wrapper.value?.querySelector("button")?.focus({ preventScroll: true }));
    }
    return () => h("div", { ref: wrapper, class: "wb-settings-model" }, [
      h(NPopover, {show:opened.value,trigger:"click",placement:"bottom-end",flip:true,showArrow:false,
        class:"wb-settings-model-dialog",onUpdateShow:(v:boolean)=>{opened.value=v;}},
        {trigger:()=>h(NButton, { class: "wb-settings-model-trigger", size: "small", block: true,
        "aria-label": text.value, "aria-haspopup": "dialog", "aria-expanded": opened.value,
        },
      { default: () => h("span", text.value) }),
      default:()=>h(Choices, { ...p, close })}),
    ]);
  },
});

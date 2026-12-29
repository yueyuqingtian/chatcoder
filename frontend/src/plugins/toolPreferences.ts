/** 可替换的工具卡偏好。通过白名单命令读写，禁止携带会话或工作区。 */
import { defineComponent, h, onBeforeUnmount, ref, type PropType } from "vue";
import { NButton, NSwitch } from "naive-ui";
import type { AppearanceState, Form, Section } from "../core/appearance";
import "./toolPreferences.css";

export interface PreferenceModel {
  en: boolean;
  form: Form;
  sections: readonly { id: Section; label: string; active: boolean }[];
  sync: AppearanceState["sync"];
  switchForm(next: Form): void;
  toggle(key: Section, next: boolean): void;
  retry(): void;
}

export const ToolPreferences = defineComponent({
  name: "ToolPreferences",
  props: { state: {type: Object as PropType<PreferenceModel>, required:true} },
  setup(props) {
    const root=ref<HTMLElement>();
    let frame=0;
    // 等浮层锚点完成定位；关闭/销毁后不能把用户拉回原窗口。
    const focusCurrent=() => {
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(() => {
        const target=root.value?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
        if (target?.isConnected && target.closest('.tcard-menu[data-state="open"]')) target.focus({preventScroll:true});
      });
    };
    onBeforeUnmount(() => cancelAnimationFrame(frame));
    return () => {
      const m = props.state;
      const t = (zh:string,en:string) => m.en ? en : zh;
      const group = t("默认显示", "Default view");
      const button = (value:Form,label:string) => h(NButton, {
        size:"small", type:m.form===value ? "primary" : "default", secondary:true,
        "aria-pressed":m.form===value, onClick:() => m.switchForm(value),
      }, {default:() => label});
      return h("div",{ref:root,"data-tool-preferences":""},[
        h("div",{class:"tcard-menu-cap"},group),
        h("div",{role:"group","aria-label":group,class:"tool-pref-modes"},[
          button("capsule",t("胶囊","Compact")), button("expanded",t("展开","Expanded")),
        ]),
        h("div",{class:"tcard-menu-cap"},t("栏目默认展开","Expand by default")),
        ...m.sections.map(item => h("div",{class:"tcard-menu-row",key:item.id},[
          h("span",{class:"tcard-menu-label", onClick:() => m.toggle(item.id,!item.active)},item.label),
          h(NSwitch,{
            size:"medium", value:item.active, "aria-label":item.label+t("默认展开"," expanded by default"),
            onUpdateValue:(v:boolean|string|number) => m.toggle(item.id,!!v),
          }),
        ])),
        m.sync==="failed" && h("div",{role:"alert",class:"tool-pref-error"},[
          h("span",t("偏好未同步","Settings not synced")),
          h(NButton,{size:"small","data-preference-retry":"", onClick:()=>{ m.retry();focusCurrent(); }},
            {default:()=>t("重试","Retry")}),
        ]),
      ]);
    };
  },
});

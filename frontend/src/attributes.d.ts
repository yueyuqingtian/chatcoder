import type { AriaAttributes, HTMLAttributes, DefineComponent } from "vue";

// plan-20261217-kernel：Naive 控件透传到原生根元素的辅助技术属性也要受模板类型检查。
declare module "vue" {
  interface GlobalComponents {
    webview: DefineComponent<{partition:"persist:microapp";src:string}>;
  }
  interface ComponentCustomProps extends AriaAttributes {
    onPointerdown?: (event:PointerEvent)=>void;
    role?: HTMLAttributes["role"];
    tabindex?: HTMLAttributes["tabindex"];
  }
}

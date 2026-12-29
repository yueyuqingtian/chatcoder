// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { defineComponent, h } from "vue";
import { Playground } from "../plugins/playground";
import { scopeProp as props } from "../native-desk/contract";

export const playground=defineComponent({
  name:"NativePlayground",props,
  setup({scope}){return ()=>h(Playground,{
    world:document.documentElement.dataset.world??"graphite",
    theme:scope.theme==="system"?(document.documentElement.dataset.theme||"light"):scope.theme,
    restart:"M3 11a9 9 0 1 1 2 7M3 4v7h7",
  });}
});

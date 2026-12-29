// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { defineComponent, h } from "vue";
import { api } from "../../../client/src/api/client";
import type { UsageHost } from "../core/usage";
import { UsageView } from "../plugins/usage";
import { scopeProp as props } from "../native-desk/contract";

export const usage=defineComponent({
  name:"NativeUsage",props,
  setup(){
    const host:UsageHost={stats:api.getUsageStats,records:api.getUsageRecords};
    return ()=>h(UsageView,{host});
  }
});

import { defineAsyncComponent } from "vue";
import type { Entry } from "../../core-plugins/manager";
import { renderer } from "../../core-plugins/render";
import { attachInspector } from "./bridge";
import { startInspector } from "./controller";

export const harness:Entry={
  manifest:{id:"harness.compat",version:"1.1.0",engineRange:"^1",scope:"window",
    requires:[{id:"core.render",major:1}],capabilities:[renderer]},
  activate(ctx){
    const host=ctx.use(renderer);
    const view=defineAsyncComponent(()=>import("./InspectManifest.vue"));
    // 所有入口共用同一撤销信号。装配失败也由 Manager 回滚，不依赖 Vue 过渡结束。
    attachInspector(host,startInspector(ctx.signal));
    ctx.defer(host.contribute("harness.manifest",view));
  },
};

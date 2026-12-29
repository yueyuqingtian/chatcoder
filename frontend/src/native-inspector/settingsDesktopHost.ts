// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { defineComponent, h } from "vue";
import { api } from "../../../client/src/api/client";
import { collabSettingsWriter } from "../../../client/src/components/settings/collabSettingsWriter";
import { desktopSettings, type DesktopCfg, type DesktopHost } from "../core/desktop";
import { DesktopSettings } from "../plugins/desktop";
import { scopeProp as props } from "../native-desk/contract";

const writer=collabSettingsWriter<DesktopCfg>(async patch=>{await api.setGlobalSettings(patch);});
export const desktop=defineComponent({
  name:"NativeDesktop",props,
  setup({scope}){
    const en=scope.language==="en";
    const host:DesktopHost={
      writer,t:scope.t,en,
      load:async signal=>desktopSettings(await api.getGlobalSettings(signal)),
      failed:()=>scope.notify(scope.t("dp.save_fail",{error:en?"Check settings.":"请核对配置。"})),
      status:api.getDesktopStatus,probe:api.probeDesktop,listModels:api.listModels,
      recipes:api.listDesktopRecipes,add:api.createDesktopRecipe,update:api.updateDesktopRecipe,
      remove:api.deleteDesktopRecipes,clear:api.deleteAllDesktopRecipes,
      export:api.exportDesktopRecipes,import:api.importDesktopRecipes,
    };
    return ()=>h(DesktopSettings,{host});
  }
});

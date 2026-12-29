import { h } from "vue";
import { useMemo } from "react";
import { api } from "../../api/client";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { desktopSettings,type DesktopCfg,type DesktopHost } from "../../../../frontend/src/core/desktop";
import { DesktopSettings } from "../../../../frontend/src/plugins/desktop";
import { collabSettingsWriter } from "../../components/settings/collabSettingsWriter";
import { useI18n } from "../../store/i18n";
import { notify } from "../../store/toast";

const writer=collabSettingsWriter<DesktopCfg>(async patch=>{await api.setGlobalSettings(patch);});
export default function Desktop(){
  const {language,t}=useI18n();
  const node=useMemo(()=>{
    const host:DesktopHost={
      writer,t,en:language==="en",
      load:async signal=>desktopSettings(await api.getGlobalSettings(signal)),
      failed:()=>notify.error(t("dp.save_fail",{error:language==="en"?"Check settings.":"请核对配置。"})),
      status:api.getDesktopStatus,probe:api.probeDesktop,
      recipes:api.listDesktopRecipes,add:api.createDesktopRecipe,update:api.updateDesktopRecipe,
      remove:api.deleteDesktopRecipes,clear:api.deleteAllDesktopRecipes,
      export:api.exportDesktopRecipes,import:api.importDesktopRecipes,
    };
    return h(WorkbenchTheme,null,{default:()=>h(DesktopSettings,{host,key:language})});
  },[language]);
  return <NaiveHost node={node}/>;
}

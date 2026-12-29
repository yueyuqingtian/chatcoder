/** 已安装页暂时用旧宿主挂载；实际表单和连接器收据视图全部来自 SFC。 */
import {h} from "vue";
import MarketImportDialog from "./MarketImportDialog.vue";
import MarketDetail from "./MarketDetail.vue";
import type {Detail,ImportForm} from "./contract";
export function importForm(form:ImportForm){
  const key=form.which==="connector"?"connector":form.which;
  return h(MarketImportDialog,{form,key});
}

export const details=(v:Detail)=>h(MarketDetail,{v});

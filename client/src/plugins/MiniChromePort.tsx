/** 按需模块：只暴露当前小窗标题、锚点和有限操作。 */
import { h } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { GLYPHS } from "../components/icons";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { MiniEntry,MiniHeader,type MiniEntryModel,type MiniHeaderModel } from "../../../frontend/src/plugins/miniChrome";
import { createViews } from "./viewSlots";

const views=createViews("workbench.mini-chat",{entry:MiniEntry,heading:MiniHeader});
if(import.meta.hot)import.meta.hot.dispose(views.dispose);

export function MiniEntryPort(props:Omit<MiniEntryModel,"message">){
  const Entry=views.useView("entry");
  return <NaiveHost className="wb-pass"
    node={h(WorkbenchTheme,null,{default:()=>h(Entry,{model:{...props,message:GLYPHS.message}})})}/>;
}

export function MiniHeadPort(props:Omit<MiniHeaderModel,"message"|"pin"|"minus">){
  const Heading=views.useView("heading");
  return <NaiveHost className="wb-pass" node={h(WorkbenchTheme,null,{default:()=>h(Heading,{
    model:{...props,message:GLYPHS.message,pin:GLYPHS.pushpin,minus:GLYPHS.minus},
  })})}/>;
}

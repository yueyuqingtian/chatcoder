/** 工作表插件只接受同一来源的只读查询。用户切换资源时外层 key 强制卸载并取消旧读取。 */
import { h } from "vue";
import { previewApi, type PreviewSource } from "../../api/client";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { wheelZoom } from "../../components/panel/wordZoom";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { SheetPreview, type SheetReader } from "../../../../frontend/src/panels/Spreadsheet";
import { createViews } from "../viewSlots";

const views=createViews("workbench.resource-sheet",{preview:SheetPreview});
if(import.meta.hot)import.meta.hot.dispose(views.dispose);

export default function Spreadsheet({source}:{source:PreviewSource}){
  const View=views.useView("preview");
  const read:SheetReader={
    book:signal=>previewApi.workbook(source,signal),
    tile:(name,row,col,signal)=>previewApi.region(source,name,row,col,signal,true),
    wheel:wheelZoom,
  };
  return <NaiveHost className="wb-panel-region" node={h(WorkbenchTheme,null,{
    default:()=>h(View,{key:JSON.stringify(source),read}),
  })}/>;
}

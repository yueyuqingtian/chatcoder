/** 只读文件预览。没有确认或撤销接口；外层保留会话归属校验和原提交行为。 */
import { useMemo } from "react";
import { h } from "vue";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { ReviewFiles,ReviewDiff,type ReviewRow } from "../../../frontend/src/plugins/undoReview";
import { rollbackRows,type CompareFile } from "../../../frontend/src/core/rollbackRows";
import { NaiveHost } from "../components/ui/NaiveHost";
import type { RollbackFileRow } from "../components/chat/RollbackFileGroups";
import { splitFilePath } from "../components/chat/FileBadge";
import { GLYPHS } from "../components/icons";
import { createViews } from "./viewSlots";

const views=createViews("workbench.undo-review",{files:ReviewFiles,difference:ReviewDiff});
if(import.meta.hot)import.meta.hot.dispose(views.dispose);

export function UndoReviewPort<T extends RollbackFileRow>({files,showAction,read}:{
  files:T[];
  showAction:boolean;
  read?:(source:T)=>CompareFile;
}){
  const Files=views.useView("files");
  const difference=views.useView("difference");
  const rows=useMemo(()=>files.map((file,id):ReviewRow=>({
    id,...splitFilePath(file.path),action:file.action==="delete"?"delete":"restore",
    reason:file.conflict?(file.reason||"无法校验文件状态"):undefined,
    read:!file.conflict&&read?()=>rollbackRows(read(file)):undefined,
  })),[files,read]);
  return <NaiveHost className="wb-pass" node={h(WorkbenchTheme,null,{default:()=>h(Files,{
    model:{rows,showAction,fileIcon:GLYPHS.fileText,difference},
  })})}/>;
}

import { h, type VNodeChild } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { PROJECT_COLORS, projectColorVar } from "../components/project/projectMeta";
import { PROJECT_ICON_DEFS } from "../components/project/projectIconData";
import { fileGlyph } from "./fileGlyph";
import { projectGlyph } from "./rowGlyph";
import { glyph } from "../../../frontend/src/plugins/rowTip";
import { FolderList, type BrowserProps } from "../../../frontend/src/workspace-dialogs/Folders";
import { actions, fields, source, type Actions, type Fields, type Source } from "../../../frontend/src/workspace-dialogs/Project";

export const oldWorkspace=()=>new URLSearchParams(window.location.search).get("legacy")==="1";
const palette={icons:PROJECT_ICON_DEFS,colors:PROJECT_COLORS,swatch:projectColorVar,
  symbol:(key:string,size:number)=>glyph(projectGlyph(key,size))};
export function workspaceNode(draw:()=>VNodeChild,extra="",flat=true){
  return <NaiveHost className={"wb-workspace-part "+extra} style={flat?{display:"contents"}:undefined}
    data-workspace-renderer="vue" node={h(WorkbenchTheme,null,{default:draw})}/>;
}
export function WorkspaceFooter(p:Actions){
  return workspaceNode(()=>actions(p),"wb-workspace-actions");
}
export function ProjectPicker(p:Source){
  return workspaceNode(()=>source(p,fileGlyph(p.path,true,false,20)));
}
export function ProjectFields(p:Fields){
  return workspaceNode(()=>fields(p,palette),"wb-project-fields");
}
export function WorkspaceFolders(p:Omit<BrowserProps,"icon">){
  return workspaceNode(()=>h(FolderList,{view:{...p,icon:(name:string)=>fileGlyph(name,true)}}),"wb-source-folders");
}

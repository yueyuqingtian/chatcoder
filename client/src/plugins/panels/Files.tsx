import { h, type VNode } from "vue";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { PointMenuPort } from "../PointMenuPort";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { toolbar, treeRows, previewHead, createFields, type Command, type FileRow } from "../../../../frontend/src/panels/Files";
import { FileTreePanel as SharedFiles, type FileViews } from "../../components/panel/FileTreePanel";
import { pathKey, type FileTreePanelInput } from "../../components/panel/FileTreePanel.shared";
import { usePanelStore } from "../../store/panel";
import { fileGlyph as icon } from "../fileGlyph";
import { GLYPHS } from "../../components/icons";
import { PROJECT_ICON_DEFS } from "../../components/project/projectIconData";
import { projectColorVar, projectIconKey } from "../../components/project/projectMeta";

const glyphs=new Map(PROJECT_ICON_DEFS.map(d=>[d.key,d.glyph]));
function projectIcon(icon?:string|null,color?:string|null){
  const glyph=glyphs.get(projectIconKey(icon))??PROJECT_ICON_DEFS[0].glyph;
  return h("span",{class:"proj-ic",style:{width:"16px",height:"16px","--proj-c":projectColorVar(color)},"aria-hidden":true},[
    h("svg",{width:16,height:16,viewBox:"0 0 24 24",stroke:"currentColor",fill:"none","stroke-width":1.7,
      "stroke-linecap":"round","stroke-linejoin":"round"},[h("path",{d:GLYPHS[glyph]})]),
  ]);
}
function region(create:()=>VNode){
  return <NaiveHost className="wb-file-content" node={h(WorkbenchTheme,null,{default:create})}/>;
}

/** React 的导航钩子只拥有副作用、虚拟窗口测量与原生入口。Vue 仅订阅当前可见窗口。 */
const views:FileViews={
  pointMenu: PointMenuPort,
  toolbar(nav){
    const s=nav.fromSelection;
    return region(()=>toolbar({
      root:s.projectRoot,remote:nav.remoteSearch,active:!!s.previewPath,hidden:s.showHidden,filter:s.filter,
      extension:s.extension,scope:s.searchMode,changeScope:s.setSearchMode,changeExtension:s.setExtension,changeFilter:s.setFilter,
      newFile:()=>nav.startCreate("file"),newFolder:()=>nav.startCreate("dir"),
      locate:()=>void nav.revealNode(s.previewNode),hiddenItems:()=>s.setShowHidden(!s.showHidden),
      expand:nav.expandFirstLevels,collapse:()=>s.setOpenPaths(new Set(s.tree.map(node=>pathKey(node.path)))),
      refresh:()=>{if(s.collaboration)s.collaboration.refresh();else{void s.loadTree();void s.refreshMarks(()=>true);}},
      openRoot:()=>nav.revealExternal(s.projectRoot),
    }));
  },
  rows(nav){
    const s=nav.fromSelection;
    const viewport:FileRow[]=nav.virtualRows.map(v=>{
      const r=nav.rows[v.index],node=r.node,key=pathKey(node.path),dir=node.type==="dir";
      const range=nav.revealRange;
      const delay=range&&v.index>=range[0]&&v.index<=range[1]?Math.min(v.index-range[0],12):undefined;
      return {
        path:node.path,id:nav.treeId+"-"+v.index,name:node.name,offset:v.start,depth:r.depth,folder:r.directory,
        dir,open:r.open,editing:!!s.rename&&pathKey(s.rename.path)===key,hit:r.hit,delay,
        selected:s.previewKey?s.previewKey===key:node.path===s.cursor,cursor:node.path===s.cursor,mark:s.gitMarks.get(key),
        icon:()=>dir&&!r.depth&&s.project?projectIcon(s.project.icon,s.project.color):icon(node.name,dir,r.open),
        activate:()=>nav.activate(r),context:(x,y)=>{s.setCursor(node.path);s.setContext({x,y,node});},
      };
    });
    return region(()=>treeRows({
      viewport,menuOpen:!!s.context,rowHeight:nav.rowHeight,height:nav.virtualizer.getTotalSize(),remote:nav.remoteSearch,value:s.editValue,
      error:s.editError,busy:s.mutating,type:s.setEditValue,save:nav.saveEdit,
      cancel:()=>{s.setRename(null);s.setEditError("");s.treeRef.current?.focus();},
    }));
  },
  preview(nav){
    const s=nav.fromSelection,path=s.previewPath;
    if(!path)return null;
    const review=s.turnFileReview;
    const canOpen=!!window.chatcoderAPI?.openPath&&!s.isDeletedDiff;
    const external=()=>void nav.openExternal(path);
    const options:Command[]=[{label:"复制相对路径",use:()=>nav.copyPath(s.previewRel)}];
    if(!s.isDeletedDiff){
      options.push({label:"引用到对话",use:()=>nav.referenceFile(s.previewNode)},
        {label:"在资源管理器中显示",use:()=>void nav.openExternal(path,"explorer")});
      if(canOpen)options.push({label:"用默认应用打开",use:external});
      options.push({label:"用 VS Code 打开",use:()=>void nav.openExternal(path,"vscode")},
        {label:"用 IntelliJ IDEA 打开",use:()=>void nav.openExternal(path,"idea")});
    }
    options.push({label:"在目录树中定位",use:()=>void nav.revealNode(s.previewNode,false,s.narrow)});
    return region(()=>previewHead({
      narrow:s.narrow,collapsed:s.treeCollapsed,deleted:s.isDeletedDiff,file:nav.fileName,path:s.previewRel||path,
      icon:()=>icon(nav.fileName),options,external:canOpen?external:undefined,
      mode:(s.hasDiff||review)&&!s.isDeletedDiff?(review?.mode??s.viewMode):undefined,
      switchMode:value=>{
        if(review)void usePanelStore.getState().openTurnFile(review,review.index,value);
        else s.setViewMode(value);
      },
      review:review?{index:review.index,total:review.files.length,
        show:i=>void usePanelStore.getState().openTurnFile(review,i,review.mode)}:undefined,
      close:()=>s.setPreviewPath(null),toggle:s.toggleTree,parents:nav.dirParts,locate:nav.revealDir,
    }));
  },
  create(nav){
    const s=nav.fromSelection;
    if(!s.create)return null;
    const title=s.create.type==="dir"?"新建文件夹":"新建文件";
    const parent=s.create.parent||s.projectRoot;
    return region(()=>createFields({title,parent,value:s.editValue,error:s.editError,busy:s.mutating,
      change:s.setEditValue,cancel:()=>{if(!s.mutating)s.setCreate(null);},save:nav.saveEdit}));
  },
};

export function FileTreePanel(props:FileTreePanelInput){
  return <SharedFiles {...props} views={views}/>;
}

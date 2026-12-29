import { createViews } from "./viewSlots";
import {h} from "vue";
import type {MenuEntry} from "../components/ui";
import type {GlyphKey} from "../components/icons";
import type {ChangeCardFile} from "../components/chat/TurnChangesCard";
import {fileGlyph} from "./fileGlyph";
import {glyph} from "./rowGlyph";
import {extraNode} from "./TranscriptExtras";
import {ChangedFiles,type FileView} from "../../../frontend/src/transcript-extras/Changes";

const views = createViews("workbench.transcript-files", { ChangedFiles });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

type Action={
  name:string;dir:string;
  open(mode:"content"|"diff"):void;
  show():void;
  menu():MenuEntry[];
};
const symbols:Record<string,GlyphKey>={explorer:"folderOpen",idea:"code",terminal:"terminal",vscode:"code"};
type View={
  files:readonly ChangeCardFile[];size:number;small:number;
  showAll:boolean;limit:number;more():void;
  resolve(path:string):Action;
};
export function ChangeListPort({view:v}:{view:View}){
  const Draw = views.useView("ChangedFiles");
  const view:FileView={files:v.files,showAll:v.showAll,limit:v.limit,more:v.more,
    row:file=>{
      const {dir,name,open,show,menu}=v.resolve(file.path);
      return {
        path:file.path.replace(/\\/g,"/"),dir,name,open,show,
        icon:fileGlyph(file.path,false,false,v.size),
        chevron:{d:"M6 9 12 15 18 9",stroke:1.75,size:v.small,name:"chevron-down"},
        menu:()=>menu().flatMap(item=>{
          if(!item.key||typeof item.label!=="string"||!item.onSelect||item.disabled)return [];
          const key=symbols[item.key]??(item.label==="已复制"?"check":"copy");
          return [{key:item.key,label:item.label,divider:item.divider,
            symbol:glyph(key,v.small+2,key),select:item.onSelect}];
        }),
      };
    },
  };
  return extraNode(()=>h(Draw,{view}));
}

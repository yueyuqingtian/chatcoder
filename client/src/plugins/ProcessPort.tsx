import {useSyncExternalStore} from "react";
import {h} from "vue";
import {NaiveHost} from "../components/ui/NaiveHost";
import {toolGlyphName,toolGlyphKey} from "../components/iconkit/ToolGlyphs";
import {isBusy} from "../perf/bus";
import {installGroup} from "../../../frontend/src/core/plugins";
import {ProcessHeading,type ProcessView} from "../../../frontend/src/plugins/processHeading";
import {glyph} from "./rowGlyph";

const group=installGroup("workbench.process",{heading:ProcessHeading});
if(import.meta.hot)import.meta.hot.dispose(group.dispose);
export const nativeProcess=new URLSearchParams(location.search).get("legacy")!=="1";
const chevron={d:"M9 18 15 12 9 6",stroke:1.75,size:11,name:"chevron-right"};

export function ProcessPort(input:Omit<ProcessView,"icon"|"chevron"|"busy">&{tool:string}){
  useSyncExternalStore(group.subscribe,group.version);
  const {tool,...content}=input;
  const key=toolGlyphKey(tool);
  const view:ProcessView={...content,icon:glyph(toolGlyphName(key),16,"tool-"+key),chevron,busy:isBusy};
  return <NaiveHost style={{display:"contents"}} node={h(group.get("heading")??ProcessHeading,{view})}/>;
}

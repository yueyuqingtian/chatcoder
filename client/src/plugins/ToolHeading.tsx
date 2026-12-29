import {useSyncExternalStore} from "react";
import {h} from "vue";
import {installGroup} from "../../../frontend/src/core/plugins";
import {ActionHeading,type ActionLine} from "../../../frontend/src/plugins/actionHeading";
import {toolGlyphKey,toolGlyphName} from "../components/iconkit/ToolGlyphs";
import {NaiveHost} from "../components/ui/NaiveHost";
import {glyph} from "./rowGlyph";
import {fileGlyph} from "./fileGlyph";

const rows=installGroup("workbench.tools",{heading:ActionHeading});
if(import.meta.hot)import.meta.hot.dispose(rows.dispose);
const warning=glyph("exclamationCircle",13,"alert-circle");
const chevron={d:"M9 18 15 12 9 6",stroke:1.75,size:12,name:"chevron-right"};
export const nativeTools=typeof location!=="undefined"&&new URLSearchParams(location.search).get("legacy")!=="1";

type Props=Omit<ActionLine,"icon"|"chevron"|"warning"|"file">&{tool:string};
export function ToolHeading({tool,...line}:Props){
  useSyncExternalStore(rows.subscribe,rows.version);
  const key=toolGlyphKey(tool);
  const path=line.path;
  const model:ActionLine={...line,warning,chevron,
    file:path?()=>fileGlyph(path):undefined,
    icon:glyph(toolGlyphName(key),16,"tool-"+key)};
  const view=h(rows.get("heading")??ActionHeading,{model});
  return <NaiveHost style={{display:"contents"}} node={view}/>;
}

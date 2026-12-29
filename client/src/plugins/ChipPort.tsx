import { useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { ChipShelf,type ChipView,type Artwork } from "../../../frontend/src/plugins/chipShelf";
import { glyph as draw } from "../../../frontend/src/plugins/rowTip";
import { NaiveHost } from "../components/ui/NaiveHost";
import { glyph } from "./rowGlyph";
import { fileGlyph } from "./fileGlyph";

const shelves=installGroup("workbench.chips",{uploads:ChipShelf,refs:ChipShelf,errors:ChipShelf});
if(import.meta.hot)import.meta.hot.dispose(shelves.dispose);
export const vueChips=new URLSearchParams(window.location.search).get("legacy")!=="1";

const icons={
  file:glyph("fileText",12,"file-text"),dir:glyph("folder",12,"folder"),
  session:glyph("message",12,"message-square"),mcp:glyph("api",12,"plug"),
  plugin:glyph("appstoreAdd",12,"puzzle"),microapp:glyph("codeSandbox",12,"box"),
  skill:glyph("highlight",12,"sparkles"),"ui-selection":glyph("appstore",12,"layout-grid"),
};
const art:Artwork={
  file:name=>fileGlyph(name,false,false,14),
  close:()=>draw(glyph("close",10,"x")),
  reference:kind=>draw(icons[kind]),
};

export function ChipPort({view}:{view:ChipView}){
  useSyncExternalStore(shelves.subscribe,shelves.version);
  const Shelf=shelves.get(view.kind)??ChipShelf;
  const attrs=view.kind==="uploads"?{className:"composer-attachments","data-question-control":true}:
    view.kind==="refs"?{className:"composer-refs"}:{className:"composer-file-errors",role:"alert"};
  return <NaiveHost {...attrs} data-chip-shelf={view.kind} node={h(Shelf,{view,art})}/>;
}

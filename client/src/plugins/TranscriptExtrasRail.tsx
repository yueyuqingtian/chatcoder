import { createViews } from "./viewSlots";
import {Fragment,h} from "vue";
import {NaiveHost} from "../components/ui/NaiveHost";
import type {GlyphKey} from "../components/icons";
import {glyph} from "./rowGlyph";
import {outlinePreview,rail,type RailView,type Preview} from "../../../frontend/src/transcript-extras/Rail";

const views = createViews("workbench.transcript-rail", { rail, outlinePreview });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

const kindKeys:Record<string,GlyphKey>={
  dir:"folder",session:"message",mcp:"api",plugin:"codeSandbox",file:"fileText",
};

/** 原生 div 负责虚拟定位和指针几何。视图仅获取当前页的 8—15 项。 */
export function RailPort(p:RailView){
  const Draw = views.useView("rail");
  return <NaiveHost style={{display:"contents"}} node={h(Fragment,null,Draw(p))}/>;
}
export function OutlinePort(p:Omit<Preview,"attachment"|"refs">&{references:{kind:string;label:string}[]}){
  const Draw = views.useView("outlinePreview");
  const {references,...rest}=p;
  const refs=references.map(r=>({
    label:r.label,
    icon:glyph(Object.hasOwn(kindKeys,r.kind)?kindKeys[r.kind]:"codeSandbox",11,r.kind),
  }));
  const attachment=glyph("paperClip",11,"paperclip");
  return <NaiveHost style={{display:"contents"}} node={h(Fragment,null,Draw({...rest,refs,attachment}))}/>;
}

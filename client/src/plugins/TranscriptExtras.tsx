import { createViews } from "./viewSlots";
import {h,type VNode} from "vue";
import {NaiveHost} from "../components/ui/NaiveHost";
import {toolGlyphKey,toolGlyphName} from "../components/iconkit/ToolGlyphs";
import {splitInlineMarks} from "../utils/subsessionQuestion";
import {glyph} from "./rowGlyph";
import {WorkbenchTheme} from "../../../frontend/src/theme";
import {
  AgentBody,ShotPreview,inlineBody,questionHead,questionJump,
  type AgentView,type QuestionView,type ShotView,
} from "../../../frontend/src/transcript-extras/Cards";

const views = createViews("workbench.transcript-cards", { AgentBody, ShotPreview, inlineBody, questionHead, questionJump });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

export const legacyExtras=()=>typeof location==="undefined"||new URLSearchParams(location.search).get("legacy")==="1";
const chevron=(size:number)=>({d:"M9 18 15 12 9 6",stroke:1.75,size,name:"chevron-right"});

export function extraNode(render:()=>VNode){
  return <NaiveHost style={{display:"contents"}} node={h(WorkbenchTheme,null,{default:render})}/>;
}
export function AgentPort(p:Omit<AgentView,"symbol"|"chevron">&{failed:boolean;done:boolean}){
  const {done,failed,...data}=p;
  const symbol=done?glyph("check",12,"check"):failed?glyph("exclamationCircle",12,"alert-circle"):undefined;
  const Draw = views.useView("AgentBody");
  return extraNode(()=>h(Draw,{view:{...data,symbol,chevron:chevron(13)}}));
}
export function QuestionPort(p:Omit<QuestionView,"icon"|"chevron">&{tool:string}){
  const {tool,...data}=p;
  const key=toolGlyphKey(tool);
  const icon=glyph(toolGlyphName(key),16,"tool-"+key);
  const Draw = views.useView("questionHead");
  return extraNode(()=>Draw({...data,icon,chevron:chevron(11)}));
}
export function InlinePort({text}:{text:string}){
  const Draw = views.useView("inlineBody");
  return extraNode(()=>Draw(text,splitInlineMarks));
}
export function JumpPort({label,jump}:{label:string;jump():void}){
  const Draw = views.useView("questionJump");
  return extraNode(()=>Draw(label,jump));
}
export function ShotPort(p:Omit<ShotView,"symbol"|"browser">&{screen:boolean}){
  const {screen,...data}=p;
  const symbol=screen?glyph("desktop",14,"monitor"):glyph("camera",14,"camera");
  const Draw = views.useView("ShotPreview");
  return extraNode(()=>h(Draw,{view:{...data,symbol,browser:glyph("global",12,"globe")}}));
}

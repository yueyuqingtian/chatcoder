import {shallowRef} from "vue";
import type { NativeTranscriptModel } from "./types";
import type { QuestionFiles } from "./questionAttachments";

export const read = (value: unknown) => typeof value === "string" ? value.trim() : "";
export type Question = { label: string; multiple: boolean; free: boolean; options: string[] };
export function questions(source: unknown): Question[] {
  if (!Array.isArray(source) || !source.length || source.length > 8) return [];
  const items: Question[] = [];
  for (const raw of source) {
    if (!raw || typeof raw !== "object" || !read(raw.question)) return [];
    const bool = (v: unknown, fallback: boolean) => {
      if (typeof v === "boolean") return v;
      if (typeof v === "number") return Number.isFinite(v) && v !== 0;
      if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (["1","true","yes","y","on"].includes(s)) return true;
        if (["0","false","no","n","off","","none","null"].includes(s)) return false;
      }
      return fallback;
    };
    const list = [raw.options,raw.choices,raw.answer_options,raw.answers].find(x=>Array.isArray(x)&&x.length) ?? [];
    if (list.length>64) return [];
    const options:string[]=[];
    for(const v of list){
      const label=read(v)||[v?.label,v?.text,v?.title,v?.value,v?.name].map(read).find(Boolean);
      if(!label) return [];
      const desc=[v?.description,v?.desc,v?.detail,v?.hint].map(read).find(Boolean);
      const display=desc && desc!==label ? label+" — "+desc : label;
      if (!options.includes(display)) options.push(display);
    }
    items.push({label: read(raw.question), multiple:bool(raw.multiple??raw.multiSelect??raw.multi_select??raw.multi??raw.multipleChoice,false),
      free:!options.length || bool(raw.allow_custom??raw.allowCustom,true), options});
  }
  return items;
}
export type Entry = { choices: string[]; text: string };
type Draft = { signature: string; values: Entry[]; step:number; files?: QuestionFiles };
const answers = new WeakMap<NativeTranscriptModel["onAction"], Map<string, Draft>>();
export function answerCache(model: NativeTranscriptModel) {
  let cache = answers.get(model.onAction);
  if (!cache) { cache = new Map(); answers.set(model.onAction, cache); }
  return cache;
}

/** A single same-window display hint. It never authorizes file access or plan execution. */
type PlanRead = Readonly<{session:number;project:number;turn:number;path:string;digest:string}>;
const pendingPlan=shallowRef<PlanRead>();
export function markPlanRead(receipt?:PlanRead){
  pendingPlan.value=receipt&&Number.isSafeInteger(receipt.session)&&receipt.session>0&&Number.isSafeInteger(receipt.project)&&receipt.project>0&&
    Number.isSafeInteger(receipt.turn)&&receipt.turn>0&&receipt.path==="ai/chatcoder-plan-"+receipt.session+"-"+receipt.turn+".md"&&
    /^[a-f0-9]{64}$/.test(receipt.digest)?Object.freeze({...receipt}):undefined;
}
export function planRead(session:number,project:number,path:string){
  const p=pendingPlan.value;
  return p?.session===session&&p.project===project&&p.path===path?p:undefined;
}

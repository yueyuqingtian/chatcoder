import type {NativeScope} from "../native/scope";
import type {TabKey} from "../panels/Hub";
import type {PropType} from "vue";
export type Intent={attachment?:NonNullable<NativeScope['panelRequest']>['attachment'];appId?:string;path?:string;thread?:number;threadName?:string;appName?:string;run?:number};
export type Destination=Intent&{sequence:number;kind:TabKey};
export type Launch=(key:TabKey,reason?:Intent)=>void;
export const toolProps={
  scope:{type:Object as PropType<NativeScope>,required:true as const},
  kind:{type:String as PropType<TabKey>,required:true as const},
  owner:{type:Object as PropType<{sessionId:number|null;projectId:number|null}>,required:true as const},
  visible:Boolean,
  cwd:String,
  request:Object as PropType<Destination>,
  launch:{type:Function as PropType<Launch>,required:true as const},
};
export function space(s:NativeScope){
  return (s.projectId??"_")+":"+(s.sessionId??"_");
}
export function showMessage(value:Record<string,unknown>){
  for(const k of ["text","content","message","summary","result","title","name"]){
    const v=value[k];
    if(typeof v==="string"&&v.trim())return v;
  }
  return "";
}

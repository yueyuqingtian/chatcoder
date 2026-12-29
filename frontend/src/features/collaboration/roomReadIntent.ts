import {inject,provide,type InjectionKey} from "vue";
import type {Job,Tool} from "../../../../client/src/components/collaboration/model";
import {normalizeToolName} from "../../../../client/src/components/chat/toolLabels";
import {workspaceFile} from "../../native/global";
type RoomRead=(round:number,job:Job,tool:Tool,shown:string|undefined)=>null|(()=>void);
const key:InjectionKey<RoomRead>=Symbol("collaboration.tool.read.project-file");
export const useRoomRead=()=>inject(key,null);
/** 仅已对账房间中的读取工具可预览。名字、输出文字或链接不能变成打开任意文件的权限。 */
export function provideRoomRead(
  authorize:(round:number,job:Job,tool:Tool)=>{room:number;project:number;root:string}|undefined,
  open:(path:string,stillCurrent:()=>boolean)=>void,
){
  provide(key,(round,job,tool,shown)=>{
    const resolve=()=>{
      const a=authorize(round,job,tool);
      if(!a||!shown||!["read_file","fs_read"].includes(normalizeToolName(tool.name)))return;
      let args:unknown;try{args=JSON.parse(tool.args);}catch{return;}
      if(!args||typeof args!=="object"||Array.isArray(args))return;
      const o=args as {path?:unknown;file_path?:unknown};
      const vals=[tool.path,o.path,o.file_path].filter(x=>x!==undefined&&x!==null);
      if(!vals.length||vals.some(x=>typeof x!=="string"||!x.trim()))return;
      const full=workspaceFile(a.root,shown);
      if(!full||vals.some(v=>workspaceFile(a.root,v as string)!==full))return;
      return {...a,full};
    };
    const first=resolve();if(!first)return null;
    const current=()=>{const v=resolve();return !!v&&first.room===v.room&&first.project===v.project&&first.full===v.full;};
    return ()=>{if(current())open(first.full,current);};
  });
}

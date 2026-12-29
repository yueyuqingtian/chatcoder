import {inject,provide,shallowRef,type InjectionKey} from "vue";
import type { api } from "../../../client/src/api/client";
export type ThreadRow=Awaited<ReturnType<typeof api.listSessionSubagents>>[number];
export interface AgentActivity{text:string;shine:boolean}
interface Snapshot{owner:symbol;sid:number;turns:Map<number,ThreadRow[]>;current:()=>boolean;open:(id:number)=>void}
function createRoster(){
  const state=shallowRef<Snapshot>();
  const activities=shallowRef(new Map<number,AgentActivity>());
  return {
    publish(owner:symbol,sid:number,rows:readonly ThreadRow[],current:()=>boolean,open:(id:number)=>void){
      if(!current())return;
      const turns=new Map<number,ThreadRow[]>(),seen=new Set<number>();
      for(const r of rows){
        if(!Number.isSafeInteger(r.agent_id)||r.agent_id<=0||!r.turn_id||seen.has(r.agent_id))continue;
        seen.add(r.agent_id);
        const list=turns.get(r.turn_id)??[];list.push(r);turns.set(r.turn_id,list);
      }
      for(const list of turns.values())list.sort((a,b)=>a.agent_id-b.agent_id);
      state.value={owner,sid,turns,current,open};
    },
    release(owner:symbol){if(state.value?.owner===owner){state.value=undefined;activities.value=new Map();}},
    setActivity(agentId:number,text:string,shine:boolean){
      if(!Number.isSafeInteger(agentId)||agentId<=0)return;
      const prev=activities.value.get(agentId);
      if(prev&&prev.text===text&&prev.shine===shine)return;
      const next=new Map(activities.value);
      if(text)next.set(agentId,{text,shine});else next.delete(agentId);
      activities.value=next;
    },
    activity(agentId:number){return activities.value.get(agentId);},
    rows(sid:number|null,turn?:number){const s=state.value;return s&&s.sid===sid&&turn&&s.current()?s.turns.get(turn)??[]:[];},
    open(sid:number|null,turn:number|undefined,row:ThreadRow){
      // 过期行上的点击不得路由到新会话或相同编号的替换线程。
      const s=state.value;
      if(s?.sid===sid&&turn&&s.current()&&s.turns.get(turn)?.includes(row))s.open(row.agent_id);
    },
  };
}
const rosterKey:InjectionKey<ReturnType<typeof createRoster>>=Symbol("workbench.transcript.turn-roster");
export function provideTurnRoster(){const roster=createRoster();provide(rosterKey,roster);return roster;}
export const useTurnRoster=()=>inject(rosterKey,null);

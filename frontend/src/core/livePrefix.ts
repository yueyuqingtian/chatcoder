import type { Article } from "./article";
import type { Projector } from "./liveArticle";

type BlockSource = { sealed:string[] };
type Tail = { kind:string; text:string };

const MAX_BLOCKS = 256;
const MAX_NODES = 2000;

/** 每个活动尾部只保留当前版本。扫描器遇到改写必须返回新对象；原对象上只追加已封段。 */
export function livePrefix<S extends BlockSource>(
  advance:(previous:S|null,value:string)=>S,
  prepare:(state:S)=>Tail,
  plan:(text:string)=>Article|undefined,
):Projector {
  let state:S|null=null;
  let sealed:Article[]|null=[];
  let nodes=0;
  let lastTail:string|undefined;
  let tail:Article|undefined;

  function reset(){
    sealed=[];
    nodes=0;
    lastTail=tail=undefined;
  }
  function fallback(){
    sealed=null;
    lastTail=tail=undefined;
    return null;
  }

  return value=>{
    const next=advance(state,value);
    if(state!==next)reset();
    state=next;

    // 当前回答中已有不能安全显示的封闭段时，后续追加不会让该段变得可用。
    if(!sealed||state.sealed.length>MAX_BLOCKS)return fallback();
    if(state.sealed.length>sealed.length){
      const extended=sealed.slice();
      for(let i=sealed.length;i<state.sealed.length;i++){
        const text=state.sealed[i];
        const block=lastTail===text?tail:plan(text);
        if(!block||nodes+block.nodes>MAX_NODES)return fallback();
        nodes+=block.nodes;
        extended.push(block);
      }
      // 已交给 Vue 的快照不可变；旧节点不依赖共享 LRU 的容量和其他会话的活跃度。
      sealed=extended;
    }

    const current=prepare(state);
    if(current.kind!=="text")return null;
    if(current.text!==lastTail){
      tail=current.text?plan(current.text):undefined;
      lastTail=current.text;
    }
    if(!tail&&(current.text||!sealed.length))return null;
    if(nodes+(tail?.nodes??0)>MAX_NODES)return null;
    return {sealed,tail};
  };
}

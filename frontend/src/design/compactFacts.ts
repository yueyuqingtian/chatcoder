/** 展开后才挂载。与查看、恢复请求彻底分开，只展示已在消息内的计数与索引。 */
import { h } from "vue";

export type SummaryFacts={
  index:number;ids:readonly number[];tokens:number;memory:number;
  restored:boolean;canRead:boolean;
};

export function compactFacts(f:SummaryFacts){
  const count=f.ids.length;
  const span=count>0&&Number.isFinite(f.ids[0])&&Number.isFinite(f.ids[count-1]);
  const canInspect=span||f.index>0||f.memory>0;
  const metric=(title:string,n:number,unit:string)=>h("div",{class:"wb-fold-measure"},[
    h("dt",title),
    h("dd",[h("b",n.toLocaleString())," "+unit]),
  ]);
  return h("div",{class:"compact-card-meta wb-fold-facts"},[
    (count>0||f.tokens>0||f.memory>0)&&h("dl",{class:"wb-fold-measures","aria-label":"压缩前的记录"},[
      count>0&&metric("原消息",count,"条"),
      f.tokens>0&&metric("原占用",f.tokens,"tokens"),
      f.memory>0&&metric("归档记忆",f.memory,"条"),
    ]),
    f.restored?h("p",{class:"wb-fold-note"},"已还原到会话上下文。"):
      f.canRead&&h("p",{class:"wb-fold-note"},"查看原文无需还原。还原会把这些消息放回上下文。"),
    canInspect&&h("details",{class:"wb-fold-index"},[
      h("summary","消息范围与检索方式"),
      h("div",[
        span&&h("p",["消息 ID",count===1?" ":"（首尾） ",h("code",String(f.ids[0])),
          count>1&&[" → ",h("code",String(f.ids[count-1]))]]),
        f.index>0&&h("p",["助手可用 ",h("code","compaction_view")," 查看第 "+f.index+" 份压缩记录的原文。"]),
        f.memory>0&&h("p",["助手可用 ",h("code","memory_search")," 检索已归档的记忆。"]),
      ]),
    ]),
  ]);
}

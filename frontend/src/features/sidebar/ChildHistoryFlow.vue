<script setup lang="ts">
import {computed} from "vue";
import ChildHistoryTools from "./ChildHistoryTools.vue";
import ChildHistoryUser from "./ChildHistoryUser.vue";
import ChildHistoryArticle from "./ChildHistoryArticle.vue";
import type {ChildLine} from "./childHistorySurface";
const p=defineProps<{lines:ChildLine[];child:number;en:boolean}>();
type Block={id:number;lead?:ChildLine;tools?:ChildLine[];reply?:ChildLine};
const blocks=computed(()=>{
 const result:Block[]=[];
 // 只把相邻且具有同一个已核实 turn_id 的片段组合成旧 turn-group。绝不只凭名字推断关系。
 for(let i=0;i<p.lines.length;){
   const line=p.lines[i];let next=i;
   if(line.who==="user"&&line.turn!==null&&p.lines[i+1]?.turn===line.turn&&p.lines[i+1]?.who==="tool")next++;
   const tool=p.lines[next];
   if(tool?.who==="tool"){
     const items=[tool];let k=next+1;
     while(tool.turn!==null&&p.lines[k]?.turn===tool.turn&&p.lines[k]?.who==="tool")items.push(p.lines[k++]);
     const reply=tool.turn!==null&&p.lines[k]?.turn===tool.turn&&p.lines[k]?.who==="assistant"?p.lines[k++]:undefined;
     result.push({id:line.id,lead:next>i?line:undefined,tools:items,reply});i=k;
   }else{result.push({id:line.id,lead:line.who==="user"?line:undefined,reply:line.who==="assistant"?line:undefined});i++;}
 }
 return result;
});
</script>
<template>
 <div v-for="b in blocks" :key="child+':'+b.id" class="message-flow-virtual-item turn-group child-turn" data-row-kind="turn"
   :class="{'child-row':!b.tools}" :data-message-id="!b.tools?b.id:undefined">
  <ChildHistoryUser v-if="b.lead" :line="b.lead" :child="child" :en="en" :class="{'child-row':!!b.tools}" :data-message-id="b.tools?b.lead.id:undefined"/>
  <div v-if="b.tools" class="turn-flow">
   <ChildHistoryTools :items="b.tools" :en="en"/>
   <ChildHistoryArticle v-if="b.reply" :line="b.reply" :en="en" class="child-row" :data-message-id="b.reply.id"/>
  </div>
  <ChildHistoryArticle v-else-if="b.reply" :line="b.reply" :en="en"/>
 </div>
</template>
<style scoped>
/* 与旧工作台相同：外间距在完整轮次之间；过程头、工具记录与答复之间只用 turn-flow 的语义间距。 */
.child-turn{display:flow-root;min-width:0;width:100%;box-sizing:border-box;margin:0 0 var(--sp-1,4px);contain:layout style}
</style>
<style>
/* 旧石墨工作台的颜色只注入已核对的子消息，不改变普通会话、其他主题或原生窗口。 */
:root[data-theme=dark][data-world=graphite] .left-history .child-turn{
  --child-paper:var(--night-window,#1e1e1e);--child-ink:#ededed;--child-card:var(--night-card,#272727);
}
:root[data-theme=dark][data-world=graphite] .left-history .child-turn .turn-user-bubble{background:var(--child-history-bubble,var(--night-record,#2b2b2b))}
:root[data-theme=dark][data-world=graphite] .left-history .child-turn .attach-card{
  background:var(--child-card);border-color:oklch(.985 0 0 / .10)
}
:root[data-theme=dark][data-world=graphite] .left-history [data-child-article]{
  --text-1:var(--child-ink);--surface:rgb(255 255 255 / 5%);
  --code-surface:color-mix(in oklab,var(--child-ink) 1.8%,var(--child-paper));
  --code-head:color-mix(in oklab,var(--child-ink) 3.6%,var(--child-paper));
  --surface-inset-border:oklch(.985 0 0 / .08);
}
:root[data-theme=dark][data-world=graphite] .left-history [data-child-article] .md-code-block{background:var(--code-surface);border-color:var(--surface-inset-border)}
:root[data-theme=dark][data-world=graphite] .left-history [data-child-article] .md-code-head{background:var(--code-head);border-bottom-color:var(--surface-inset-border)}
</style>

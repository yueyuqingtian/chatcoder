<script setup lang="ts">
import {ref,shallowRef,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import {collaborationHttp} from "../../../../client/src/api/client";
import {names,modeLabel,type HandoffInfo,type Room} from "../../../../client/src/components/collaboration/model";
import Glyph from "../../design/atoms/Glyph.vue";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";

const props=defineProps<{room:Room;round?:number;running:boolean}>();
const open=ref(false),failed=ref(false),retry=ref(0);
const snapshot=shallowRef<HandoffInfo>();
// plan-ui05-1 快照跟随轮次和运行状态刷新，切走页签时丢弃旧请求。
watch([open,retry,()=>props.room.id,()=>props.round,()=>props.running],async([visible],_,cleanup)=>{
  snapshot.value=undefined;
  failed.value=false;
  if(!visible)return;
  const request=new AbortController();
  cleanup(()=>request.abort());
  try{
    const data=await collaborationHttp.get<HandoffInfo>("/collaboration/rooms/"+props.room.id+"/handoff",request.signal);
    if(!Array.isArray(data?.shared_rounds)||!Number.isFinite(data.handoff_max_chars))throw Error();
    if(!request.signal.aborted)snapshot.value=data;
  }catch{if(!request.signal.aborted)failed.value=true;}
});
</script>
<template>
  <div class="co-handoff-box">
    <button type="button" class="btn btn-sm btn-ghost btn-block" :aria-expanded="open" @click="open=!open">
      <Glyph :path="GLYPHS.history" :size="14"/><b class="co-grow">交接快照</b>
      <Glyph :path="open?'m6 15 6-6 6 6':'m6 9 6 6 6-6'" :size="13"/>
    </button>
    <NCollapseTransition :show="open">
      <div class="co-handoff-body">
        <div v-if="failed" class="co-row co-between"><small role="alert">无法读取交接快照</small>
          <button type="button" class="btn btn-sm btn-subtle" @click="retry++">重试</button>
        </div>
        <template v-else-if="snapshot">
          <div class="co-handoff-meta">
            <span>近期全员轮次：最多 {{snapshot.handoff_rounds}} 轮</span>
            <span>交接上限：{{snapshot.handoff_max_chars.toLocaleString("zh-CN")}} 字</span>
            <span>附带改动摘要：{{snapshot.include_tools?"开启":"关闭"}}</span>
          </div>
          <div v-for="row in snapshot.shared_rounds" :key="row.id" class="co-handoff-round">
            <b>{{modeLabel[row.mode]}} · {{row.prompt}}</b>
            <div v-for="(reply,i) in row.replies" :key="i">
              <strong>{{names[reply.agent]}}</strong>
              <small>{{reply.text}}</small>
              <small v-if="reply.files?.length">{{reply.files.join("、")}}</small>
              <small v-if="reply.tools_count">{{reply.tools_count}} 次工具调用</small>
            </div>
          </div>
          <small v-if="!snapshot.shared_rounds.length">尚无可交接的全员轮次；每轮接力时下游会自动收到上游结果。</small>
        </template>
        <small v-else>正在读取交接上下文…</small>
      </div>
    </NCollapseTransition>
  </div>
</template>
<style scoped>
.co-handoff-body {overflow-wrap:anywhere;line-height:1.6}
.co-handoff-round small {display:block;white-space:pre-wrap;line-height:1.6}
</style>

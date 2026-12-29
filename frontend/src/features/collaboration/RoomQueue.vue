<script setup lang="ts">
import {ref} from "vue";
import {NCollapseTransition,NTooltip,NPopconfirm} from "naive-ui";
import {names,type QueuedRound} from "../../../../client/src/components/collaboration/model";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import CollabAvatar from "./CollabAvatar.vue";
import type { RoomsVM } from "../../native-desk/rooms";

const props=defineProps<{vm:RoomsVM;items:QueuedRound[];running:boolean}>();
const emit=defineEmits<{focus:[]}>();
const {busy,flush}=props.vm;
const reading=ref("");
function resourceCount(item:QueuedRound){
  const r=item.resources;
  if(!r)return 0;
  return (r.attachments?.length??0)+(r.project_refs?.length??0)+(r.session_refs?.length??0)+(r.extensions?.length??0);
}
async function edit(item:QueuedRound){
  if(await props.vm.editQueued(item))emit("focus");
}
</script>
<template>
  <div class="co-queue-tray" role="list" aria-label="排队消息">
    <div class="co-queue-caption">
      <strong>待发送 {{items.length}}</strong>
      <span>{{running?"本轮结束后依次发送":"按顺序发送"}}</span>
      <span v-if="running" class="co-queue-caution">插队会停止本轮</span>
    </div>
    <article v-for="(item,i) in items" :key="item.id" role="listitem">
      <div class="co-queue-item">
        <small>{{i+1}}</small>
        <NTooltip><template #trigger>
          <span tabindex="0" :aria-label="'接收成员：'+item.targets.map(a=>names[a]).join('、')">
            <CollabAvatar :members="item.targets.map(agent=>({agent}))" :size="16"/>
          </span>
        </template>{{item.targets.map(a=>names[a]).join(item.mode==='parallel'?' / ':' → ')}}</NTooltip>
        <button type="button" class="btn btn-ghost btn-xs" :aria-expanded="reading===item.id" :aria-controls="'queued-'+item.id"
          @click="reading=reading===item.id?'':item.id"><span class="co-clip">{{item.prompt||'（仅附件）'}}</span><small v-if="resourceCount(item)" class="co-queue-res-count">{{resourceCount(item)}} 项资源</small></button>
        <small v-if="item.flushing">正在插队…</small>
        <span v-else class="cc-queue-ops">
          <NTooltip><template #trigger>
            <button class="btn btn-xs btn-ghost btn-icon-only" :aria-label="running?'立即插队发送：停止本轮并发送':'立即发送'" :disabled="busy" @click="flush(item.id)">
              <Glyph :path="GLYPHS.arrowUp" :size="14"/>
            </button>
          </template>{{running?'立即插队发送（停止本轮并发送）':'立即发送'}}</NTooltip>
          <NTooltip><template #trigger>
            <button class="btn btn-xs btn-ghost btn-icon-only" aria-label="编辑排队消息" :disabled="busy" @click="edit(item)">
              <Glyph :path="GLYPHS.edit" :size="14"/>
            </button>
          </template>移回输入框编辑</NTooltip>
          <NPopconfirm @positive-click="flush(item.id,true)">
            <template #trigger><button class="btn btn-xs btn-ghost btn-icon-only" aria-label="移出队列" :disabled="busy"><Glyph :path="GLYPHS.delete" :size="14"/></button></template>
            移除这条待发送的任务？
          </NPopconfirm>
        </span>
      </div>
      <NCollapseTransition :show="reading===item.id">
        <div :id="'queued-'+item.id" tabindex="0" class="co-queue-reading">{{item.prompt}}</div>
      </NCollapseTransition>
    </article>
  </div>
</template>
<style scoped>
.co-queue-tray { max-height:min(22vh,198px); width:var(--content-max,100%); max-width:calc(var(--column-outer) - 2 * clamp(12px,2.4cqi,32px)); overflow:auto; overscroll-behavior:contain; padding:4px; border:1px solid var(--border); border-radius:var(--r-lg); background:var(--bg-panel); box-sizing:border-box; flex:none; }
.co-queue-caption { position:sticky; top:-4px; z-index:1; background:var(--bg-panel); align-items:center; }
.co-queue-item { display:flex; align-items:center; gap:8px; padding:2px 8px; line-height:1.5; }
.co-queue-item small { color:var(--text-3); font-variant-numeric:tabular-nums; }
.co-queue-res-count { margin-left:6px; padding:1px 6px; border-radius:var(--r-pill,999px); background:var(--bg-hover); color:var(--text-2); font-size:var(--fs-xs); }
.co-queue-item > .btn { justify-content:flex-start; flex:1; min-width:0; }
.cc-queue-ops { display:flex; gap:2px; }
.co-queue-reading { white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.55; padding:6px 12px; font-size:var(--fs-sm); }
</style>

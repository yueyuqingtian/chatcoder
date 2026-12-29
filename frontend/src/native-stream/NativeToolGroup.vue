<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MessageOut } from "@chatcoder/shared";
import type { NativeTranscriptModel } from "./types";
import { clusterToolGroups, livePreview, split, summary, toolKind, type Group } from "./tools";
import { currentToolGroups, hasLegacyEdit, includesToolHit, type ProcessPart } from "./processBlocks";
import { NCollapseTransition } from "naive-ui";
import { ProcessHeading } from "../plugins/processHeading";
import { actionIcon, chevron, processState } from "./processPresentation";
import { data, text, tool } from "./tools";
import { resolveFileUrl } from "../../../client/src/api/client";
import {useActiveReadOwner,useProcessCadence,canAttachThought,exactPersistedRead} from "./liveReadOwner";
import ThinkingRow from "./ThinkingRow.vue";
import NativeToolLine from "./NativeToolLine.vue";
import NativeToolCluster from "./NativeToolCluster.vue";

const props = withDefaults(defineProps<{
  items?: readonly MessageOut[];
  groups?: Group[];
  parts?: ProcessPart[];
  pending?: ReadonlySet<string>;
  flat?: boolean;
  liveFeed?: boolean;
  liveTail?: boolean;
  liveThinking?: string;
  resumeOpen?: boolean;
  hit?: number;
  model: NativeTranscriptModel;
}>(), { items: () => [] });

const manual = ref(!!props.resumeOpen);
// A previously opened standalone thought can gain an adjacent tool as history grows.
watch(() => props.parts, (parts, before) => { if (parts && !before && props.resumeOpen) manual.value = true; }, { immediate: true });
const hydrated = ref(false);
const rawRows = computed(() => props.parts
  ? props.parts.flatMap(p => p.kind === "tools" ? p.groups : [])
  : props.groups ?? split(props.items, props.model));
// plan-tr23-1 落库调用先到时沿用同一轮、同一工具的明确结果，直至持久回执替换。
const rows = computed(() => {
  const pending=props.pending, m=props.model;
  if(!pending?.size || m.embedded || !m.running || !m.toolEvents) return rawRows.value;
  return rawRows.value.map(g=>{
    const receipt=m.toolEvents?.[g.key];
    return g.first&&!g.reply&&g.first.turn_id===m.runId&&g.first.session_id===m.sessionId&&
      pending.has(g.key)&&receipt?.call_key===g.key&&receipt.tool===tool(g)&&typeof receipt.ok==="boolean"
      ? {...g,extra:receipt}:g;
  });
});
// plan-flow22-1 外层已汇总探索次数，同一批读操作展开后直接露出文件行。
const clusters = computed(() => clusterToolGroups(rows.value));
// plan-ui06-1 截图跟随工具所在分组，避免跨会话读到其他工具的临时图片。
const shots=computed(()=>{
  const images=new Map<string,{src:string;alt:string;width:number;source:string}>();
  for(const group of rows.value){
    const reply=data(group.reply?.content??group.extra);
    const image=data(reply.image);
    const url=text(image.url);
    if(!/^\/?api\//.test(url)&&!/^data:image\/(png|jpeg|webp);base64,/i.test(url))continue;
    const name=tool(group);
    const alt=name==="browser_screenshot"?"浏览器截图":name==="desktop_screenshot"?"屏幕截图":name.startsWith("browser_")?"操作后的页面":"操作后的画面";
    const ratio=Number(image.width)/Number(image.height);
    let source=text(image.title);
    if(!source&&image.page){try{source=new URL(text(image.page)).host;}catch{source="";}}
    images.set(group.key,{src:url.startsWith("data:")?url:resolveFileUrl(url),alt,source,
      width:Number.isFinite(ratio)&&ratio>0?Math.round(Math.min(240,Math.max(120,150*ratio))):240});
  }
  return images;
});
const thoughts = computed(() => props.parts?.filter(p => p.kind === "thought").length ?? 0);
const kind = computed(() => props.parts && hasLegacyEdit(rows.value) ? "edit" : toolKind(rows.value));
const found = computed(() => includesToolHit(rows.value, props.hit) || !!props.parts?.some(
  p => p.kind === "thought" && p.item.id === props.hit));
const open = computed(() => manual.value || found.value);
watch(open, value => { if (value) hydrated.value = true; }, { immediate: true });
// plan-ui05-1 历史中缺少结果的调用不能沿用当前轮的运行态。
const activeRows = computed<Group[]>(() => props.pending
  ? props.model.childThreadReader
    ? rows.value.filter(g=>!!g.first&&!g.reply&&props.pending!.has(g.key)&&props.model.childTrace?.requested(g.first))
    : currentToolGroups(rows.value, props.pending, props.model.toolEvents)
  : props.liveFeed ? rows.value : []);
const activeKeys=computed(()=>new Set(activeRows.value.filter(g=>!g.reply&&g.extra?.ok===undefined&&
  g.extra?.duration_ms===undefined&&g.extra?.returncode===undefined).map(g=>g.key)));
const readOwner=useActiveReadOwner();
const ownsRead=computed(()=>!props.flat&&!!readOwner?.value&&rows.value.some(g=>
  props.model.childThreadReader ? (g.first===readOwner.value?.last||g.reply===readOwner.value?.last)
    : g.first===readOwner.value?.last&&exactPersistedRead(readOwner.value,g)));
// plan-retry-ui-23：移除 ordinaryRead 限制，主会话、普通子代理与工作流子代理所有工具组共用同一按序预览节拍。
const cadenceOwner=computed(()=>!props.flat&&props.model.running&&(ownsRead.value||activeKeys.value.size>0||!!props.liveTail));
const liveThought=computed(()=>props.liveThinking||(ownsRead.value&&!readOwner?.value?.pendingElsewhere&&
  canAttachThought(props.model)?props.model.thinking.trim():""));
const cadence=useProcessCadence(rows,activeKeys,cadenceOwner,open,()=>props.model);
const preview=computed(()=>open.value?"":cadenceOwner.value?(cadence.text.value||livePreview(activeRows.value,props.model)):livePreview(activeRows.value,props.model));
const previewKey=computed(()=>cadence.key.value||(preview.value||undefined));
const process = computed(()=>processState(rows.value, thoughts.value, props.model.running&&activeKeys.value.size>0));
// 纯截图组的两张已收到的图片就是两项内容：打开一次即可查看；混合组仍按原语义分簇。
const allShots=computed(()=>!thoughts.value&&rows.value.length>1&&shots.value.size===rows.value.length&&
  rows.value.every(g=>g.reply&&["browser_screenshot","desktop_screenshot"].includes(tool(g))&&shots.value.has(g.key)));

const shotCount=computed(()=>allShots.value?shots.value.size:0);
const heading = computed(()=>({
  icon:actionIcon(process.value.tool),chevron,
  verb:props.model.en?(kind.value==="edit"?"Edit":"Explore"):process.value.verb,
  summary:(props.model.en?summary(rows.value,true):process.value.summary)+(shotCount.value?(props.model.en?" · "+shotCount.value+" screenshots":" · "+shotCount.value+" 张截图"):""),
  // 待播放的工具调用队列未播完前优先展示工具预览，不因思考帧先到而被抹掉。
  preview:preview.value||undefined,
  previewKey:previewKey.value,
  thinking:liveThought.value||undefined,open:open.value,
  toggle(){ if(!found.value)manual.value=!manual.value; },
  busy:()=>props.model.running&&(activeKeys.value.size>0||!!preview.value||!!liveThought.value),
}));
</script>

<template>
  <template v-if="flat || (!ownsRead && !liveThought && !thoughts && rows.length===1)">
    <NativeToolLine v-for="group in rows" :key="group.first?.id ?? group.reply?.id ?? group.key"
      :group="group" :shots="shots" :live="model.running&&activeKeys.has(group.key)" :model="model" :hit="hit" />
  </template>
  <div v-else-if="rows.length" class="tc-node tc-process-group ntr-tools" :data-tool-kind="kind"
    :data-native-process="parts ? 'mixed' : undefined">
    <ProcessHeading :view="heading"/>
    <NCollapseTransition :show="open">
    <div v-if="hydrated" :inert="!open" class="tc-process-detail ntr-process-content">
      <template v-if="allShots">
        <NativeToolLine v-for="group in rows" :key="group.first?.id ?? group.reply?.id ?? group.key"
          :group="group" :shots="shots" :live="false" :model="model" :hit="hit"/>
      </template>
      <template v-else-if="parts">
      <template v-for="part in parts" :key="part.key">
        <slot v-if="part.kind === 'thought'" name="reasoning" :item="part.item"/>
        <template v-else>
          <NativeToolCluster v-for="cluster in clusterToolGroups(part.groups)" :key="cluster.key" :groups="cluster.groups" :shots="shots" :inline="cluster.kind==='actions'"
            :live="cluster.groups.some(group=>activeKeys.has(group.key))" :model="model" :hit="hit" />
        </template>
      </template>
      </template>
    <template v-else>
      <NativeToolCluster v-for="cluster in clusters" :key="cluster.key" :groups="cluster.groups" :shots="shots" :inline="cluster.kind==='actions'"
        :live="cluster.groups.some(group=>activeKeys.has(group.key))" :model="model" :hit="hit" />
    </template>
      <slot v-if="liveThought&&open" name="live-thought"><ThinkingRow :text="liveThought" :en="model.en" live/></slot>
    </div>
    </NCollapseTransition>
  </div>
</template>

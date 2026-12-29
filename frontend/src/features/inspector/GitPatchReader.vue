<script setup lang="ts">
import {computed,nextTick,ref,watch} from "vue";
import {NButton,NTooltip} from "naive-ui";
import type {GitDiffOut} from "../../../../client/src/api/client.timelineTypes";
import Glyph from "../../design/atoms/Glyph.vue";
import {useGitPatchHighlight} from "./GitPatchHighlight";
import {hunks,splitRows,unifiedRows} from "./GitPatchModel";
import "../../native-inspector/patch.css";
const p=defineProps<{data:GitDiffOut;mode?:"stage"|"unstage";wrap?:boolean;locked?:boolean;send:(patch:string)=>void}>();
const work=computed(()=>hunks(p.data)),cut=ref(240),offset=ref(0),side=ref(false),at=ref(0),root=ref<HTMLElement>();
const comparable=computed(()=>!!work.value.sections[0]?.header&&!work.value.multiple);
const split=computed(()=>comparable.value&&side.value);
const steps=[{delta:-1,label:"上一处差异",path:"m6 15 6-6 6 6"},{delta:1,label:"下一处差异",path:"m6 9 6 6 6-6"}] as const;
// 切换文件重置窗口；内容按每 240 行切片，操作仍提交经过验证的完整原始块。
function reset(){cut.value=240;offset.value=0;at.value=0;}
watch(()=>p.data,()=>{reset();side.value=false;});
const visible=computed(()=>{
  const rows=[],{raw,sections}=work.value;
  for(const section of sections){
    if(section.start>=cut.value)break;
    if(section.start<offset.value)continue;
    const limit=Math.min(section.end,cut.value),start=section.start+Number(!!section.header);
    rows.push({section,pairs:split.value?splitRows(section.header,raw,start,limit):[],
      lines:split.value?[]:unifiedRows(section.header,raw,start,limit,p.data.new)});
  }
  return rows;
});
const color=useGitPatchHighlight(computed(()=>p.data.path),computed(()=>visible.value.flatMap(block=>block.lines.filter(l=>!l.meta).map(l=>({key:l.i,text:l.code})))));
function jump(delta:number){
  const sections=work.value.sections;
  at.value=(at.value+delta+sections.length)%sections.length;
  const next=sections[at.value].start;
  if(next<offset.value||next>=cut.value){offset.value=next;cut.value=next+240;}
  void nextTick(()=>{
    const box=root.value,node=box?.querySelector<HTMLElement>('[data-hunk-start="'+next+'"]');
    if(box&&node)box.scrollTop=node.offsetTop-(box.querySelector<HTMLElement>(".ni-diff-nav")?.offsetHeight??0);
  });
}
const tools=ref<HTMLDetailsElement>();
function closeTools(){
  const el=tools.value;
  if(!el?.open)return;
  el.open=false;
  el.querySelector("summary")?.focus({preventScroll:true});
}
watch(tools,(el,_,cleanup)=>{
  if(!el)return;
  const outside=(e:Event)=>{if(el.open&&!e.composedPath().includes(el))el.open=false;};
  const escape=(e:KeyboardEvent)=>{
    if(e.key==="Escape"&&el.open){e.preventDefault();e.stopPropagation();closeTools();}
  };
  document.addEventListener("pointerdown",outside,true);
  document.addEventListener("focusin",outside,true);
  document.addEventListener("keydown",escape,true);
  cleanup(()=>{
    document.removeEventListener("pointerdown",outside,true);
    document.removeEventListener("focusin",outside,true);
    document.removeEventListener("keydown",escape,true);
  });
});
watch(()=>p.data,()=>{if(tools.value)tools.value.open=false;});
function sendBlock(section:{end:number;patch?:string}){
  if(!p.locked&&p.mode&&section.end<=cut.value&&section.patch)p.send(section.patch);
}
</script>
<template>
  <p v-if="data.binary" class="ni-notice">二进制文件</p>
  <p v-else-if="!data.text" class="ni-notice">此文件没有可显示的文字差异。</p>
  <div v-else ref="root" class="ni-compare gp-diff" :class="{'is-wrap':wrap}" :data-split="split" :data-wrap="!!wrap" role="region" aria-label="文件差异" tabindex="0">
    <details v-if="comparable" ref="tools" class="git-diff-tools"><summary aria-label="差异显示方式与导航">···</summary><div class="ni-diff-nav">
      <div class="ui-seg seg-sm" role="group" aria-label="差异显示方式">
        <button v-for="v in [false,true]" :key="Number(v)" type="button" class="btn btn-xs"
          :class="side===v?'btn-secondary':'btn-ghost'" :aria-pressed="side===v" @click="side=v">{{v?'并排对比':'单栏对比'}}</button>
      </div>
      <div class="ni-diff-steps"><template v-for="s in steps" :key="s.delta">
        <span v-if="s.delta===1" role="status">{{at+1}} / {{work.sections.length}}</span>
        <NTooltip :delay="300"><template #trigger>
          <button type="button" class="btn btn-xs btn-ghost btn-icon-only" :aria-label="s.label" :disabled="work.sections.length<2" @click="jump(s.delta)">
            <Glyph :path="s.path" :size="14"/>
          </button>
        </template>{{s.label}}</NTooltip>
      </template></div>
    </div>
    </details>
    <div v-if="!offset" class="git-diff-headers"><div v-for="(text,i) in work.headers.slice(0,cut)" :key="i" class="gp-diff-line is-meta">{{text||' '}}</div></div>
    <NButton v-if="offset>0" size="small" quaternary @click="reset">返回开头</NButton>
    <div class="ni-diff-text"><template v-for="{section,pairs,lines} in visible" :key="section.start">
      <div v-if="section.header" class="ni-hunk gp-diff-line is-hunk" :data-hunk-start="section.start">
        <code class="gp-diff-hunk-text">{{section.header}}</code>
        <NTooltip v-if="mode&&section.patch" :disabled="section.end<=cut" :delay="250">
          <template #trigger><NButton size="tiny" quaternary class="gp-hunk-btn" :disabled="!!locked||section.end>cut" @click="sendBlock(section)">{{mode==='stage'?'暂存块':'取消暂存块'}}</NButton></template>
          先展开完整变更块，再操作。
        </NTooltip>
      </div>
      <template v-if="split"><div v-for="(pair,index) in pairs" :key="index" class="ni-diff-pair">
        <span v-for="(cell,column) in [pair.before,pair.after]" :key="column" class="ni-diff-line" :data-change="cell?.change"><template v-if="cell">
          <small aria-hidden="true">{{cell.line}}</small><span>{{cell.value}}</span></template></span>
      </div></template>
      <template v-else><div v-for="line in lines" :key="line.i" class="gp-diff-line"
        :class="{'is-meta':line.meta,'is-add':!line.meta&&line.change==='+','is-del':!line.meta&&line.change==='-'}">
        <template v-if="line.meta">{{line.code||' '}}</template><template v-else>
          <span class="gp-diff-number" :aria-label="line.before==null?undefined:'旧行号 '+line.before">{{line.before}}</span>
          <span class="gp-diff-number" :aria-label="line.after==null?undefined:'新行号 '+line.after">{{line.after}}</span>
          <span class="gp-diff-sign" aria-hidden="true">{{line.sign}}</span>
          <code class="gp-diff-code"><template v-if="color[line.i]?.length"><span v-for="(token,j) in color[line.i]" :key="j" :class="token.cls">{{token.text}}</span></template><template v-else>{{line.code||' '}}</template></code>
        </template>
      </div></template>
    </template></div>
    <NButton v-if="cut<work.raw.length" size="small" quaternary @click="cut+=240">再显示 {{Math.min(240,work.raw.length-cut)}} 行</NButton>
    <p v-if="data.truncated" role="status">差异已截断，仅显示部分内容。</p>
  </div>
</template>

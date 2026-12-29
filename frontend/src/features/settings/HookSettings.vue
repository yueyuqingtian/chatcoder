<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import DadaEmpty from "../../design/DadaEmpty.vue";
import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {NButton,NCollapseTransition,NInput,NModal,NPagination,NSwitch,NTag} from "naive-ui";
import {SettingChoice} from "../../design-support/namedSelect";
import {delta,editRecord,hookTypes,prepareRecord,type HookHost,type HookRecord,type RecordInput} from "../../core/hooks";
import {focusIn,walkChoices} from "../../design-support/scopeRail";
import "../../plugins/hooks.css";
import "../../design-support/hook-register.css";
const {host}=defineProps<{host:HookHost}>();
const eventName=(s:string)=>hookTypes.find(item=>item.value===s)?.label||s;
const eventOptions=hookTypes.map(({value,label})=>({value,label}));
const pageSize=20;
const root=ref<HTMLElement>();
const header=shallowRef<HTMLElement|null>(null);
onMounted(()=>{header.value=root.value?.closest(".ui-page-inner")?.querySelector<HTMLElement>("#native-page-actions")??null;});
const mode=ref<"all"|"on"|"off">("all");
const rows=shallowRef<HookRecord[]>([]);
const open=ref(false),dirty=ref(false),search=ref(""),page=ref(1),busy=ref(false);
const issue=ref(""),stale=ref(false);
const editId=ref<number|undefined>(),remove=shallowRef<HookRecord>();
const expanded=ref<number[]>([]);
const isOpen=(id:number)=>expanded.value.includes(id);
const toggleOpen=(id:number)=>{expanded.value=isOpen(id)?expanded.value.filter(x=>x!==id):[...expanded.value,id];};
const draft=ref(editRecord());
const baseline=shallowRef(editRecord());
const confirmation=ref<"discard"|"save"|"enable">();
const activation=shallowRef<HookRecord>();
const ctrl=new AbortController();
const {signal}=ctrl;
const found=computed(()=>{
  const q=search.value.trim().toLowerCase();
  return !q?rows.value:rows.value.filter(row=>
    (eventName(row.event)+" "+(row.matcher||"")+" "+row.event).toLowerCase().includes(q));
});
const onCount=computed(()=>found.value.reduce((n,row)=>n+Number(!!row.enabled),0));
const matches=computed(()=>mode.value==="all"?found.value:found.value.filter(row=>!!row.enabled===(mode.value==="on")));
function clearFilter(){
  search.value="";mode.value="all";page.value=1;
  focusIn(root,".n-input input");
}
async function sync(verify?:(list:HookRecord[])=>boolean){
  if(signal.aborted)return;
  try{
    const result=await host.list(signal);
    if(!Array.isArray(result)||result.some(x=>!x||!Number.isSafeInteger(x.id)||x.id<=0)||new Set(result.map(x=>x.id)).size!==result.length||verify&&!verify(result))throw Error();
    if(signal.aborted)return;
    stale.value=false;
    rows.value=result;
    page.value=Math.max(1,Math.min(page.value,Math.ceil(matches.value.length/pageSize)));
    return true;
  }catch{
    if(signal.aborted)return;
    stale.value=true;
    issue.value="列表未能刷新。请重新读取后再操作。";
  }
}
async function perform(change?:()=>Promise<(list:HookRecord[])=>boolean>){
  if(signal.aborted||busy.value)return;
  busy.value=true;issue.value="";
  try{
    const verify=change?await change():undefined;
    if(signal.aborted)return;
    if(await sync(verify)&&change){
      open.value=false;
      remove.value=undefined;
    }
  }catch{
    if(!signal.aborted){
      stale.value=true;
      issue.value="操作未确认。请保留需要的文字，关闭编辑后刷新列表，避免重复提交。";
    }
  }finally{busy.value=false;}
}
onMounted(()=>void perform());
onBeforeUnmount(()=>ctrl.abort());
const cancel=()=>{
  if(busy.value||confirmation.value)return;
  if(dirty.value)confirmation.value="discard";
  else open.value=false;
};
function edit(row?:HookRecord){
  if(busy.value||stale.value)return;
  editId.value=row?.id;
  baseline.value=editRecord(row);
  draft.value={...baseline.value};
  dirty.value=false;issue.value="";
  open.value=true;
}
function patch(value:Partial<RecordInput>){
  if(busy.value)return;
  Object.assign(draft.value,value);
  dirty.value=true;
}
// plan-20261217-kernel：先验编号和显式提交的字段，再从列表回读；不重发不确定的新建/删除。
function confirms(row:HookRecord|undefined,id:number,body:Partial<RecordInput>){
  if(!row||row.id!==id||!Number.isSafeInteger(id)||id<=0)return false;
  const actual=editRecord(row);
  return Object.entries(body).every(([k,v])=>actual[k as keyof RecordInput]===v);
}
function mutate(body:Partial<RecordInput>,id?:number){
  return perform(async()=>{
    const row=id===undefined?await host.create(body as RecordInput):await host.update(id,body);
    if(!row||!confirms(row,id??row.id,body)||(id===undefined&&rows.value.some(old=>old.id===row.id)))throw Error();
    return (list:HookRecord[])=>confirms(list.find(r=>r.id===row.id),row.id,body);
  });
}
function save(approved=false){
  if(stale.value||busy.value||!open.value)return;
  const input=prepareRecord(draft.value);
  if(!input)return;
  const id=editId.value;
  if(input.hook_type==="command"&&input.enabled&&!approved){confirmation.value="save";return;}
  if(id===undefined){void mutate(input);return;}
  const diff=delta(baseline.value,input);
  for(const key of ["matcher","command","prompt"] as const){
    if(baseline.value.hook_type===input.hook_type&&baseline.value[key]===draft.value[key])delete diff[key];
  }
  if(!Object.keys(diff).length){open.value=false;return;}
  void mutate(diff,id);
}
function enable(row:HookRecord,enabled:boolean){
  if(stale.value||busy.value)return;
  if(enabled&&editRecord(row).hook_type==="command"){
    activation.value=row;
    confirmation.value="enable";
  }else void mutate({enabled},row.id);
}
function apply(){
  const action=confirmation.value;
  confirmation.value=undefined;
  if(action==="discard"){open.value=false;return;}
  if(action==="save"){save(true);return;}
  const target=activation.value;
  if(action==="enable"&&target&&!stale.value)void mutate({enabled:true},target.id);
}

const filters=computed(()=>[["all","全部",found.value.length],["on","启用",onCount.value],["off","停用",found.value.length-onCount.value]] as const);
const visible=computed(()=>matches.value.slice((page.value-1)*pageSize,page.value*pageSize).map(row=>({row,data:editRecord(row)})));
const prompt=computed(()=>draft.value.hook_type==="prompt");
const disabled=computed(()=>busy.value||stale.value);
const label=computed(()=>prompt.value?"注入的提示词":"执行的命令");
function pages(v:number){page.value=v;focusIn(root,"li .hook-toggle");}
function erase(){
  const target=remove.value;
  remove.value=undefined;
  if(target&&!stale.value)void perform(async()=>{if((await host.remove(target.id)).ok!==true)throw Error();return (list:HookRecord[])=>!list.some(row=>row.id===target.id);});
}
function event(value:unknown){if(typeof value==="string")patch({event:value});}
</script>
<template>
  <div ref="root" class="wb-hooks">
    <header><strong v-if="rows.length">已配置钩子（{{rows.length}}）</strong>
      <Teleport :to="header||'body'" :disabled="!header"><div class="wb-hook-actions">
        <NButton size="small" :disabled="busy" @click="perform()"><SettingIcon name="reload"/>刷新</NButton>
        <NButton size="small" type="primary" :disabled="disabled" @click="edit()"><SettingIcon name="plus"/>新建钩子</NButton>
      </div></Teleport>
    </header>
    <div class="sched-note">在任务执行期间按事件触发动作：向 AI 注入提示词，或执行外部命令（载荷经 stdin 以 JSON 传入）。</div>
    <NInput v-if="rows.length" :value="search" placeholder="搜索事件或工具匹配" :input-props="{'aria-label':'筛选钩子'}"
      clearable @update:value="v=>{search=v;page=1}"/>
    <div v-if="rows.length" class="scope-rail" role="group" aria-label="按启用状态筛选" @keydown="walkChoices">
      <NButton v-for="[key,text,count] in filters" :key="key" size="small" quaternary :aria-pressed="mode===key"
        @click="mode=key;page=1">{{text}}<span class="scope-count">{{count}}</span></NButton>
    </div>
    <div v-if="issue&&!open" role="alert">{{issue}}</div>
    <ul v-if="visible.length">
      <li v-for="{row,data} in visible" :key="row.id" :data-hook="row.id" :data-enabled="!!row.enabled">
        <div><strong>{{eventName(row.event)}}</strong>
          <NTag size="small" :bordered="false">{{data.hook_type==='prompt'?'注入提示词':'执行命令'}}</NTag>
          <p>工具匹配  <code v-if="row.matcher">{{row.matcher}}</code><template v-else>不限</template></p>
          <button type="button" class="hook-toggle" :aria-expanded="isOpen(row.id)" :aria-label="'查看内容 · '+eventName(row.event)" @click="toggleOpen(row.id)">
            <span class="hook-caret" :class="{'is-open':isOpen(row.id)}" aria-hidden="true">›</span>
            <span class="hook-preview">{{data[data.hook_type]}}</span>
          </button>
          <NCollapseTransition :show="isOpen(row.id)"><pre class="hook-full">{{data[data.hook_type]}}</pre></NCollapseTransition>
        </div>
        <div class="wb-hook-actions">
          <NSwitch :value="row.enabled" :aria-label="'启用钩子 '+eventName(row.event)" :disabled="disabled" @update:value="v=>enable(row,v)"/>
          <NButton size="small" :disabled="disabled" @click="edit(row)"><SettingIcon name="edit"/>编辑</NButton>
          <NButton size="small" type="error" quaternary :disabled="disabled" @click="remove=row"><SettingIcon name="delete"/>删除</NButton>
        </div>
      </li>
    </ul>
    <p v-if="busy&&!matches.length&&!issue" role="status">读取中…</p>
    <div v-else-if="!matches.length&&!issue" class="settings-resource-list hook-empty-card"><DadaEmpty :heading="rows.length?'没有匹配的钩子。':'暂无钩子'" :body="rows.length?'':'例如在调用终端前注入一段路径约定提示词'">
      <NButton v-if="!rows.length" size="small" :disabled="disabled" @click="edit()"><SettingIcon name="plus"/>新建钩子</NButton>
      <NButton v-if="rows.length" size="small" @click="clearFilter">清除筛选</NButton>
    </DadaEmpty></div>
    <NPagination v-if="matches.length>pageSize" :page="page" :page-size="pageSize" :item-count="matches.length"
      :page-slot="5" @update:page="pages"/>
    <NModal :show="open" preset="card" :title="editId===undefined?'新建钩子':'编辑钩子'" style="width:min(590px,94vw)"
      :closable="!busy" :close-on-esc="!confirmation&&!busy" :mask-closable="!busy" @update:show="v=>{if(!v)cancel()}">
      <div class="wb-hook-form" :inert="busy">
        <strong>触发事件</strong><SettingChoice :config="{value:draft.event,options:eventOptions,'aria-label':'触发事件',onUpdateValue:event}"/>
        <small>{{hookTypes.find(t=>t.value===draft.event)?.note||'请选择支持的事件。'}}</small>
        <strong>工具匹配</strong><NInput :value="draft.matcher" :input-props="{'aria-label':'工具匹配'}"
          placeholder="仅工具事件生效，留空匹配全部" clearable @update:value="matcher=>patch({matcher})"/>
        <strong>动作类型</strong><div class="wb-hook-actions" role="group" aria-label="动作类型">
          <NButton size="small" :type="prompt?'primary':'default'" :disabled="busy" @click="patch({hook_type:'prompt'})">注入提示词</NButton>
          <NButton size="small" :type="prompt?'default':'primary'" :disabled="busy" @click="patch({hook_type:'command'})">执行命令</NButton>
        </div>
        <strong>{{label}}</strong><NInput :type="prompt?'textarea':'text'" :value="draft[draft.hook_type]" :input-props="{'aria-label':label}"
          :autosize="prompt?{minRows:3,maxRows:6}:false" @update:value="v=>patch(prompt?{prompt:v}:{command:v})"/>
        <small v-if="!prompt">本地脚本配置（仅保存元数据，实际是否执行取决于当前后端运行能力）。不要填写不可信内容。</small>
        <div class="wb-hook-actions"><strong>启用状态</strong>
          <NSwitch aria-label="启用状态" :value="draft.enabled" @update:value="enabled=>patch({enabled})"/></div>
        <div v-if="issue" role="alert">{{issue}}</div>
      </div>
      <template #footer><div class="wb-hook-actions end">
        <NButton size="small" :disabled="busy" @click="cancel">取消</NButton>
        <NButton size="small" type="primary" :disabled="disabled||!prepareRecord(draft)" @click="save()">
          {{editId===undefined?'创建':'保存'}}</NButton>
      </div></template>
    </NModal>
    <NModal :show="!!remove" preset="dialog" type="error" title="删除钩子？"
      :content="remove?'确认删除「'+eventName(remove.event)+'」这一条配置？':''" positive-text="删除" negative-text="取消"
      @update:show="v=>{if(!v&&!busy)remove=undefined}" @positive-click="erase"/>
    <NModal :show="!!confirmation" preset="dialog" :type="confirmation==='discard'?'error':'warning'" :title="confirmation==='discard'?'放弃草稿？':'确认启用本地脚本？'"
      :content="confirmation==='discard'?'未保存的修改将丢失。':'确认保存为启用状态？若当前后端支持该事件分发，匹配时可能执行此脚本，仅在已阅读并信任内容时继续。'"
      :positive-text="confirmation==='discard'?'放弃':'确认启用'" negative-text="取消" @positive-click="apply"
      @update:show="v=>{if(!v)confirmation=undefined}"/>
  </div>
</template>
<style scoped>
/* 列表保持旧版单行摘要，展开仍能查看全文；提交或启用前的确认不因视觉复刻而省略。 */
.hook-toggle {display:flex;align-items:center;gap:6px;max-inline-size:100%;padding:2px 0;border:0;background:transparent;color:var(--text-2);font:inherit;text-align:left;cursor:pointer}
.hook-toggle:focus-visible {outline:2px solid var(--accent);outline-offset:2px;border-radius:var(--r-md)}
.hook-caret {display:inline-block;transition:transform var(--dur-fast,150ms) ease;flex-shrink:0}
.hook-caret.is-open {transform:rotate(90deg)}
.hook-preview {display:inline-block;min-width:0;max-inline-size:calc(100% - 1.5em);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}
.hook-full {margin:6px 0 0;padding:8px 10px;border-radius:var(--r-md);background:var(--bg-elevated);border:1px solid var(--border);overflow:auto}
</style>

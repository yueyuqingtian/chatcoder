<script setup lang="ts">
import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {rolePageSize} from "../../core/roleText";
import {NDropdown,NInput,NTooltip} from "naive-ui";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import type {Catalog} from "../../room-roles/Library";
import type {CollabHost} from "../../plugins/collaboration";
import Glyph from "../../design/atoms/Glyph.vue";
import MemberEditor from "./MemberEditor.vue";
import TeamAvatar from "./TeamAvatar.vue";
import {errorMessage,unique,rolePath,type Person,type Role} from "./team";

const p=defineProps<{host:CollabHost;view:Catalog;create:()=>void;roles:Role[];busy:boolean}>();
const emit=defineEmits<{refresh:[]}>();
const sources=shallowRef(p.host.state().sources??[]);
onBeforeUnmount(p.host.subscribe(()=>{sources.value=p.host.state().sources??[];}));
const query=ref(""),editing=ref<Person>(),warning=ref(""),writing=ref(false);
const access={readonly:"只读",ask:"按次确认",suggest:"仅提供建议"};
const rows=computed(()=>{
  const settings=new Map(p.roles.map(r=>[r.key,r]));
  const models=new Map(sources.value.flatMap(s=>s.models.map(m=>[s.agent+":"+m.id,m.name] as const)));
  return p.view.items.map(({role,edit,remove},i)=>{
    const entry=settings.get(role.key);
    const pref=entry?.defaults;
    const model=pref&&models.get(pref.agent+":"+pref.model);
    return {role,entry,edit,remove,avatar:String(i%8),
      meta:pref?(model||"模型待确认")+" · "+access[pref.access]:"跟随成员设置"};
  }).sort((a,b)=>Number(a.role.builtIn)-Number(b.role.builtIn));
});
const page=ref(1);
const catalog=computed(()=>{
  const term=query.value.trim().normalize("NFKC").toLowerCase();
  return rows.value.filter(({role,meta})=>!term||[role.name,role.description,role.responsibilities,meta]
    .some(text=>text?.normalize("NFKC").toLowerCase().includes(term)));
});
const pages=computed(()=>Math.max(1,Math.ceil(catalog.value.length/rolePageSize)));
watch(query,()=>page.value=1);
watch(pages,count=>page.value=Math.min(count,page.value));
const visible=computed(()=>catalog.value.slice((page.value-1)*rolePageSize,page.value*rolePageSize));
const groups=computed(()=>[
  {name:"自定义角色",items:visible.value.filter(r=>!r.role.builtIn)},
  {name:"内置角色",items:visible.value.filter(r=>r.role.builtIn)},
].filter(group=>group.items.length));
function configure(r:Role){
  warning.value="";
  editing.value={ref:unique(),agent:"chatcoder",model:"",effort:"",avatar:"0",roles:[r.key],
    display_name:r.name,role_name:r.name,instructions:"",access:"readonly",...r.defaults};
}
async function save(key:string,person?:Person){
  if(writing.value||!key)return;
  writing.value=true;warning.value="";
  try{
    const defaults=person?{model:person.model,variant:person.variant,agent:person.agent,access:person.access,effort:person.effort}:null;
    await http.patch(rolePath+"/"+encodeURIComponent(key),{defaults});
    emit("refresh");
  }catch(e){warning.value=errorMessage(e);}
  finally{writing.value=false;editing.value=undefined;}
}
type Row=typeof catalog.value[number];
function more(action:string,row:Row){
  if(action==="remove")row.remove?.();
  if(action==="defaults"&&row.entry)configure(row.entry);
  if(action==="reset")void save(row.role.key);
}
</script>
<template>
  <div class="co2-roles">
    <div class="co2-row">
      <NInput v-model:value="query" clearable placeholder="按角色名称、模型或职责查找" :input-props="{'aria-label':'搜索角色'}">
        <template #prefix><Glyph :path="GLYPHS.search" :size="15"/></template>
      </NInput>
      <button class="btn btn-primary btn-md" :disabled="busy||writing||view.pending" @click="create">
        <Glyph :path="GLYPHS.plus" :size="14"/>新建角色
      </button>
    </div>
    <div v-if="warning" role="alert">{{warning}}</div>
    <div v-if="pages>1" class="co2-row">
      <small class="co2-grow">{{catalog.length}} 个角色 · {{page}} / {{pages}} 页</small>
      <button class="btn btn-outline btn-sm" :disabled="page===1" @click="page--">上一页</button>
      <button class="btn btn-outline btn-sm" :disabled="page===pages" @click="page++">下一页</button>
    </div>
    <section v-for="group in groups" :key="group.name" class="co2-section">
      <h2>{{group.name}}</h2>
      <div class="co2-sheet">
        <div v-for="row in group.items" :key="row.role.key" class="co2-role co2-row">
          <TeamAvatar :avatar="row.avatar" :size="32"/>
          <div class="co2-grow">
            <strong>{{row.role.name}}</strong>
            <small v-if="row.role.canPlan" class="co2-pill">可规划</small>
            <p>{{row.role.description||row.role.responsibilities}}</p>
            <small>{{row.meta}}</small>
          </div>
          <div class="co2-icons">
            <NTooltip><template #trigger>
              <button class="btn btn-ghost btn-sm btn-icon-only" :disabled="busy||writing" :aria-label="'编辑角色 '+row.role.name" @click="row.edit">
                <Glyph :path="GLYPHS.edit" :size="14"/>
              </button>
            </template>编辑角色与提示词</NTooltip>
            <NDropdown trigger="click" :options="[
              {key:'defaults',label:'默认模型与权限'},
              {key:'reset',label:'恢复成员默认值',disabled:!row.entry?.defaults},
              ...(row.remove?[{key:'remove',label:'删除角色',props:{style:{color:'var(--error)'}}}]:[]),
            ]" @select="k=>more(k,row)">
              <button class="btn btn-ghost btn-sm btn-icon-only" :disabled="busy||writing||view.pending" :aria-label="row.role.name+' 的更多操作'">
                <Glyph :path="GLYPHS.more" :size="15"/>
              </button>
            </NDropdown>
          </div>
        </div>
      </div>
    </section>
    <p v-if="!groups.length" class="co2-placeholder" role="status">{{view.pending?'正在读取角色…':query?'没有匹配的角色':'还没有可用角色'}}</p>
    <MemberEditor v-if="editing" :initial="editing" defaults :people="[]" :roles="roles" :sources="sources"
      @scan="host.scan(true)" @save="person=>save(person.roles[0],person)" @close="editing=undefined"/>
  </div>
</template>

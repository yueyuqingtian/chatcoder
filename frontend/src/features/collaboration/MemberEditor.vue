<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NInput,NModal,NSelect} from "naive-ui";
import {SettingChoice as NamedSelect} from "../../design-support/namedSelect";
import {effortLabel,names} from "../../../../client/src/components/collaboration/model";
import {confirmDialog} from "../../design/confirmStore";
import TeamAvatar from "./TeamAvatar.vue";
import {unique,type Channel,type Person,type Role} from "./team";
const p=defineProps<{initial?:Person;sources:Channel[];people:Person[];roles:Role[];defaults?:boolean}>();
const emit=defineEmits<{save:[person:Person];close:[];scan:[]}>();
const fields=ref<Person>(p.initial?{...p.initial,roles:[...p.initial.roles]}:{
  display_name:"",avatar:String(p.people.length%8),roles:[],role_name:"",instructions:"",agent:"chatcoder",model:"",access:"readonly",effort:"",ref:unique()
});
const providers=computed(()=>{
  const items=new Map<string,{value:string;label:string;source:Channel;models:Channel["models"]}>();
  for(const source of p.sources)for(const model of source.models){
    const value=source.agent+":"+(model.provider_id??model.provider_name??"");
    if(!items.has(value))items.set(value,{value,label:model.provider_name||names[source.agent],source,models:[]});
    items.get(value)!.models.push(model);
  }
  return [...items.values()];
});
const providerId=ref("");
const selected=computed(()=>providers.value.find(s=>s.value===providerId.value));
const model=computed(()=>selected.value?.models.find(m=>m.id===fields.value.model));
function setModel(id:string){
  const m=selected.value?.models.find(m=>m.id===id);if(!m)return;
  fields.value.agent=selected.value!.source.agent;
  fields.value.account_id=selected.value!.source.account_id;
  fields.value.name=m.name;fields.value.model=m.id;fields.value.variant=m.id;fields.value.effort=m.default||"";
}
function setProvider(id:string){providerId.value=id;setModel(selected.value?.models[0]?.id||"");}
function reconcile(){
  const current=providers.value.find(s=>s.source.agent===fields.value.agent&&s.models.some(m=>m.id===fields.value.model));
  if(current)providerId.value=current.value;
  else if(!fields.value.model&&providers.value.length)setProvider(providers.value[0].value);
  else providerId.value="";
}
watch(providers,reconcile,{immediate:true});
const common=computed(()=>p.people.filter(m=>m.ref!==fields.value.ref&&m.agent===fields.value.agent&&selected.value?.models.some(s=>s.id===m.model)));
const changed=ref(false);
async function applyRole(key:string){
  if(!key){fields.value.roles=[];return;}
  const role=p.roles.find(r=>r.key===key);if(!role)return;
  const v=fields.value;
  const message="套用「"+role.name+"」会替换职责与提示词"+(role.defaults?"、模型、思考深度和操作权限":"")+"，是否继续？";
  if((v.instructions.trim()||p.initial||changed.value)&&!await confirmDialog({message}))return;
  v.roles=[key];v.role_name=role.name;
  v.instructions=[role.responsibilities,role.system_prompt].filter(Boolean).join("\n\n");
  if(!v.display_name)v.display_name=role.name;
  if(role.defaults){Object.assign(v,role.defaults);reconcile();}
  changed.value=true;
}
const issue=computed(()=>{
  const v=fields.value;
  if(!p.defaults){
    const name=v.display_name.normalize("NFKC").trim().toLowerCase();
    if(!name||/[\s@]/.test(name))return "请输入不含空格和 @ 的成员名称";
    if(p.people.some(m=>m.ref!==v.ref&&m.display_name.normalize("NFKC").trim().toLowerCase()===name))return "这个名字已被使用，请换一个";
  }
  if(!selected.value||!model.value)return "当前模型不可用，请重新选择或扫描";
  if(fields.value.agent==="codex"&&!p.defaults&&!selected.value.source.account_id)return "请在接入与账号中登录 Codex";
  return "";
});
const submitted=ref(false);
async function save(){
  submitted.value=true;
  if(issue.value)return;
  const v=fields.value;
  if(p.initial&&p.initial.account_id&&p.initial.account_id!==selected.value?.source.account_id&&
    !await confirmDialog({message:"账号已变化。使用当前账号并开始独立上下文？原有消息将保留。"}))return;
  if(v.access==="ask"&&p.initial?.access!=="ask"&&!await confirmDialog({message:"允许该成员在通道支持时逐次请求操作权限？每次操作仍需确认。"}))return;
  emit("save",{...v,display_name:v.display_name.trim(),account_id:selected.value?.source.account_id,name:model.value?.name});
}
</script>
<template>
  <NModal :show="true" preset="card" class="co2-modal" :style="{width:'min(512px,94vw)'}" :title="defaults?'角色的模型与权限':initial?'编辑成员':'添加成员'" @update:show="v=>{if(!v)emit('close')}">
    <form class="co2-form" @submit.prevent="save">
      <template v-if="!defaults">
        <div class="co2-wide">
          <span>成员头像</span>
          <div class="co2-avatars" role="radiogroup" aria-label="选择成员头像">
            <button v-for="n in 8" :key="n" class="btn btn-ghost btn-md co2-avatar-btn" type="button" role="radio" :aria-label="'头像 '+n" :aria-checked="fields.avatar===String(n-1)" :aria-pressed="fields.avatar===String(n-1)" @click="fields.avatar=String(n-1)">
              <TeamAvatar :avatar="String(n-1)"/>
              <span v-if="fields.avatar===String(n-1)" class="co2-avatar-dot" aria-hidden="true">✓</span>
            </button>
          </div>
        </div>
        <label>成员名称<NInput v-model:value="fields.display_name" autofocus :maxlength="32" placeholder="例如 小满" :input-props="{'aria-label':'成员名称'}"/></label>
        <label>角色<NSelect filterable tag clearable :value="fields.roles[0]||fields.role_name||null" :options="roles.map(r=>({value:r.key,label:r.name}))" placeholder="选择或输入角色" @update:value="v=>{if(roles.some(r=>r.key===v))applyRole(v);else{fields.roles=[];fields.role_name=v||''}}"/></label>
      </template>
      <label>供应商<NamedSelect :config="{'aria-label':'供应商',filterable:true,value:providerId||null,options:providers,placeholder:'选择供应商',onUpdateValue:v=>setProvider(String(v))}"/></label>
      <label>模型<NamedSelect :config="{'aria-label':'模型',filterable:true,value:fields.model||null,options:selected?.models.map(m=>({value:m.id,label:m.model_name||m.name}))??[],placeholder:'选择模型',onUpdateValue:v=>setModel(String(v))}"/></label>
      <small v-if="common.length" class="co2-wide">{{common.map(m=>m.display_name).join("、")}} 也使用此供应商。每位成员拥有独立上下文。</small>
      <small v-if="!model" class="co2-wide">未找到可用模型。<button class="btn btn-ghost btn-sm" type="button" @click="emit('scan')">重新扫描</button></small>
      <label>思考深度<NamedSelect :config="{'aria-label':'思考深度',value:fields.effort,disabled:!model?.efforts?.length,options:[{value:'',label:'跟随模型'},...(model?.efforts??[]).filter(Boolean).map(value=>({value,label:effortLabel(value)}))],onUpdateValue:v=>fields.effort=String(v)}"/></label>
      <label>操作权限<NamedSelect :config="{'aria-label':'操作权限',value:fields.access,options:[{value:'suggest',label:'仅提供建议'},{value:'readonly',label:'只读'},{value:'ask',label:'按次确认',disabled:fields.agent!=='antigravity'}],onUpdateValue:v=>{if(v==='suggest'||v==='readonly'||v==='ask')fields.access=v}}"/></label>
      <small v-if="fields.agent!=='chatcoder'" class="co2-wide">当前 CLI 使用独立会话串行工作。Codex 仅开放只读，Antigravity 使用规划模式。</small>
      <label v-if="!defaults" class="co2-wide">职责与提示词<NInput v-model:value="fields.instructions" type="textarea" :rows="3" :maxlength="8000" placeholder="希望这位成员关注什么？"/></label>
      <div v-if="submitted&&issue" role="alert" class="co2-wide">{{issue}}</div>
      <div class="co2-actions co2-wide">
        <button type="button" class="btn btn-ghost btn-md" @click="emit('close')">取消</button>
        <button type="submit" class="btn btn-primary btn-md">{{defaults||initial?'保存':'添加成员'}}</button>
      </div>
    </form>
  </NModal>
</template>

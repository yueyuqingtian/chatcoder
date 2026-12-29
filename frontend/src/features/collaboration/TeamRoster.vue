<script setup lang="ts">
import {ref,onMounted,shallowRef} from "vue";
import {NDropdown,NTooltip} from "naive-ui";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {confirmDialog} from "../../design/confirmStore";
import Glyph from "../../design/atoms/Glyph.vue";
import MemberEditor from "./MemberEditor.vue";
import TeamAvatar from "./TeamAvatar.vue";
import {labelOf,rolePath,unique,type Person,type Role,type Roster,type Channel} from "./team";
const p=defineProps<{modelValue:Roster;sources:Channel[];disabled?:boolean;compact?:boolean}>();
const emit=defineEmits<{"update:modelValue":[v:Roster];scan:[];cancel:[]}>();
const roles=shallowRef<Role[]>([]),editing=ref<Person|null>(),notice=ref("");
const open=(person?:Person)=>{editing.value=person??null;};
defineExpose({open});
onMounted(async()=>{try{roles.value=await http.get<Role[]>(rolePath);}catch{notice.value="角色库暂时不可用，可以填写自定义角色。";}});
function update(members:Person[],lead=p.modelValue.lead_ref){
  emit("update:modelValue",{members,lead_ref:members.some(m=>m.ref===lead)?lead:members[0]?.ref??""});
}
function save(person:Person){
  const rows=[...p.modelValue.members];
  const ix=rows.findIndex(m=>m.ref===person.ref);
  if(ix<0)rows.push(person);else rows[ix]=person;
  update(rows);editing.value=undefined;
}
async function action(k:string,i:number){
  const rows=[...p.modelValue.members],m=rows[i];
  if(k==="copy"){
    let n=2;while(rows.some(v=>v.display_name===m.display_name+" "+n||v.display_name===m.display_name+n))n++;
    open({...m,member_id:undefined,ref:unique(),display_name:m.display_name+n});return;
  }
  if(k==="lead"){update(rows,m.ref);return;}
  if(k==="remove"){
    if(!await confirmDialog({message:"移出「"+m.display_name+"」？历史消息会保留，重新添加后将使用新身份。",danger:true}))return;
    rows.splice(i,1);
  }else{
    const target=k==="up"?i-1:i+1;
    if(!rows[target])return;
    [rows[target],rows[i]]=[rows[i],rows[target]];
  }
  update(rows);
}
</script>
<template>
  <div class="co2-roster">
    <div v-for="(m,i) in modelValue.members" :key="m.ref" class="co2-person">
      <TeamAvatar :avatar="m.avatar" :size="34"/>
      <button class="btn btn-ghost btn-md" type="button" :disabled="disabled" :aria-label="'编辑 '+m.display_name" @click="open(m)">
        <span><b>{{m.display_name}}</b> <small>{{m.role_name}}</small> <small v-if="m.ref===modelValue.lead_ref">负责人</small></span>
        <small>{{labelOf(m,sources)}}</small>
      </button>
      <NDropdown trigger="click" :options="[{key:'lead',label:'设为负责人',disabled:m.ref===modelValue.lead_ref},{key:'copy',label:'复制为新成员'},{key:'up',label:'上移',disabled:!i},{key:'down',label:'下移',disabled:i===modelValue.members.length-1},{key:'remove',label:'移出团队',props:{style:{color:'var(--error)'}}}]" @select="v=>action(v,i)">
        <button type="button" class="btn btn-ghost btn-sm btn-icon-only" :disabled="disabled" :aria-label="m.display_name+' 的更多操作'"><Glyph :path="GLYPHS.more"/></button>
      </NDropdown>
    </div>
    <p v-if="!modelValue.members.length&&!compact" class="co2-hint">从一位成员开始，同一个模型可以分配给不同角色。</p>
    <p v-if="notice" class="co2-hint">{{notice}}</p>
    <button v-if="compact&&!modelValue.members.length" type="button" class="btn btn-outline btn-block btn-md"
      :disabled="disabled" aria-label="添加成员" @click="open()">
      <span class="co2-team-icon"><Glyph :path="GLYPHS.team" :size="19"/></span>
      <span class="co2-grow"><strong>添加成员</strong><small>从一位成员开始，同一模型可担任不同角色。</small></span>
      <Glyph :path="GLYPHS.plus" :size="16"/>
    </button>
    <NTooltip v-else><template #trigger><button type="button" class="btn btn-outline btn-md" :disabled="disabled" @click="open()"><Glyph :path="GLYPHS.plus" :size="14"/>添加成员</button></template>每位成员独立选择角色、模型和权限</NTooltip>
    <MemberEditor v-if="editing!==undefined" :people="modelValue.members" :roles="roles" :sources="sources" :initial="editing??undefined" @scan="emit('scan')" @save="save" @close="editing=undefined;emit('cancel')"/>
  </div>
</template>

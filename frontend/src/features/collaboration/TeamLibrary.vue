<script setup lang="ts">
import {ref} from "vue";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import {NInput,NModal,NDropdown} from "naive-ui";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {confirmDialog} from "../../design/confirmStore";
import TeamAvatar from "./TeamAvatar.vue";
import TeamRoster from "./TeamRoster.vue";
import {labelOf,copyRoster,teamPath,unique,errorMessage,type Template,type Channel,type Roster} from "./team";
const p=defineProps<{teams:Template[];sources:Channel[];defaultId:string}>();
const emit=defineEmits<{default:[id:string];start:[id:string];changed:[];scan:[]}>();
const draft=ref<Roster>({members:[],lead_ref:""}),open=ref(false),name=ref(""),busy=ref(false),warning=ref("");
let editing:Template|undefined,request="";
function edit(t?:Template,clone=false){
  editing=clone?undefined:t;request=unique();
  name.value=t?t.name+(clone?" 副本":""):"";
  draft.value=t?copyRoster(t.members,t.lead_ref):{members:[],lead_ref:""};
  warning.value="";open.value=true;
}
async function save(){
  if(busy.value)return;
  if(!name.value.trim()||!draft.value.members.length){warning.value="填写团队名称并添加至少一位成员。";return;}
  busy.value=true;warning.value="";
  const body={name:name.value.trim(),...draft.value,request_id:request,revision:editing?.revision};
  try{
    if(editing)await http.patch(teamPath+"/"+editing.id,body);else await http.post(teamPath,body);
    open.value=false;emit("changed");
  }catch(e){warning.value=errorMessage(e);}
  finally{busy.value=false;}
}
async function more(action:string,t:Template){
  if(action==="start"){emit("start",t.id);return;}
  if(action==="copy"){edit(t,true);return;}
  if(action==="default"){emit("default",t.id===p.defaultId?"":t.id);return;}
  if(action!=="delete"||t.id===p.defaultId)return;
  if(!await confirmDialog({message:"删除团队模板「"+t.name+"」？已创建的会话不受影响。",danger:true}))return;
  try{await http.del(teamPath+"/"+t.id+"?revision="+t.revision);emit("changed");}
  catch(e){warning.value=errorMessage(e);}
}
</script>
<template>
  <section class="co2-section">
    <div class="co2-row">
      <div class="co2-grow"><h2>团队模板</h2><p>保存常用的成员组合。已开始的会话会保留原有成员。</p></div>
      <button class="btn btn-primary btn-md" @click="edit()"><Glyph :path="GLYPHS.plus" :size="14"/>新建团队</button>
    </div>
    <div v-if="!teams.length" class="co2-placeholder">
      <Glyph :path="GLYPHS.team" :size="26"/>
      <strong>还没有团队模板</strong>
      <p>点击「新建团队」添加成员，也可以在新建协作时保存阵容。</p>
    </div>
    <p v-if="warning&&!open" role="alert">{{warning}}</p>
    <div class="co2-templates">
      <article v-for="t in teams" :key="t.id" class="co2-sheet co2-template">
        <header class="co2-row">
          <Glyph :path="GLYPHS.team" :size="16"/>
          <strong class="co2-grow">{{t.name}}</strong>
          <small v-if="t.id===defaultId" class="co2-pill">默认团队</small>
          <NDropdown trigger="click" :options="[
            {key:'copy',label:'复制为新团队'},{key:'start',label:'用此团队新建协作'},
            {key:'default',label:t.id===defaultId?'取消默认':'设为默认'},
            {key:'delete',label:t.id===defaultId?'请先取消默认再删除':'删除模板',disabled:t.id===defaultId,props:{style:{color:'var(--error)'}}},
          ]" @select="v=>more(v,t)">
            <button class="btn btn-ghost btn-sm btn-icon-only" :aria-label="t.name+' 的更多操作'"><Glyph :path="GLYPHS.more"/></button>
          </NDropdown>
        </header>
        <div class="co2-people">
          <div v-for="m in t.members" :key="m.ref" class="co2-row">
            <TeamAvatar :avatar="m.avatar" :size="30"/>
            <div class="co2-grow">
              <strong>{{m.display_name}}</strong>
              <Glyph v-if="m.ref===t.lead_ref" :path="GLYPHS.crown" :size="13" aria-label="负责人"/>
              <small>{{m.role_name||'成员'}}</small>
            </div>
            <small class="co2-model">{{labelOf(m,sources)}}</small>
          </div>
        </div>
        <footer class="co2-row">
          <small class="co2-grow">{{t.members.length}} 位成员</small>
          <button v-if="t.id!==defaultId" class="btn btn-ghost btn-sm" @click="emit('default',t.id)">设为默认</button>
          <button class="btn btn-outline btn-sm" @click="edit(t)"><Glyph :path="GLYPHS.edit" :size="13"/>编辑</button>
          <button class="btn btn-primary btn-sm" :aria-label="'开始协作 · '+t.name" @click="emit('start',t.id)">使用</button>
        </footer>
      </article>
    </div>
    <NModal v-model:show="open" preset="card" class="co2-modal" :title="editing?'编辑团队':'新建团队'" :style="{width:'min(530px,94vw)'}">
      <label>团队名称<NInput v-model:value="name" :maxlength="60" autofocus placeholder="例如 研发小组" :input-props="{'aria-label':'团队名称'}"/></label>
      <TeamRoster v-model="draft" :sources="sources" @scan="emit('scan')"/>
      <p v-if="warning" role="alert">{{warning}}</p>
      <div class="co2-actions"><button class="btn btn-ghost btn-md" @click="open=false">取消</button><button class="btn btn-primary btn-md" :disabled="busy" @click="save">保存团队</button></div>
    </NModal>
  </section>
</template>

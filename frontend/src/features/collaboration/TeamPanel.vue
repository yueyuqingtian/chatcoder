<script setup lang="ts">
import {computed,nextTick,ref} from "vue";
import {NInput,NModal,NCollapseTransition,NTooltip} from "naive-ui";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {statusLabel} from "../../../../client/src/components/collaboration/model";
import {confirmDialog} from "../../design/confirmStore";
import Glyph from "../../design/atoms/Glyph.vue";
import TeamActivity from "./TeamActivity.vue";
import TeamHistory from "./TeamHistory.vue";
import TeamWorkspace from "./TeamWorkspace.vue";
import TeamRoster from "./TeamRoster.vue";
import TeamAvatar from "./TeamAvatar.vue";
import {attachAccounts,copyRoster,errorMessage,teamPath,unique,type Roster,type TeamRoom} from "./team";
import type {TeamSession} from "./teamSession";
const p=defineProps<{ctx:TeamSession}>();
const {vm}=p.ctx;
const {sources,scan}=vm;
const edit=ref(false),saveTemplate=ref(false),teamName=ref(""),warning=ref(""),saving=ref(false);
const roster=ref<Roster>({members:[],lead_ref:""}),editor=ref<InstanceType<typeof TeamRoster>>();
const focus=computed(()=>p.ctx.room.members.find(m=>m.member_id===p.ctx.focusId));
const members=computed(()=>p.ctx.room.members.map(m=>{
  const latest=p.ctx.rounds.slice().reverse().find(r=>r.jobs.some(j=>j.member_id===m.member_id));
  const jobs=latest?.jobs.filter(j=>j.member_id===m.member_id)??[];
  const j=jobs.find(j=>j.state==="running")??jobs.at(-1);
  const usage=j?.handoff??[...jobs].reverse().find(v=>v.handoff)?.handoff;
  const used=j?.usage?.prompt_tokens??j?.usage?.input_tokens??(usage?usage.fixed_tokens+usage.history_tokens:undefined);
  const window=usage?.window||m.window;
  const level=used!=null&&window?Math.min(100,Math.round(100*used/window)):null;
  const status=j?.stage||(j?statusLabel[j.state]||"已跳过":"已配置");
  return {m,j,level,status,latest,preview:(j?.error||j?.text||j?.step_title||"暂无产出").replace(/\*\*(.*?)\*\*/g,"$1").slice(0,460)};
}));
const name=computed(()=>vm.directory.teams.value.find(t=>t.id===(p.ctx.room as TeamRoom&{team_origin?:{id:string}}).team_origin?.id)?.name||"会话团队");
let revision=0,request="";
async function open(template=false,add=false,memberId?:string){
  if(!sources.value.length)void scan();
  warning.value="";saveTemplate.value=template;teamName.value=name.value;
  roster.value=copyRoster(p.ctx.room.members,p.ctx.room.lead_member_id,!template);
  revision=p.ctx.room.roster_rev;request=unique();edit.value=true;
  await nextTick();
  if(add)editor.value?.open();
  if(memberId)editor.value?.open(roster.value.members.find(m=>m.member_id===memberId));
}
async function save(){
  if(saving.value||!roster.value.members.length)return;
  saving.value=true;warning.value="";
  try{
    if(saveTemplate.value){
      if(!teamName.value.trim())throw Error("请填写团队名称");
      await http.post(teamPath,{...roster.value,request_id:request,name:teamName.value.trim()});
      await vm.directory.reload();vm.s.notify("团队已保存，可在其他项目中复用");
    }else{
      const body=attachAccounts(roster.value,sources.value);
      await http.patch(p.ctx.path,{...body,contract_version:2,roster_rev:revision,default_strategy:p.ctx.room.default_strategy});
      await vm.read();p.ctx.focusId="";
    }
    edit.value=false;
  }catch(e){warning.value=errorMessage(e);}finally{saving.value=false;}
}
async function reset(){
  const m=focus.value;if(!m||!await confirmDialog({message:"重置「"+m.display_name+"」的上下文？既有历史保持可读。",danger:true}))return;
  const r=p.ctx.room;
  await p.ctx.action(async()=>{await http.patch(p.ctx.path,{...copyRoster(r.members,r.lead_member_id,true),contract_version:2,roster_rev:r.roster_rev,default_strategy:r.default_strategy,reset_contexts:[m.member_id]});});
}
function direct(id:string){
  if(p.ctx.select(id)){p.ctx.requestFocus();p.ctx.focusId="";}
}
</script>
<template>
  <TeamActivity v-if="ctx.tab==='activity'" :ctx="ctx"/>
  <TeamWorkspace v-else-if="ctx.tab==='workspace'" :ctx="ctx"/>
  <TeamHistory v-else-if="ctx.tab==='history'" :ctx="ctx"/>
  <section v-else class="co2-team-list">
    <div class="co-wb-scroll co2-rail">
      <div class="co2-row"><b class="co2-grow">{{name}} · {{members.length}} 人</b>
        <button class="btn btn-ghost btn-sm" :disabled="!ctx.canEdit" @click="open()">编辑团队</button>
      </div>
      <article v-for="{m,j,status,level,latest,preview} in members" :key="m.member_id" class="co2-member" :data-state="j?.state">
        <div class="co2-row">
          <button class="btn btn-ghost btn-md" :aria-expanded="ctx.focusId===m.member_id"
            @click="ctx.focusId=ctx.focusId===m.member_id?'':m.member_id">
            <TeamAvatar :avatar="m.avatar" :size="30"/>
            <span class="co2-grow"><b>{{m.display_name}}</b><small class="co-clip">{{m.role_name||'成员'}} {{m.member_id===ctx.room.lead_member_id?'· 负责人':''}}</small></span>
          </button>
          <NTooltip placement="bottom-end" :keep-alive-on-hover="false" :delay="320" :style="{pointerEvents:'none'}"><template #trigger>
            <button type="button" class="btn btn-ghost btn-sm btn-icon-only" :aria-label="'提及 '+m.display_name" :disabled="ctx.room.archived" @click="direct(m.member_id)">@</button>
          </template>单独发给 {{m.display_name}}</NTooltip>
          <NTooltip placement="bottom-end" :keep-alive-on-hover="false" :delay="320" :style="{pointerEvents:'none'}"><template #trigger>
            <button class="btn btn-ghost btn-sm btn-icon-only" :aria-label="'配置 '+m.display_name" :disabled="!ctx.canEdit" @click="open(false,false,m.member_id)"><Glyph :path="GLYPHS.setting" :size="14"/></button>
          </template>配置此成员</NTooltip>
        </div>
        <div class="co2-row"><small class="co2-grow co-clip">{{m.name||m.model}}</small><small class="co2-status">{{status}}</small></div>
        <div v-if="vm.directory.prefs.value.collab_show_context_bar&&level!=null" class="co2-row">
          <progress :max="100" :value="level" :aria-label="m.display_name+' 上下文占用'"/><small>约 {{level}}%</small>
        </div>
        <NCollapseTransition :show="ctx.focusId===m.member_id">
          <div class="co2-member-more">
            <small>职责</small><p>{{m.instructions||'没有额外职责说明'}}</p>
            <small>最近产出</small><p class="co2-excerpt">{{preview}}</p>
            <div class="co2-row">
              <button class="btn btn-ghost btn-sm" @click="ctx.go('activity',m.member_id)">查看进展</button>
              <button v-if="latest" class="btn btn-ghost btn-sm" @click="ctx.jump(latest.id)">定位原文</button>
            </div>
            <button class="btn btn-ghost btn-sm" data-danger :disabled="!ctx.canEdit" @click="reset">重置此成员上下文</button>
          </div>
        </NCollapseTransition>
      </article>
      <small v-if="!ctx.canEdit&&!ctx.room.archived">完成当前任务并处理队列后可以编辑成员。</small>
    </div>
    <footer class="co2-row">
      <button type="button" class="btn btn-outline btn-md" :disabled="!ctx.canEdit" @click="open(false,true)"><Glyph :path="GLYPHS.plus" :size="14"/>添加成员</button>
      <button type="button" class="btn btn-ghost btn-md" @click="open(true)">保存为模板</button>
    </footer>
    <NModal v-model:show="edit" preset="card" class="co2-modal" :style="{width:'min(520px,94vw)'}" :title="saveTemplate?'保存为团队模板':'编辑会话团队'">
      <label v-if="saveTemplate">团队名称<NInput v-model:value="teamName" placeholder="例如 研发小组" :maxlength="60" :input-props="{'aria-label':'团队名称'}"/></label>
      <small v-else>改名不会改变旧消息。更换模型、职责或权限将开始独立上下文。</small>
      <TeamRoster ref="editor" v-model="roster" :sources="sources" @scan="scan(true)"/>
      <p v-if="warning" role="alert">{{warning}}</p>
      <div class="co2-actions"><button class="btn btn-ghost btn-md" @click="edit=false">取消</button><button class="btn btn-primary btn-md" :disabled="saving||!roster.members.length" @click="save">保存团队</button></div>
    </NModal>
  </section>
</template>

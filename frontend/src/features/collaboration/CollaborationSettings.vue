<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {NCollapseTransition,NInput,NModal,NSwitch,NTooltip} from "naive-ui";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import type {Agent} from "../../../../client/src/components/collaboration/model";
import {views,TIMEOUT_STEPS,type CollabConfig} from "../../core/collaboration";
import {usePreferences} from "../../plugins/usePreferences";
import type {CollabHost} from "../../plugins/collaboration";
import Glyph from "../../design/atoms/Glyph.vue";
import {SettingChoice as NamedSelect} from "../../design-support/namedSelect";
import GeneralChoice from "../settings/GeneralChoice.vue";
import SettingRow from "../settings/GeneralRow.vue";
import TeamLibrary from "./TeamLibrary.vue";
import RoleLibrary from "./RoleLibrary.vue";
import CollabAvatar from "./CollabAvatar.vue";
import CollabPreview from "./CollabPreview.vue";
import IntegerLimitField from "./IntegerLimitField.vue";
import {teamPath,errorMessage,modes,type Template} from "./team";
import {strategyNotes,modeLabel,teamLabel} from "./teamChoices";
import {tabs,viewDetails,displays,recipients,groups,permissions,toggles,type SettingsTab} from "./collabSettingsData";
import "./team.css";
import "../../plugins/collaboration.css";

const {host}=defineProps<{host:CollabHost;isolated?:boolean}>();
let release:(()=>void)|undefined;
const vHostAccounts={
  mounted(el:HTMLElement){release=host.mountAccounts?.(el);},
  beforeUnmount(){release?.();release=undefined;},
};
const paths=[["Codex","collab_codex_path"],["Antigravity","collab_agy_path"]] as const;
const page=ref<SettingsTab>(host.initialPanel??"sources"),showPaths=ref(false),refreshing=ref(false);
const local=shallowRef(host.state());
const menuOnly=ref(false),previewOpen=ref(false),layout=ref<HTMLElement>(),compact=ref(false);
const header=shallowRef<HTMLElement|null>(null);
watch(layout,(el,_,cleanup)=>{
  if(!el)return;
  header.value=el.closest(".ui-page-inner")?.querySelector("#native-page-actions")??null;
  compact.value=el.clientWidth<=880;menuOnly.value=el.clientWidth<610;
  const observer=new ResizeObserver(([entry])=>{compact.value=entry.contentRect.width<=880;menuOnly.value=entry.contentRect.width<610;});
  observer.observe(el);cleanup(()=>observer.disconnect());
},{flush:"post"});
function navigate(value:unknown){
  const next=tabs.find(([key])=>key===value);
  if(!next||page.value===next[0])return;
  page.value=next[0];previewOpen.value=false;
  void nextTick(()=>{
    const scroll=layout.value?.closest(".ui-page");
    if(scroll)scroll.scrollTop=0;
  });
}
const confirmation=shallowRef<{label:string;run:()=>void}>();
const teams=shallowRef<Template[]>([]),teamWarning=ref(""),loadingTeams=ref(false);
let loadId=0;
async function loadTeams(){
  if(host.capabilities?.contract_version!==2)return;
  const id=++loadId;
  loadingTeams.value=true;
  try{
    const result=await http.get<Template[]>(teamPath,signal);
    if(id===loadId&&!signal.aborted){teams.value=result;teamWarning.value="";}
  }catch(e){if(id===loadId&&!signal.aborted)teamWarning.value=errorMessage(e);}
  finally{if(id===loadId)loadingTeams.value=false;}
}
const {cfg,patch,flush,signal,readFailed,writeFailed,load,saving,saved}=usePreferences<CollabConfig>(host,()=>{
  void loadTeams();host.scan(false);
});
const chosenTeam=computed(()=>teams.value.find(t=>t.id===cfg.value?.collab_default_team_id));
const teamOptions=computed(()=>[{value:"",label:"临时组队"},...teams.value.map(t=>({value:t.id,label:t.name}))]);
const teamCaption=teamLabel(()=>teams.value);
const status=computed(()=>saving.value?"保存中…":writeFailed.value?"尚未保存":saved.value?"已保存":"自动保存");
const busy=computed(()=>local.value.scanning||refreshing.value);
const ready=computed(()=>local.value.items.filter(x=>x.status>0).length);
// plan-core4-1228：已找到安装位置并不代表已获取可用的协作模型，避免引导用户重复配置路径。
function installed(id:string){return !!local.value.sources?.find(s=>s.agent===id)?.installed;}
function sourceNote(item:ReturnType<typeof host.state>["items"][number]){
  if(item.status<0)return "正在检测本机环境…";
  if(item.status>0)return "已接入 "+item.status+" 个模型";
  if(item.error)return item.error;
  if(item.id==="chatcoder")return "请先配置模型";
  return installed(item.id)?"已检测到程序，暂未获取到可用模型":"未检测到程序，请检查安装位置";
}
const ordered=computed(()=>[...local.value.items].sort((a,b)=>Number(b.id==="chatcoder")-Number(a.id==="chatcoder")));
const ranges=[
  ["collab_handoff_rounds","保留近期任务","只带入已结束的任务，0 表示仅本轮。",[4,10,20,50,100,500],"轮"],
  ["collab_handoff_max_chars","每位成员的交接上限","实际带入量取决于接收模型的可用上下文。",[8000,32000,100000,250000,1000000],"字"],
] as const;
const choosing=ref(""),cliError=ref(""),scanNotice=ref("");
const modern=computed(()=>!!cfg.value&&host.capabilities?.contract_version===2);
const options=tabs.map(([value,label])=>({value,label}));
const strategies=modes.map(m=>[m.value,m.label] as const);
const legacyModes=[["parallel","并行对照"],["relay","顺序接力"],["orchestrated","规划编排"]] as const;
function choice<T extends string>(label:string,values:readonly (readonly [T,string])[],current:T,change:(next:T)=>void){
  return {"aria-label":label,value:current,options:values.map(([value,label])=>({value,label})),onUpdateValue:(value:unknown)=>{
    const found=values.find(([key])=>key===value);
    if(found&&found[0]!==current)change(found[0]);
  }};
}
async function start(id:string){
  if(!writeFailed.value&&await flush()&&!signal.aborted)host.startTeam?.(id);
}
async function chooseCli(key:typeof paths[number][1],reset=false){
  if(!cfg.value||!host.chooseCli||choosing.value)return;
  choosing.value=key;cliError.value="";
  try{
    const result=await host.chooseCli(key==="collab_codex_path"?"codex":"antigravity",reset);
    if(signal.aborted||result.status==="cancelled")return;
    if(result.status==="selected"){cfg.value={...cfg.value,[key]:result.path??""};return;}
    cliError.value=result.status==="invalid"?"请选择正确的 "+(key==="collab_codex_path"?"codex":"agy")+" 可执行程序。":"未能保存程序位置，请重新选择。";
  }catch{cliError.value="程序位置未确认，请重新读取设置。";}
  finally{choosing.value="";}
}
onBeforeUnmount(host.subscribe(()=>{local.value=host.state();}));
async function refresh(){
  if(busy.value)return;
  refreshing.value=true;
  try{
    if(await flush()&&!signal.aborted){await host.scan(true);scanNotice.value="扫描完成，"+ready.value+" 个来源可用。";}
  }catch{scanNotice.value="检测未完成，请检查程序路径。";}
  finally{refreshing.value=false;}
}
function ask<K extends keyof CollabConfig>(label:string,key:K,value:CollabConfig[K]){
  confirmation.value={label,run:()=>patch(key,value)};
}
function confirm(){confirmation.value?.run();confirmation.value=undefined;}
</script>
<template>
  <div v-if="readFailed" role="alert">未能读取协作设置。<button class="btn btn-outline btn-sm" @click="load">重试</button></div>
  <p v-else-if="!cfg" role="status">正在读取协作设置…</p>
  <div v-else ref="layout" class="wb-collaboration co-settings-panel" :data-panel="page">
    <Teleport v-if="page==='general'&&modern&&host.startTeam" :to="header??'body'" :disabled="!header">
      <button class="btn btn-primary btn-md" :disabled="loadingTeams||!!teamWarning||writeFailed" @click="start(chosenTeam?.id??'')">
        <Glyph :path="GLYPHS.compose" :size="15"/>新建协作
      </button>
    </Teleport>
    <div class="co-pref-nav">
      <GeneralChoice v-if="!menuOnly" label="协作设置分区" size="md" :current="page" :values="tabs" @change="navigate"/>
      <NamedSelect v-else class="co2-narrow" :config="{'aria-label':'协作设置分区',value:page,options,onUpdateValue:navigate}"/>
      <button v-if="compact&&page!=='teams'&&page!=='sources'" type="button" class="btn btn-ghost btn-sm" :aria-expanded="previewOpen" @click="previewOpen=!previewOpen">
        <Glyph :path="GLYPHS.eye" :size="14"/>{{previewOpen?'收起预览':'查看预览'}}
      </button>
      <span class="co-pref-state" role="status" aria-live="polite">
        <Glyph :path="saving?GLYPHS.loading:writeFailed?GLYPHS.exclamationCircle:GLYPHS.checkCircle" :class="{'co-spin':saving}" :size="14"/>{{status}}
      </span>
    </div>
    <div v-if="writeFailed" role="alert" class="co-inline-alert">
      部分设置未保存，请核对其他窗口的更改。<button class="btn btn-outline btn-sm" @click="load">重新读取</button>
      <button class="btn btn-outline btn-sm" :disabled="saving" @click="flush(true)">重试</button>
    </div>
    <div v-if="!modern" role="status">当前资料库或服务尚未升级，暂时只能使用原有协作能力。</div>
    <div v-if="teamWarning" role="alert">{{teamWarning}}<button class="btn btn-outline btn-sm" @click="loadTeams">重新读取</button></div>
    <div class="co2-settings-grid" :class="{'is-library':page==='teams'||page==='sources'}">
      <div :key="page" class="wb-collab-section">
        <template v-if="page==='general'">
          <section class="co2-section">
            <div class="co2-row">
              <h2 class="co2-grow">新建会话</h2>
              <button v-if="modern" class="btn btn-ghost btn-sm" @click="navigate('teams')">管理团队<Glyph path="m9 6 6 6-6 6" :size="13"/></button>
            </div>
            <div class="co2-sheet">
              <SettingRow v-if="modern" label="默认团队" :note="cfg.collab_default_team_id&&!chosenTeam&&!loadingTeams&&!teamWarning?'原模板已失效，请重新选择。':'新建时预选，仍可临时更换。'">
                <NamedSelect :config="{'aria-label':'默认团队',value:chosenTeam?.id??(cfg.collab_default_team_id?null:''),options:teamOptions,
                  placeholder:loadingTeams?'正在读取…':'选择团队',disabled:loadingTeams||!!teamWarning,renderLabel:teamCaption,
                  onUpdateValue:v=>patch('collab_default_team_id',String(v))}"/>
              </SettingRow>
              <SettingRow label="默认协作方式" :note="modern?strategyNotes[cfg.collab_default_strategy]:'每次发送前都可以调整。'">
                <NamedSelect v-if="modern" :config="{...choice('默认协作方式',strategies,cfg.collab_default_strategy,v=>patch('collab_default_strategy',v)),renderLabel:modeLabel}"/>
                <NamedSelect v-else :config="choice('默认协作模式',legacyModes,cfg.collab_default_mode,v=>patch('collab_default_mode',v))"/>
              </SettingRow>
              <SettingRow v-if="modern" label="默认发送给" note="可以在输入框里 @ 指定其他成员。">
                <NamedSelect :config="choice('默认接收人',recipients,cfg.collab_default_recipient,v=>patch('collab_default_recipient',v))"/>
              </SettingRow>
            </div>
          </section>
          <section v-if="modern" class="co2-section">
            <div class="co2-row">
              <h2 class="co2-grow">成员协作</h2>
            </div>
            <div class="co2-sheet">
              <SettingRow label="允许成员主动交流" note="下一轮起，参与成员可以互相提问、反馈和请求复核。">
                <NSwitch aria-label="允许成员主动交流" :value="cfg.collab_allow_member_chat" @update:value="v=>patch('collab_allow_member_chat',v)"/>
              </SettingRow>
              <SettingRow label="自主交流上限" :note="cfg.collab_allow_member_chat?'达到上限后暂停，可追加轮次或直接汇总。':'开启主动交流后可调整。'">
                <IntegerLimitField :model-value="cfg.collab_exchange_limit" :bounds="host.capabilities!.bounds.collab_exchange_limit"
                  :presets="[5,10,20,50,100,200]" label="自主交流上限" unit="轮" :disabled="!cfg.collab_allow_member_chat"
                  @update:model-value="v=>patch('collab_exchange_limit',v)"/>
              </SettingRow>
              <SettingRow label="由负责人汇总" note="讨论或分工结束后，归纳结果与分歧。">
                <NSwitch aria-label="负责人汇总" :value="cfg.collab_auto_summarize" @update:value="v=>patch('collab_auto_summarize',v)"/>
              </SettingRow>
            </div>
          </section>
          <section class="co2-section">
            <h2>交接内容</h2>
            <div class="co2-sheet">
              <SettingRow v-for="[key,label,description,steps,unit] in ranges" :key="key" :label="label" :note="description">
                <IntegerLimitField :model-value="cfg[key]" :bounds="host.capabilities?.bounds[key]??(key==='collab_handoff_rounds'?[0,10]:[1000,32000])"
                  :presets="steps" :label="label" :unit="unit" @update:model-value="v=>patch(key,v)"/>
              </SettingRow>
              <SettingRow label="附带工具摘要" note="仅传递有权读取的文件与工具摘要。">
                <NSwitch aria-label="附带工具摘要" :value="cfg.collab_handoff_include_tools" @update:value="v=>patch('collab_handoff_include_tools',v)"/>
              </SettingRow>
            </div>
          </section>
          <section class="co2-section">
            <h2>执行等待</h2>
            <div class="co2-sheet">
              <SettingRow label="单成员等待超时" note="持续无进展时停止等待，0 表示不限制。">
                <IntegerLimitField label="无进展超时" :model-value="cfg.collab_member_timeout_sec"
                  :bounds="host.capabilities?.bounds.collab_member_timeout_sec??[0,7200]" :presets="TIMEOUT_STEPS" unit="秒"
                  @update:model-value="v=>patch('collab_member_timeout_sec',v)"/>
              </SettingRow>
            </div>
          </section>
          <section class="co2-section">
            <h2>附加指令</h2>
            <div class="co2-sheet">
              <div class="co2-prompt">
                <strong>协作附加提示词</strong><p>可选，作为团队各轮任务的共同要求。</p>
                <NInput type="textarea" :rows="3" placeholder="例如，先核对已有改动，最后汇总风险和待确认事项。"
                  :input-props="{'aria-label':'协作附加提示词'}" :value="cfg.collab_system_prompt" @update:value="v=>patch('collab_system_prompt',v,true)"/>
              </div>
            </div>
          </section>
        </template>
        <template v-else-if="page==='teams'">
          <p v-if="loadingTeams&&!teams.length" role="status">正在读取团队…</p>
          <TeamLibrary v-else-if="modern" :teams="teams" :default-id="cfg.collab_default_team_id" :sources="local.sources??[]"
            @changed="loadTeams" @default="id=>patch('collab_default_team_id',id)" @start="start" @scan="host.scan(true)"/>
          <p v-else>升级服务与资料副本后即可复用团队。</p>
          <RoleLibrary :page="host.rolePage"/>
        </template>
        <template v-else-if="page==='sources'">
          <section class="co2-section" aria-label="接入来源">
            <div class="co2-row">
              <h2 class="co2-grow">接入来源</h2>
              <small>{{ready}} / {{local.items.length}} 可用</small>
              <button class="btn btn-ghost btn-sm" :disabled="busy" @click="refresh">
                <Glyph :path="busy?GLYPHS.loading:GLYPHS.reload" :class="{'co-spin':busy}" :size="14"/>重新扫描
              </button>
            </div>
            <small v-if="scanNotice" role="status">{{scanNotice}}</small>
            <div class="co2-sheet" :aria-busy="busy">
              <div v-for="item in ordered" :key="item.id" class="co2-row co2-source" :data-provider-type="item.id" :data-ready="item.status>0">
                <CollabAvatar :agent="item.id as Agent" :size="30"/>
                <div class="co2-grow">
                  <strong>{{item.name}}</strong>
                  <NTooltip v-if="item.status>0&&item.path">
                    <template #trigger><small tabindex="0" class="co-clip">{{item.status}} 个模型 · {{item.path}}</small></template>{{item.path}}
                  </NTooltip>
                  <small v-else>{{sourceNote(item)}}</small>
                </div>
                <button v-if="item.id==='chatcoder'" class="btn btn-outline btn-sm" @click="host.models">模型管理</button>
                <button v-else-if="host.chooseCli&&host.capabilities?.cli_picker" class="btn btn-outline btn-sm" :disabled="!!choosing"
                  :aria-label="'设置 '+item.name+' 路径'" @click="chooseCli(item.id==='codex'?'collab_codex_path':'collab_agy_path')">设置路径</button>
                <small v-else>{{item.status<0?'检测中':item.status>0?'已就绪':installed(item.id)?'暂无模型':'未就绪'}}</small>
              </div>
              <div class="co2-disclosure">
                <button type="button" class="btn btn-ghost btn-md" :aria-expanded="showPaths" aria-controls="cc-custom-cli" @click="showPaths=!showPaths">
                  <Glyph :path="GLYPHS.folderOpen" :size="14"/>自定义命令行路径
                  <Glyph class="co-caret" :class="{'is-open':showPaths}" path="m9 6 6 6-6 6" :size="13"/>
                </button>
              </div>
              <NCollapseTransition :show="showPaths">
                <div id="cc-custom-cli">
                  <SettingRow v-for="[label,key] in paths" :key="key" :label="label" :note="cfg[key]||'自动查找'">
                    <div v-if="host.chooseCli&&host.capabilities?.cli_picker" class="co2-row">
                      <button type="button" class="btn btn-outline btn-sm" :disabled="!!choosing" :aria-label="'选择 '+label+' 命令行程序'" @click="chooseCli(key)">{{choosing===key?'选择中…':cfg[key]?'重新选择…':'选择程序…'}}</button>
                      <button v-if="cfg[key]" type="button" class="btn btn-ghost btn-sm" :disabled="!!choosing" @click="chooseCli(key,true)">恢复自动查找</button>
                    </div>
                    <small v-else>请在新版桌面端选择程序</small>
                  </SettingRow>
                </div>
              </NCollapseTransition>
            </div>
            <div v-if="cliError" role="alert">{{cliError}}</div>
          </section>
          <div class="co-settings-panel" data-widget="accounts"><slot name="accounts" :sources="local.sources"><div v-host-accounts/></slot></div>
        </template>
        <template v-else-if="page==='permissions'">
          <section v-for="group in groups" :key="group" class="co2-section" :aria-label="group">
            <h2>{{group}}</h2>
            <div class="co2-sheet">
              <SettingRow v-for="item in permissions.filter(p=>p.group===group)" :key="item.key" :label="item.label" :note="item.note">
                <NamedSelect :config="choice(group+' '+item.label,item.options,cfg[item.key],v=>ask(group+' '+item.label,item.key,v))"/>
              </SettingRow>
              <template v-if="group==='Antigravity'">
                <SettingRow v-for="[key,label,description] in toggles" :key="key" :label="label" :note="description">
                  <NSwitch :aria-label="label" :value="cfg[key]" @update:value="v=>ask(label,key,v)"/>
                </SettingRow>
              </template>
            </div>
          </section>

          <section v-if="modern" class="co2-section">
            <h2>主对话</h2>
            <div class="co2-sheet co2-views" role="group" aria-label="默认视图">
              <button v-for="[key,label] in views" :key="key" class="btn btn-ghost btn-block btn-md"
                :aria-pressed="cfg.collab_message_view===key" @click="cfg.collab_message_view!==key&&patch('collab_message_view',key)">
                <Glyph :path="viewDetails[key].icon" :size="16"/>
                <span class="co2-grow"><strong>{{label}}</strong><small>{{viewDetails[key].note}}</small></span>
                <Glyph :path="cfg.collab_message_view===key?GLYPHS.checkCircle:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0'" :size="16"/>
              </button>
            </div>
          </section>
          <section class="co2-section">
            <h2>工作过程</h2>
            <div class="co2-sheet">
              <SettingRow v-for="[key,label,description,name] in displays" :key="key" :label="label" :note="description">
                <NSwitch :aria-label="name" :value="cfg[key]" @update:value="v=>patch(key,v)"/>
              </SettingRow>
            </div>
          </section>
        </template>
      </div>
      <div v-if="page!=='teams'&&page!=='sources'" class="co2-preview-host">
        <NCollapseTransition :show="!compact||previewOpen">
          <CollabPreview :key="page" :page="page" :cfg="cfg" :modern="modern" :local="local" :team="chosenTeam"
            @teams="navigate('teams')" @models="host.models"/>
        </NCollapseTransition>
      </div>
    </div>
    <NModal :show="!!confirmation" preset="dialog" type="warning" title="更改执行权限？" negative-text="取消" positive-text="确认更改"
      @positive-click="confirm" @update:show="v=>{if(!v)confirmation=undefined}">
      将更改「{{confirmation?.label}}」的权限偏好。请确认这项更改符合你的工作区要求。
    </NModal>
  </div>
</template>

<style scoped>
.co-inline-alert {display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}
</style>

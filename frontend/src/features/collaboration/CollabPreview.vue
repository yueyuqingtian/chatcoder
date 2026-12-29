<script setup lang="ts">
import {computed,ref} from "vue";
import {NCollapseTransition} from "naive-ui";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import type {CollabConfig} from "../../core/collaboration";
import type {CollabHost} from "../../plugins/collaboration";
import {modeName,type Template} from "./team";
import TeamAvatar from "./TeamAvatar.vue";
import {groups,permissions,type SettingsTab} from "./collabSettingsData";

const p=defineProps<{cfg:CollabConfig;page:SettingsTab;team?:Template;local:ReturnType<CollabHost["state"]>;modern:boolean}>();
const emit=defineEmits<{teams:[];models:[]}>();
// plan-co25-1 未选模板时预览采用独立示例，不向工作台注入成员或消息。
const example=[
  {display_name:"林舟",role_name:"架构师",avatar:"0"},
  {display_name:"小满",role_name:"前端开发",avatar:"1"},
  {display_name:"阿策",role_name:"后端开发",avatar:"2"},
  {display_name:"初一",role_name:"测试工程师",avatar:"3"},
];
const people=computed(()=>p.team?.members.length?p.team.members:example);
const lead=computed(()=>p.team?.members.find(m=>m.ref===p.team?.lead_ref)??people.value[0]);
const peer=computed(()=>people.value.find(m=>m!==lead.value));
const single=computed(()=>!peer.value||p.cfg.collab_default_recipient==="lead");
const mode=computed(()=>p.modern?p.cfg.collab_default_strategy:p.cfg.collab_default_mode);
const discussion=computed(()=>!single.value&&p.cfg.collab_allow_member_chat&&["auto","discuss","orchestrated"].includes(mode.value));
const details=ref(false);
const intro=computed(()=>{
  if(single.value)return "我会检查新消息到达时的滚动条件。";
  switch(mode.value){
    case "parallel":return "我们会分别检查，完成后可以并排对比。";
    case "relay":return "我先定位触发条件，再交给"+peer.value?.display_name+"复核。";
    case "orchestrated":return "建议分两步，先复现回跳，再验证修复。确认计划后开始。";
    default:return discussion.value?"我来协调排查，请"+peer.value?.display_name+"先检查滚动逻辑。":"我们会分别检查滚动逻辑。";
  }
});
const guidance=computed(()=>{
  if(single.value)return "本轮只发给一位成员。";
  if(mode.value==="parallel")return "成员独立作答，完成前互相看不到回答。";
  if(mode.value==="relay")return "按成员顺序交接，遇到中断可以重试或跳过。";
  return discussion.value?"成员间最多交流 "+p.cfg.collab_exchange_limit+" 轮，原文保留在交流面板。":"成员不会主动向其他人提问。";
});
const providers=computed(()=>{
  const totals=new Map<string,number>();
  for(const source of p.local.sources??[])for(const model of source.models){
    const label=model.provider_name||p.local.items.find(item=>item.id===source.agent)?.name||source.agent;
    totals.set(label,(totals.get(label)??0)+1);
  }
  return [...totals];
});
function policy(group:string){
  const values:string[]=permissions.filter(it=>it.group===group).map(it=>it.options.find(([k])=>k===p.cfg[it.key])?.[1]??"");
  if(group==="Antigravity"){
    if(p.cfg.collab_agy_sandbox)values.push("沙盒");
    if(p.cfg.collab_agy_skip_permissions)values.push("跳过询问");
  }
  return values.join(" · ");
}
</script>
<template>
  <aside class="co2-preview" aria-label="协作设置预览">
    <template v-if="page==='teams'">
      <div class="co2-sheet">
        <header><Glyph :path="GLYPHS.team" :size="15"/>角色如何复用</header>
        <div class="co2-preview-body">
          <div class="co2-row"><TeamAvatar :avatar="lead.avatar" :size="28"/><strong class="co2-grow">{{lead.display_name}}</strong><small>{{lead.role_name}} · 示例</small></div>
          <p>同一个角色可以分配给多位成员，再单独调整名称、模型和操作权限。</p>
          <p>在角色的更多菜单里设置默认模型与权限。修改只影响以后套用该角色的成员。</p>
          <button v-if="modern" class="btn btn-outline btn-md" @click="emit('teams')">在团队中添加成员<Glyph :path="GLYPHS.arrowRight" :size="14"/></button>
        </div>
      </div>
    </template>
    <template v-else-if="page==='sources'">
      <div class="co2-sheet">
        <header><Glyph :path="GLYPHS.stack" :size="15"/>可选模型</header>
        <div class="co2-preview-body">
          <div v-for="[label,n] in providers" :key="label" class="co2-row"><span class="co2-grow">{{label}}</span><small>{{n}} 个模型</small></div>
          <p v-if="!providers.length">{{local.scanning?'正在检测可用模型…':'尚未检测到可用模型。'}}</p>
          <button class="btn btn-outline btn-md" @click="emit('models')">查看模型目录<Glyph :path="GLYPHS.arrowRight" :size="14"/></button>
        </div>
      </div>
      <div class="co2-explain"><strong>同一来源，多位成员</strong><p>同一供应商或账号可以供多位成员使用。每位成员分别选择模型，独立保留工作记录。</p></div>
    </template>
    <template v-else-if="page==='permissions'">
      <div class="co2-sheet">
        <header><Glyph :path="GLYPHS.safetyCertificate" :size="15"/>通道偏好概览</header>
        <div class="co2-preview-body">
          <div v-for="group in groups" :key="group" class="co2-row"><strong class="co2-grow">{{group}}</strong><small>{{policy(group)}}</small></div>
        </div>
      </div>
      <div class="co2-explain">
        <strong>权限如何生效</strong>
        <p v-if="modern">新版会话中的内置成员需要逐轮授权才能读取项目。Codex 仅只读，Antigravity 使用规划模式和沙盒。</p>
        <p>成员自身和工作区的限制仍然有效，修改通道偏好不会扩大成员的实际权限。</p>
      </div>
    </template>
    <template v-if="page==='general'">
      <div class="co2-sheet">
        <header><Glyph :path="GLYPHS.arrowRight" :size="15"/>交接内容预览 <small>示例</small></header>
        <div class="co2-preview-body">
          <div class="co2-row">
            <TeamAvatar :avatar="lead.avatar" :size="24"/><strong>{{lead.display_name}}</strong>
            <Glyph :path="GLYPHS.arrowRight" :size="14"/>
            <TeamAvatar v-if="peer" :avatar="peer.avatar" :size="24"/><strong>{{peer?.display_name||'下一轮'}}</strong>
          </div>
          <div class="co2-sample">
            <strong>当前任务</strong><p>请复核回看历史消息时的滚动行为。</p>
            <p>{{cfg.collab_handoff_rounds?'最多回看 '+cfg.collab_handoff_rounds+' 轮已结束的任务。':'仅带入本轮任务。'}}</p>
            <small v-if="cfg.collab_handoff_include_tools"><Glyph :path="GLYPHS.fileText" :size="13"/> 查看了 3 个文件，运行了 2 次检查。</small>
            <p v-if="cfg.collab_system_prompt?.trim()" class="co2-excerpt">附加要求：{{cfg.collab_system_prompt.trim()}}</p>
          </div>
          <p>每人最多 {{cfg.collab_handoff_max_chars.toLocaleString()}} 字 · {{cfg.collab_member_timeout_sec?cfg.collab_member_timeout_sec+' 秒无进展后停止等待':'不限制等待时间'}}</p>
        </div>
      </div>
      <div class="co2-explain"><strong>共享范围</strong><p>交接只包含获准分享的内容。实际带入量还取决于接收模型的可用上下文。独立回答时，成员看不到彼此尚未发表的意见。</p></div>
    </template>
    <template v-if="page==='general'||page==='permissions'">
      <section class="co2-section">
        <div class="co2-row"><h2 class="co2-grow">{{page==='permissions'?'消息预览':'新协作预览'}}</h2><small>示例</small></div>
        <div class="co2-sheet">
          <header>
            <span class="co2-stack"><TeamAvatar v-for="(m,i) in people.slice(0,4)" :key="i" :avatar="m.avatar" :size="22"/></span>
            <strong class="co2-grow">{{team?.name||'临时组队'}}</strong><small>{{people.length}} 人</small>
          </header>
          <div class="co2-preview-body co2-demo">
            <div class="co2-question">回看消息时总会跳到底部，怎么修？</div>
            <template v-if="cfg.collab_message_view!=='summary'">
              <div>
                <div class="co2-row"><TeamAvatar :avatar="lead.avatar" :size="23"/><strong>{{lead.display_name}}</strong><small>{{lead.role_name}}</small></div>
                <p>{{intro}}</p>
                <small v-if="cfg.collab_auto_expand_thinking">正在核对滚动触发条件…</small>
                <small v-if="cfg.collab_auto_expand_tools">已检查消息列表与滚动监听。</small>
              </div>
              <div v-if="discussion&&peer" class="co2-sample">
                <button v-if="cfg.collab_message_view==='key'" class="btn btn-ghost btn-sm btn-block" :aria-expanded="details" @click="details=!details">
                  <span class="co2-stack"><TeamAvatar :avatar="lead.avatar" :size="19"/><TeamAvatar :avatar="peer.avatar" :size="19"/></span>
                  <span class="co2-grow">核对滚动触发条件</span><small>2 条</small><Glyph class="co-caret" :class="{'is-open':details}" path="m9 6 6 6-6 6" :size="13"/>
                </button>
                <NCollapseTransition :show="details||cfg.collab_message_view==='all'">
                  <div class="co2-exchange"><p>{{lead.display_name}} → {{peer.display_name}}　能复现吗？</p><p>{{peer.display_name}} → {{lead.display_name}}　可以。新消息到达时，列表会自动滚到底部。</p></div>
                </NCollapseTransition>
              </div>
            </template>
            <div>
              <div class="co2-row"><TeamAvatar :avatar="lead.avatar" :size="23"/><strong>{{lead.display_name}}</strong><small>{{cfg.collab_auto_summarize&&discussion?'负责人汇总':lead.role_name}}</small></div>
              <p>建议回看时固定阅读位置，点击「回到底部」后恢复跟随。</p>
            </div>
            <small v-if="cfg.collab_show_context_bar&&page==='permissions'" class="co2-usage"><span/>上下文 32%</small>
            <div class="co2-draft" aria-hidden="true">
              <span>发送消息，输入 @ 指定成员…</span>
              <div class="co2-row"><span class="co2-grow">@ {{cfg.collab_default_recipient==='lead'?'仅负责人':'全体成员'}}</span>{{modeName(mode)}}<Glyph :path="GLYPHS.arrowUp" :size="14"/></div>
            </div>
          </div>
          <footer><Glyph :path="GLYPHS.infoCircle" :size="14"/>{{guidance}}</footer>
        </div>
      </section>
      <div v-if="page==='permissions'" class="co2-explain">
        <strong>即时生效</strong>
        <p>显示方式会同步到已有会话。完整的交流记录始终可以从右侧「交流」查看。</p>
      </div>
      <div v-else-if="page==='general'&&modern" class="co2-explain">
        <strong>生效范围</strong>
        <p>默认团队、方式和接收人用于新建协作；开启主动交流与交流上限将在下一轮生效。</p>
      </div>
    </template>
  </aside>
</template>

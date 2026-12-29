<script setup lang="ts">
import {computed,watch,onBeforeUnmount,ref,useId} from "vue";
import {resolveSubagentRole,SUBAGENT_ROLE_LABEL} from "../../../client/src/components/chat/subagentRole";
import {subagentState} from "../../../client/src/components/chat/subagentStatus";
import {parseServerTime} from "../../../client/src/utils/time";
import {useTurnRoster,type ThreadRow} from "./turnRoster";
import type {SubagentRoleArgs} from "../../../client/src/components/chat/subagentRole";
const p=withDefaults(defineProps<{row:ThreadRow;reason?:string;failedSpawn?:boolean;interactive?:boolean;roleArgs?:SubagentRoleArgs}>(),{interactive:true});
const emit=defineEmits<{open:[]}>();
const roster=useTurnRoster();
const state=computed(()=>subagentState(p.row.status));
const role=computed(()=>resolveSubagentRole({name:p.row.name??"",workflowKind:p.row.workflow?.kind,
  subagentRole:p.row.subagent_role,subagentMode:p.row.subagent_mode,roleArgs:p.roleArgs}));
const label=computed(()=>p.row.subagent_profile_name||SUBAGENT_ROLE_LABEL[role.value]);
const title=computed(()=>p.row.name?.replace(/^探索[·:：\s]*/,"")||p.row.name||"子代理 #"+p.row.agent_id);
const details={running:"子代理正在执行…",done:"已完成子代理任务",failed:"查看执行记录",stopped:"查看执行记录",pending:"等待调度开始…"};
const liveActivity=computed(()=>roster?.activity(p.row.agent_id));
const detailText=computed(()=>p.reason||(state.value==="running"&&liveActivity.value?.text?liveActivity.value.text:details[state.value]));
const detailShine=computed(()=>!p.reason&&state.value==="running"&&!!liveActivity.value?.shine);
const names={running:"执行中",done:"已完成",failed:"失败",stopped:"已停止",pending:"待开始"};
const tones={explore:"#d5e6f8",coder:"#cceee8",operator:"#dce0fb",verifier:"#d2f1dc"};
const gradId="sa-"+useId(),fill="url(#"+gradId+")";
const body="M60 20 C87 20 105 40 106 66 C107 93 88 110 60 110 C32 110 13 93 14 66 C15 40 33 20 60 20 Z",tuft="M52 24 C49 17 51 11 56 11 C59 14 58 20 56 24 Z M60 23 C61 15 66 11 71 13 C71 18 66 22 62 25 Z";
const now=ref(Date.now());let timer=0;
// 只有可见的运行卡需要活动计时；已结束的轮不再定时更新。
watch(state,st=>{window.clearInterval(timer);if(st==="running")timer=window.setInterval(()=>now.value=Date.now(),1000)},{immediate:true});
onBeforeUnmount(()=>window.clearInterval(timer));
const duration=computed(()=>{
  const start=parseServerTime(p.row.created_at??"");const end=state.value==="running"?now.value:parseServerTime(p.row.updated_at??"");
  if(!(start>0&&end>=start))return "";
  const sec=Math.floor((end-start)/1000),min=Math.floor(sec/60);return min?min+"m"+sec%60+"s":sec+"s";
});
</script>
<template>
  <div class="tc-node tc-subagent" :data-transcript-thread="row.agent_id">
    <component :is="interactive?'button':'div'" :type="interactive?'button':undefined" class="subagent-card" :class="{clickable:interactive}" :data-tool-state="state==='running'?'running':state==='failed'?'fail':'done'"
      :title="failedSpawn?title+'（派发失败：'+reason+'）':title+' · '+label+(interactive?'（点击查看完整会话）':'')" @click="interactive&&emit('open')">
      <span class="sa-avatar" :class="['tone-'+role,{'is-running':state==='running'}]" aria-hidden="true">
      <svg width="22" height="22" viewBox="0 0 120 120">
        <defs>
          <radialGradient :id="gradId" cx="40%" cy="32%" r="78%">
            <stop offset="0" stop-color="#ffffff" />
            <stop offset="0.62" stop-color="#f3f5fb" />
            <stop offset="1" :stop-color="tones[role]" />
          </radialGradient>
        </defs>

        <g v-if="role==='explore'">
            <path :d="tuft" fill="#38bdf8" />
            <path :d="body" :fill="fill" />
            <g fill="#ff8fa8" opacity="0.4">
              <ellipse cx="35" cy="77" rx="7" ry="4" />
              <ellipse cx="85" cy="77" rx="7" ry="4" />
            </g>
            <ellipse cx="48" cy="62" rx="7" ry="10.4" fill="#1B1A24" />
            <ellipse cx="72" cy="62" rx="7" ry="10.4" fill="#1B1A24" />
            <circle cx="88" cy="28" r="9" fill="none" stroke="#0284c7" stroke-width="4.5" />
            <line x1="94" y1="34" x2="103" y2="43" stroke="#0284c7" stroke-width="4.5" stroke-linecap="round" />
          </g>

        <g v-if="role==='coder'">
            <path :d="tuft" fill="#0d9488" />
            <path :d="body" :fill="fill" />
            <rect x="33" y="49" width="24" height="16" rx="7" fill="none" stroke="#0d9488" stroke-width="4" />
            <rect x="63" y="49" width="24" height="16" rx="7" fill="none" stroke="#0d9488" stroke-width="4" />
            <line x1="57" y1="57" x2="63" y2="57" stroke="#0d9488" stroke-width="3.5" />
            <ellipse cx="45" cy="60" rx="5.5" ry="8" fill="#1B1A24" />
            <ellipse cx="75" cy="60" rx="5.5" ry="8" fill="#1B1A24" />
            <g fill="#ff8fa8" opacity="0.38">
              <ellipse cx="34" cy="78" rx="6.5" ry="3.8" />
              <ellipse cx="86" cy="78" rx="6.5" ry="3.8" />
            </g>
          </g>

        <g v-if="role==='operator'">
            <rect x="8" y="52" width="11" height="24" rx="5" fill="#6366f1" />
            <rect x="101" y="52" width="11" height="24" rx="5" fill="#6366f1" />
            <path d="M16 54 C18 22 40 16 60 16 C80 16 102 22 104 54" fill="none" stroke="#6366f1" stroke-width="4.5" stroke-linecap="round" />
            <path :d="body" :fill="fill" />
            <g fill="#ff8fa8" opacity="0.38">
              <ellipse cx="35" cy="77" rx="7" ry="4" />
              <ellipse cx="85" cy="77" rx="7" ry="4" />
            </g>
            <ellipse cx="48" cy="62" rx="7" ry="10.2" fill="#1B1A24" />
            <ellipse cx="72" cy="62" rx="7" ry="10.2" fill="#1B1A24" />
          </g>

        <g v-if="role==='verifier'">
            <path d="M58 23 C54 11 45 7 40 12 C44 18 52 21 58 23 Z" fill="#16a34a" />
            <path d="M60 23 C65 11 74 7 80 12 C75 18 67 21 60 23 Z" fill="#22c55e" />
            <path :d="body" :fill="fill" />
            <g fill="#ff8fa8" opacity="0.4">
              <ellipse cx="35" cy="77" rx="7" ry="4" />
              <ellipse cx="85" cy="77" rx="7" ry="4" />
            </g>
            <path d="M41 64 Q48 54 55 64" fill="none" stroke="#1B1A24" stroke-width="5" stroke-linecap="round" />
            <path d="M65 64 Q72 54 79 64" fill="none" stroke="#1B1A24" stroke-width="5" stroke-linecap="round" />
          </g>
      </svg>
      </span>
      <span class="sa-body">
        <span class="sa-top"><span class="sa-title">{{ title }}</span><span class="sa-role-pill">{{ label }}</span>
          <span class="sa-right"><span class="sa-state" :class="{'is-run':state==='running','is-ok':state==='done','is-fail':state==='failed'}">
            <span v-if="state==='running'" class="sa-dot-run" aria-hidden="true"/>
            <svg v-if="state==='done'||state==='failed'" aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path v-if="state==='done'" d="m5 12 4 4 10-10"/><g v-else><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3h.01"/></g></svg>
            <span>{{ failedSpawn?"派发失败":names[state] }}<template v-if="duration"> · {{ duration }}</template></span></span>
            <span v-if="interactive" class="sa-open-hint" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg></span>
          </span>
        </span>
        <span class="sa-sub" :class="{'is-error':!!reason}"><span :class="{'text-shine':detailShine}">{{ detailText }}</span></span>
      </span>
    </component>
  </div>
</template>
<style scoped>
.subagent-card{font:inherit;color:inherit;box-sizing:border-box}
.subagent-card:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.turn-subagents { display: flex; flex-direction: column; gap: 6px; }
.tc-subagent { container-type: inline-size; min-width: 0; }
.subagent-card {
  display: flex; align-items: center; gap: 12px;
  width: min(100%, 560px); min-width: 0;
  margin: 0; padding: 10px 14px;
  border-radius: var(--r-lg);
  background: var(--surface-inset);
  border: 1px solid var(--surface-inset-border);
  box-shadow: var(--shadow-xs);
  text-align: left;
  transition: background var(--dur-2) var(--ease-standard), border-color var(--dur-2) var(--ease-standard), box-shadow var(--dur-2) var(--ease-standard);
}
.subagent-card.clickable { cursor: pointer; }
.subagent-card.clickable:hover {
  background: color-mix(in oklab, var(--text-1) 2.5%, var(--surface-inset));
  border-color: var(--border-strong);
}

.sa-avatar {
  width: 32px; height: 32px; border-radius: var(--r-md);
  display: flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.sa-avatar.tone-explore { background: color-mix(in oklab, var(--color-sky-500) 13%, transparent); }
.sa-avatar.tone-coder { background: color-mix(in oklab, var(--color-teal-600) 13%, transparent); }
.sa-avatar.tone-operator { background: color-mix(in oklab, var(--color-indigo-500) 13%, transparent); }
.sa-avatar.tone-verifier { background: color-mix(in oklab, var(--color-green-600) 13%, transparent); }
.sa-avatar svg { flex-shrink: 0; width: 22px; height: 22px; }
.sa-avatar.is-running svg { animation: sa-dada-bob var(--dur-load) ease-in-out infinite; }
@keyframes sa-dada-bob {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-1.5px); }
}

.sa-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.sa-top { display: flex; align-items: center; gap: 8px; min-width: 0; line-height: 1.45; }
.sa-title {
  font-size: calc(var(--fs-md, 14px) - 0.5px); font-weight: 600; line-height: 1.45; color: var(--text-1);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
}
.sa-role-pill {
  flex-shrink: 0; font-size: 11.5px; line-height: 18px; padding: 0 7px;
  border-radius: var(--r-pill); background: var(--bg-hover); color: var(--text-3); font-weight: 500;
}
.sa-right { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
.sa-state {
  display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;
  font-size: 12px; line-height: 1.4; font-weight: 500; color: var(--text-3);
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.sa-state.is-ok { color: var(--success); }
.sa-state.is-run { color: var(--info); }
.sa-state.is-fail { color: var(--error); }
.sa-dot-run {
  width: 6px; height: 6px; border-radius: 50%; background: currentColor;
  animation: sa-pulse calc(var(--dur-3) * 7) ease-in-out infinite;
}
@keyframes sa-pulse {
  0%, 100% { opacity: 0.35; transform: scale(0.9); }
  50% { opacity: 1; transform: scale(1.1); }
}
.sa-open-hint {
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  color: var(--text-3); opacity: 0.65;
  transition: transform var(--dur-2) var(--ease-standard), opacity var(--dur-2), color var(--dur-2);
}
.subagent-card.clickable:hover .sa-open-hint,
.subagent-card.clickable:focus-visible .sa-open-hint {
  opacity: 1; color: var(--text-1); transform: translateX(2px);
}
.sa-sub {
  font-size: 12px; line-height: 1.5; color: var(--text-3);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sa-sub.is-error {
  color: var(--error);
  white-space: normal;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow-wrap: anywhere;
}


</style>

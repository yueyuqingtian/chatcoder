<script setup lang="ts">
import CollabAvatar from "./CollabAvatar.vue";
import {computed} from "vue";
import {names,type RoundPlan} from "../../../../client/src/components/collaboration/model";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
const props=defineProps<{plan:RoundPlan}>();
defineEmits<{locate:[target:string]}>();
const done=computed(()=>props.plan.steps.filter(step=>step.status==="done").length);
const tone=(color?:string)=>color&&["accent","info","warning","success"].includes(color)?color:"neutral";
const labels={pending:"待执行",running:"执行中",done:"已完成",failed:"失败",stopped:"已停止",skipped:"已跳过"};
const numbers=computed(()=>new Map(props.plan.steps.map((step,i)=>[step.id,i+1])));
</script>
<template>
  <div class="co-orch-plan" role="region" aria-label="规划编排执行计划">
    <div class="co-orch-plan-head">
      <span class="co-orch-plan-title"><Glyph :path="GLYPHS.listChecks" :size="15"/>协作执行计划
        <span class="ui-badge bd-soft bd-xs bd-info">规划者 · {{names[plan.planner]??plan.planner}}</span>
      </span>
      <span class="ui-badge bd-soft bd-xs" :class="done===plan.steps.length?'bd-success':'bd-neutral'">{{done}} / {{plan.steps.length}} 步骤完成</span>
    </div>
    <p v-if="plan.summary" class="co-orch-plan-summary">{{plan.summary}}</p>
    <div class="co-orch-steps">
      <button v-for="(step,i) in plan.steps" :key="step.id" type="button" class="btn btn-ghost co-orch-step"
        :data-status="step.status" :aria-label="[i+1,step.title,names[step.agent],labels[step.status],step.acceptance].filter(Boolean).join('，')"
        @click="$emit('locate',step.job_id||step.agent)">
        <span class="co-orch-step-idx">
          <Glyph v-if="step.status==='done'" :path="GLYPHS.check" :size="12"/>
          <Glyph v-else-if="step.status==='failed'" :path="GLYPHS.warning" :size="12"/>
          <span v-else-if="step.status==='running'" class="co-spin"><Glyph :path="GLYPHS.loading" :size="12"/></span>
          <template v-else>{{i+1}}</template>
        </span>
        <span class="ui-badge bd-soft bd-xs co-role-badge" :class="'bd-'+tone(step.role_color)" :data-color="step.role_color||'neutral'">{{step.role_name||step.role_key||"协作"}}</span>
        <span class="co-orch-step-main">
          <span class="co-orch-step-title">{{step.title}}</span>
          <span v-if="['failed','stopped','skipped'].includes(step.status)" class="co-orch-step-result">{{labels[step.status]}}</span>
          <span v-if="step.acceptance||step.depends_on?.length" class="co-orch-step-sub">{{[step.depends_on?.length?"前置："+step.depends_on.map(id=>numbers.has(id)?"第 "+numbers.get(id)+" 步":id).join("、"):"",step.acceptance].filter(Boolean).join(" · ")}}</span>
        </span>
        <span class="co-orch-step-agent"><CollabAvatar :agent="step.agent" :size="16"/><span>{{names[step.agent]}}</span></span>
      </button>
    </div>
  </div>
</template>

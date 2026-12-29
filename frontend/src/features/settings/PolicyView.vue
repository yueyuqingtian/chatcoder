<script setup lang="ts">
/** S14 执行策略主视图：执行规则 / 权限模式 / 审批解释三分段，权限模式编辑草稿由 KeepAlive 保留。 */
import { ref } from "vue";
import GeneralChoice from "./GeneralChoice.vue";
import type { PolicyHost } from "../../core/policy";
import type { ExplainHost } from "../../plugins/policy";
import PolicyExplain from "./PolicyExplain.vue";
import PolicyModes from "./PolicyModes.vue";
import PolicyRules from "./PolicyRules.vue";
import "../../plugins/policy.css";
import "../../design-support/policy-register.css";

defineOptions({ name: "ExecutionPolicy" });
defineProps<{ host: PolicyHost; explain: ExplainHost }>();

type Pane = "rules" | "modes" | "explain";
const tabs: [Pane, string][] = [["rules", "执行规则"], ["modes", "权限模式"], ["explain", "审批解释"]];
const tab = ref<Pane>("rules");
</script>

<template>
  <div class="wb-policy" :data-pane="tab">
    <div class="ui-toolbar perm-tabs-bar">
      <GeneralChoice size="md" label="执行策略" :values="tabs" :current="tab" @change="tab=$event"/>
    </div>
    <KeepAlive :include="['PolicyModes']">
      <PolicyExplain v-if="tab === 'explain'" :host="explain" />
      <PolicyModes v-else-if="tab === 'modes'" :host="host" />
      <PolicyRules v-else :host="host" />
    </KeepAlive>
  </div>
</template>

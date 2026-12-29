<script setup lang="ts">
import { computed } from "vue";
import { NButton,NInput,NModal } from "naive-ui";
import { useGoal } from "../../native/goal";
import type { NativeScope } from "../../native/scope";
const {scope}=defineProps<{scope:NativeScope}>();
const {owner,goal,text,working,fault,changed,lang,submit,close,status}=useGoal(scope);
const busy=computed(()=>!!working.value);
const locked=computed(()=>busy.value&&working.value!=="read");
const title=computed(()=>lang("任务目标","Task goal"));
const length=computed(()=>Array.from(text.value.trim()).length);
const same=computed(()=>goal.value?.status==="active"&&text.value.trim()===goal.value.text);
</script>

<template>
  <NModal :show="!!owner" preset="card" :title="title" class="native-mode-sheet native-goal" role="dialog"
    :aria-label="title" :mask-closable="!locked" :close-on-esc="!locked" :closable="!locked" @update:show="show=>{if(!show)close()}">
    <p class="native-goal-note">{{lang("仅记录在本任务中，不会发送消息或自动续跑。","Saved to this task only. No message or automatic follow-up will be sent.")}}</p>
    <template v-if="goal">
      <div class="native-goal-state">
        <strong>{{status[goal.status][scope.language==='en'?1:0]}}</strong><span aria-live="polite">{{length}} / 2000</span>
      </div>
      <NInput ref="field" v-model:value="text" type="textarea" :disabled="busy||changed" :autosize="{minRows:3,maxRows:7}" :input-props="{'aria-label':title}"/>
    </template>
    <p v-if="changed||fault" role="alert">{{changed?lang("目标已变更，请重新读取。","This goal changed. Reload it."):fault}}</p>
    <template #footer>
      <div class="native-mode-footer">
        <NButton v-if="!goal||changed" class="native-goal-read" size="small" :loading="working==='read'" :disabled="busy" @click="submit('read')">{{lang("重新读取","Reload")}}</NButton>
        <template v-else-if="same">
          <NButton class="native-goal-cancelled" size="small" :loading="working==='cancelled'" :disabled="busy" @click="submit('cancelled')">{{lang("取消目标","Cancel goal")}}</NButton>
          <NButton class="native-goal-completed" size="small" type="primary" :loading="working==='completed'" :disabled="busy" @click="submit('completed')">{{lang("标为完成","Mark complete")}}</NButton>
        </template>
        <NButton v-else class="native-goal-active" size="small" type="primary" :loading="working==='active'" :disabled="busy||!length||length>2000" @click="submit('active')">{{lang("保存目标","Save goal")}}</NButton>
      </div>
    </template>
  </NModal>
</template>

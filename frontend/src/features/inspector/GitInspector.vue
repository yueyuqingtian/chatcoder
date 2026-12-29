<script setup lang="ts">
import {computed} from "vue";
import {NButton} from "naive-ui";
import DadaEmpty from "../../design/DadaEmpty.vue";
import {toolProps} from "../../native-inspector/link";
import GitSession from "./GitSession.vue";
const props=defineProps(toolProps);
const en=computed(()=>props.scope.language==="en");
</script>
<template>
  <div v-if="!owner.projectId" class="gp-panel"><DadaEmpty size="sm" heading="先选择一个项目"/></div>
  <section v-else-if="scope.profile?.isolated&&!scope.profile.git" class="ni-scroll">
    <DadaEmpty :heading="en?'Git not enabled':'Git 未启用'" :body="en?'The desktop app has no verified Git installation. You can still browse project files.':'此桌面版尚未配置已验证的 Git。你仍可查看项目文件。'">
      <NButton size="small" @click="launch('files')">{{en?'Browse project files':'查看项目文件'}}</NButton>
    </DadaEmpty>
  </section>
  <!-- 切换项目或会话必须销毁前一个控制器；旧请求回包不得操作新仓库。 -->
  <GitSession v-else :key="owner.projectId+':'+owner.sessionId" v-bind="props" />
</template>

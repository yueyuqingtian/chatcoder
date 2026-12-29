<script setup lang="ts">
import {computed,ref} from "vue";
import {NCollapseTransition} from "naive-ui";
import {Body,Ticker} from "../message-cards/Thinking";
import Glyph from "../design/atoms/Glyph.vue";
import {actionIcon,chevron} from "./processPresentation";
const p=defineProps<{text:string;en?:boolean;live?:boolean;forced?:boolean;expanded?:boolean}>();
const emit=defineEmits<{change:[open:boolean]}>();
const manual=ref(!!p.expanded);
const open=computed(()=>manual.value||!!p.forced);
const busy=()=>!!p.live&&!open.value;
function toggle(){
  if(p.forced)return;
  manual.value=!manual.value;
  emit("change",manual.value);
}
</script>

<template>
  <div class="tc-node thinking-node ntr-thought">
    <button type="button" class="btn btn-ghost btn-sm tc-row has-output thinking-row" :aria-expanded="open"
      :class="{expanded:open,active:live}" :data-tool-state="live?'running':undefined" @click="toggle">
      <span class="tc-icon"><Glyph :path="actionIcon('thinking').d" :size="16"/></span>
      <span class="tc-verb" :class="{'text-shine':live}">{{en?'Reasoning':live?'思考':'思考过程'}}</span>
      <span v-if="live&&!open" class="thinking-ticker-wrap" aria-hidden="true">
        <span class="thinking-breath-dot"/><Ticker :text="text" :busy="busy"/>
      </span>
      <span class="tc-chevron" :class="{open}"><Glyph :path="chevron.d" :size="11"/></span>
    </button>
    <NCollapseTransition :show="open">
      <Body v-if="open" :text="text"/>
    </NCollapseTransition>
  </div>
</template>

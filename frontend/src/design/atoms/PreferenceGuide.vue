<script setup lang="ts">
import {NButton} from "naive-ui";
import Glyph from "./Glyph.vue";
import {move,type Chapter} from "../preferenceSections";
defineProps<{sections:readonly Chapter[];en:boolean}>();
</script>
<template>
  <div class="pref-guide">
    <nav :aria-label="en?'On this page':'本页分组'">
      <NButton v-for="[id,zh,us] in sections" :key="id" size="small" quaternary attr-type="button"
        :data-jump="id" @click="move($event,id)"><Glyph :name="id"/><span>{{en?us:zh}}</span></NButton>
    </nav>
    <slot/>
  </div>
</template>

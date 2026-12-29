<script setup lang="ts">
import {computed} from "vue";
import type {AboutHost} from "../../core/about";
import {parseReleaseGroups} from "../../core/releaseNotes";
import ReleaseText from "./ReleaseText.vue";
const props=defineProps<{host:AboutHost;source:string}>();
const groups=computed(()=>parseReleaseGroups(props.source));
</script>
<template>
  <div v-if="!source.trim()" class="wb-update-notes rn-empty">暂无更新说明</div>
  <div v-else-if="!groups" class="wb-update-notes rn-raw release-notes"><ReleaseText :host="host" :source="source"/></div>
  <div v-else class="wb-update-notes rn-groups">
    <section v-for="(g,i) in groups" :key="i" :class="['rn-group','tone-'+g.tone]">
      <div class="rn-tag">{{g.title}}</div>
      <ul class="rn-list release-notes">
        <li v-for="(item,j) in g.items" :key="j"><ReleaseText :host="host" :source="item"/></li>
      </ul>
    </section>
  </div>
</template>

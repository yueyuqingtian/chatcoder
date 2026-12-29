<script setup lang="ts">
/** 外观世界选择页（统一复用 DadaMascot rich 版，告别手绘带嘴替代 SVG）。 */
import { ref, shallowRef } from "vue";
import { AppearanceView } from "../plugins/appearance";
import { worlds } from "../core/appearance";
import DadaMascot from "../design/DadaMascot.vue";
import type { NativeScope } from "../native/scope";
import { makeHost } from "./appearance";
import { world } from "./appearanceBoot";

const { scope } = defineProps<{ scope: NativeScope }>();
const targets = shallowRef<HTMLElement[]>([]);
const tick = ref(0);
const host = makeHost(scope, nodes => (targets.value = nodes), () => tick.value++);
const selected = (i: number) => worlds[i]?.[0] === world.value;
</script>

<template>
  <AppearanceView :host="host" />
  <Teleport v-for="(target, i) in targets" :key="i" :to="target">
    <span :class="{ 'dada-wink': selected(i) }" :key="selected(i) ? tick : -1" aria-hidden="true">
      <DadaMascot variant="rich" :mood="selected(i) ? 'happy' : 'calm'" :size="44" :blink="false" />
    </span>
  </Teleport>
</template>


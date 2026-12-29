<script setup lang="ts">
import {nextTick,onMounted,useId,useTemplateRef} from "vue";
import {nextWorld,worlds,type AppearanceHost,type AppearanceState,type World} from "../../core/appearance";

import {iconGlyph} from "../../design/glyph";
const Check=()=>iconGlyph("check",14);

const p=defineProps<{host:AppearanceHost;ui:AppearanceState;en:boolean}>();
const uid=useId();
const cards=useTemplateRef<HTMLElement>("cards");

// plan-20261217-continued：宿主只拿插图挂载位。相同世界切换明暗时保留节点和键盘焦点。
onMounted(()=>{
  if(cards.value)p.host.mount(Array.from(cards.value.querySelectorAll<HTMLElement>(".world-card-art")));
});
function move(event:KeyboardEvent,from:World) {
  const next=nextWorld(from,event.key);
  if(!next||event.altKey||event.metaKey||event.ctrlKey)return;
  event.preventDefault();
  p.host.choose(next);
  void nextTick(()=>cards.value?.querySelector<HTMLButtonElement>('[data-world-id="'+next+'"]')?.focus());
}
</script>
<template>
    <div ref="cards" class="world-grid" role="radiogroup" aria-label="主题世界">
      <button v-for="[value,name,description] in worlds" :key="value" type="button" role="radio"
        :aria-label="name" :aria-checked="ui.world===value" class="btn btn-ghost world-card" :class="{active:ui.world===value}" :aria-describedby="uid+value"
        :data-world-id="value" :tabindex="ui.world===value?0:-1" :style="{'--preview':'var(--palette-'+value+')'}"
        @click="host.choose(value)" @keydown="move($event,value)">
        <span class="world-card-art" aria-hidden="true"/>
        <span class="world-card-text">
          <span class="world-card-name"><i class="world-card-dot" aria-hidden="true"/>{{name}}<Check class="world-card-check"/></span>
          <span class="world-card-mood" :id="uid+value">{{description}}</span>
        </span>
      </button>
    </div>
</template>


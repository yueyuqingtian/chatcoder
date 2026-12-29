<script setup lang="ts">
import {computed,ref} from "vue";
import {NCollapseTransition} from "naive-ui";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import type {TeamEntry} from "./collabProcessAdapter";
import type {TeamRound} from "./team";
import type {TeamSession} from "./teamSession";
import TeamProcessView from "./TeamProcessView.vue";
import CollabMarkdown from "./CollabMarkdown.vue";
const p=defineProps<{row:TeamRound;ctx:TeamSession;entry:TeamEntry}>();
const choice=ref<boolean>();
const open=computed(()=>choice.value??(!!p.entry.live||p.ctx.view==="all"||p.entry.events.some(e=>e.kind==="failed")));
const head=computed(()=>p.entry.events[0]);
const state=computed(()=>p.entry.live?"交流中":p.entry.events.at(-1)?.kind==="failed"?"未完成":p.entry.events.at(-1)?.kind==="answered"?"已答复":"已提问");
</script>
<template>
  <section class="co2-exchange" :data-round-seq="entry.seq">
    <button type="button" class="btn btn-ghost btn-md" :aria-expanded="open" @click="choice=!open">
      <Glyph :path="GLYPHS.message" :size="15"/>
      <span class="co2-grow co-clip">{{head?head.sender_name+" → "+head.recipient_name:entry.live?.display_name}} · 成员交流</span>
      <small>{{state}}</small><Glyph class="co-caret" :class="{'is-open':open}" path="m9 6 6 6-6 6" :size="13"/>
    </button>
    <NCollapseTransition :show="open">
      <div class="co2-exchange-content">
        <div v-for="e in entry.events" :key="e.event_id" class="co2-exchange-step">
          <div class="co2-row">
            <b>{{e.sender_name}}</b><small>{{e.kind==='requested'?'提问':e.kind==='failed'?'失败':'答复'}}</small>
            <span class="co2-grow"/>
            <button class="btn btn-ghost btn-sm" @click="ctx.quoteEvent(e)">引用</button>
            <button class="btn btn-ghost btn-sm" @click="ctx.quoteEvent(e,true)">追问</button>
          </div>
          <TeamProcessView v-if="e.process?.tools?.length" :source="e.process" :room="ctx.room.id" :round="row.id"/>
          <CollabMarkdown :source="e.text" :streaming="false"/>
          <button v-if="Array.from(e.text).length<e.chars" class="btn btn-ghost btn-sm" @click="ctx.showFull(e)">查看完整内容</button>
        </div>
        <div v-if="entry.live" class="co2-exchange-step">
          <div class="co2-row"><b>{{entry.live.display_name}}</b><small>{{entry.live.stage||'正在答复'}}</small></div>
          <TeamProcessView :source="entry.live" :room="ctx.room.id" :round="row.id" :active="entry.live.state==='running'"/>
          <CollabMarkdown v-if="entry.live.text&&!entry.live.text.trimStart().startsWith('{')" :source="entry.live.text" streaming/>
        </div>
      </div>
    </NCollapseTransition>
  </section>
</template>

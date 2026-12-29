<script setup lang="ts">
import {useId} from "vue";
import {NButton,NHeatmap} from "naive-ui";
import {WorkbenchTheme} from "../../theme";
import Glyph from "../../design/atoms/Glyph.vue";
import type {ActivityMetric,ActivityView} from "../../plugins/homeActivity";

const {view:v}=defineProps<{view:ActivityView}>();
const id="wb-activity-"+useId();
const metrics=["tokens","sessions"] as const;
function select(key:ActivityMetric){if(v.metric!==key){v.close();v.select(key);}}
function retry(){document.getElementById(id+"-"+v.metric)?.focus({preventScroll:true});v.retry();}
const colors = ["var(--heat-1)", "var(--heat-2)", "var(--heat-3)", "var(--heat-4)"];

function navigate(e: KeyboardEvent) {
  if (e.isComposing || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey ||
      !["Home", "End", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
  const tabs = (e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>("[role=tab]");
  const i = Array.from(tabs).indexOf(e.target as HTMLButtonElement);
  if (i < 0) return;
  e.preventDefault();
  const next = tabs[e.key === "Home" ? 0 : e.key === "End" ? 1 : 1 - i];
  next.focus();
  next.click();
}

</script>
<template>
  <WorkbenchTheme>
    <section class="es-usage" :data-activity="v.status" data-plugin="home-activity" :aria-label="v.en?'Activity over the past year':'近一年活动'">
      <div class="es-usage-head">
        <div class="es-usage-summary"><Glyph name="calendar" :size="16" :path="v.calendar"/>
          <span>{{v.en?'Past year':'近一年'}}</span> <strong aria-live="polite">{{v.summary}}</strong>
        </div>
        <div class="ui-seg seg-sm wb-activity-tabs" role="tablist" :data-metric="v.metric" :aria-label="v.en?'Usage metric':'用量维度'" @keydown="navigate">
          <span class="ui-seg-thumb" aria-hidden="true"/>
          <NButton v-for="key in metrics" :key="key" v-bind="{id:id+'-'+key,role:'tab',tabindex:v.metric===key?0:-1,'aria-selected':v.metric===key,'aria-controls':id}" size="small" quaternary :data-value="key"
            class="ui-seg-item" :class="{'is-active':v.metric===key}" @click="select(key)">
            <span class="ui-seg-label">{{key==='tokens'?(v.en?'Tokens':'Token'):(v.en?'Sessions':'会话')}}</span>
          </NButton>
        </div>
      </div>
      <div class="es-heat-months" :data-axis="v.align" aria-hidden="true">
        <span v-for="m in v.months" :key="m.month" :data-month="m.month" :style="{gridColumn:m.col+1}">{{v.en?m.number:Number(m.number)+'月'}}</span>
      </div>
      <div :id="id" role="tabpanel" :aria-labelledby="id+'-'+v.metric">
        <div class="es-heat" role="img" :aria-busy="v.status==='loading'" :aria-label="(v.en?'Activity over the past year: ':'近一年活跃热力图，')+v.summary"
          @pointerover="v.onOver" @pointerleave="v.close">
          <NHeatmap :data="v.data" :first-day-of-week="0" :tooltip="false" :show-month-labels="false" :show-week-labels="false"
            :show-color-indicator="false" minimum-color="var(--heat-empty)" :active-colors="colors"/>
        </div>
      </div>
      <div class="es-usage-foot">
        <NButton v-if="v.status==='error'" size="small" @click="retry">{{v.en?'Retry':'重新加载'}}</NButton><span v-else>{{v.caption}}</span>
        <span class="es-legend" aria-hidden="true">{{v.en?'Less':'少'}}<i v-for="n in 5" :key="n"/>{{v.en?'More':'多'}}</span>
      </div>
    </section>
  </WorkbenchTheme>
</template>

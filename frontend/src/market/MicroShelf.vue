<script setup lang="ts">
import DadaEmpty from "../design/DadaEmpty.vue";
import {computed} from "vue";
import {NSkeleton} from "naive-ui";
import CardWindow from "./CardWindow.vue";
import MicroShelfCard from "./MicroShelfCard.vue";
import type {MicroShelf} from "./microCatalog";
import "./microShelf.css";

const {s}=defineProps<{s:MicroShelf}>();
const query=computed(()=>s.query.trim());
</script>

<template>
  <section class="wb-mini-shelf" aria-label="微应用目录">
    <div class="mkt-microapp-hint" role="status">{{ s.info }}</div>
    <div v-for="warning in s.warnings" :key="warning" class="mkt-microapp-warn" role="alert">{{ warning }}</div>
    <CardWindow v-if="s.rows.length" label="微应用" :count="s.rows.length" :get-key="i=>s.rows[i].key">
      <template #default="{index}"><MicroShelfCard :s="s" :row="s.rows[index]" :index="index"/></template>
    </CardWindow>
    <div v-else-if="s.loading" class="mkt-grid" aria-label="正在加载" aria-busy="true">
      <NSkeleton v-for="i in 4" :key="i" height="12em" :sharp="false"/>
    </div>
    <DadaEmpty v-else :heading="query?'没有匹配「'+query+'」的微应用':s.warnings.length?'暂时没有可显示的微应用':'还没有微应用'"
      :body="query?'换个关键词试试，或者在对话里让 AI 帮你创建一个':'点上方「导入微应用包」选择 .ccapp 或 .zip 文件，也可以让 AI 帮你创建。'" />
  </section>
</template>

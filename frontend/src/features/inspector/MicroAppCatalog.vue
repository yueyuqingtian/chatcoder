<template>
  <div v-if="selected" class="ni-app">
    <div class="ni-app-head">
      <NButton quaternary size="small" @click="remove">返回列表</NButton>
      <strong>{{ selected.app.name }}</strong>
      <NButton v-if="canSeparate" quaternary size="small" :disabled="opening" @click="separate(selected.app)">独立窗口</NButton>
    </div>
    <div v-if="failed" role="alert" class="ni-notice">
      {{ failureNote || "微应用加载失败。" }}
      <NButton quaternary size="small" @click="pick(selected.app)">重试</NButton>
    </div>
    <div v-else class="microapp-viewport">
      <webview :key="selected.uid" class="microapp-frame" partition="persist:microapp" :data-uid="selected.uid" data-external="0"
        :src="selected.src" ref="frame" />
    </div>
  </div>
  <div v-else class="ni-scroll">
    <div class="ni-top">
      <strong>已安装微应用 · {{ list.length }}</strong>
      <NButton quaternary size="small" :disabled="loading" @click="load">刷新</NButton>
    </div>
    <p v-if="!canOpenView" class="ni-notice" role="status">当前环境未连接桌面微应用宿主，仅可浏览清单与引用。</p>
    <NInput v-if="list.length > 6" v-model:value="query" clearable placeholder="查找微应用" :input-props="{ 'aria-label':'查找微应用' }" />
    <NSpin v-if="loading" size="small" />
    <p v-else-if="error" role="alert">无法读取应用列表，请重试。</p>
    <DadaEmpty v-else-if="!visible.length" size="sm" :heading="query ? '没有匹配的微应用。' : '还没有安装微应用。'" />
    <ul v-else class="ni-rows">
      <li v-for="app in visible.slice((page-1)*MAX,page*MAX)" :key="app.appId">
        <div class="ni-top">
          <NButton quaternary size="small" :disabled="!canOpenView" @click="pick(app)">{{ app.name }}</NButton>
          <small>{{ app.version }}</small>
          <NButton v-if="props.scope.addReference" quaternary size="small" :disabled="!source(app,'reference')" @click="reference(app)">引用</NButton>
        </div>
        <small v-if="app.description">{{ app.description }}</small>
      </li>
    </ul>
    <NPagination v-if="visible.length > MAX" v-model:page="page" simple :item-count="visible.length" :page-size="MAX" />
    <NButton quaternary size="small" @click="props.scope.openSettings('extensions')">管理拓展</NButton>
  </div>
</template>

<script setup lang="ts">
import {onBeforeUnmount,shallowRef,watch} from "vue";
import {NButton,NInput,NPagination,NSpin} from "naive-ui";
import DadaEmpty from "../../design/DadaEmpty.vue";
import {toolProps} from "../../native-inspector/link";
import {useMicroAppCatalog} from "../../native-inspector/micro";
// 能力检查、只读列表与用户主动装载在控制器中；模板不自行访问宿主。
const props=defineProps(toolProps);
const {list,query,page,selected,failed,failureNote,loading,error,opening,canSeparate,canOpenView,
  visible,load,separate,remove,pick,reference,source,MAX,fail,gone}=useMicroAppCatalog(props);
// Electron 原生事件并非 Vue emit。按真实 DOM 生命周期订阅；切换应用时解绑旧 webview。
const frame=shallowRef<HTMLElement|null>(null);
const release=watch(frame,(node,_,cleanup)=>{
  if(!node)return;
  node.addEventListener("did-fail-load",fail);node.addEventListener("render-process-gone",gone);
  cleanup(()=>{node.removeEventListener("did-fail-load",fail);node.removeEventListener("render-process-gone",gone);});
},{flush:"post"});
onBeforeUnmount(release);
</script>

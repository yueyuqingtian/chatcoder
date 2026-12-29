<script setup lang="ts">
import {computed,ref} from "vue";
import {NDropdown} from "naive-ui";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import {renderBrandIcon} from "../design/brandIcons";
import Glyph from "../design/atoms/Glyph.vue";

const {en}=defineProps<{en:boolean}>();
type Target="explorer"|"vscode"|"terminal";
const emit=defineEmits<{open:[target:Target];toggleTerminal:[]}>();
const show=ref(false);
function option(key:Target,label:string){
  return {key,label,icon:()=>renderBrandIcon(key,16)};
}
const options=computed(()=>[
  option("explorer",en?"File Explorer":"资源管理器"),
  option("vscode","VS Code"),
  option("terminal",en?"Windows Terminal":"Windows 终端"),
]);
// Electron 的非聚焦调试窗也能收到真实 Return；只在闭合时显式打开，避免同次键被菜单选中。
function openWithEnter(event:KeyboardEvent){
  if(show.value||event.defaultPrevented||event.isComposing||event.keyCode===229||
    event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
  event.preventDefault();
  event.stopPropagation();
  if(!event.repeat)show.value=true;
}
const choose=(key:string)=>{
  if(key==="explorer"||key==="vscode"||key==="terminal")emit("open",key);
};
</script>

<template>
  <div class="titlebar-right">
    <NDropdown v-model:show="show" trigger="click" placement="bottom-end" :options="options" @select="choose">
      <!-- 沿用标题栏专用按钮几何，不叠加通用按钮的内边距和边框。 -->
      <button type="button" class="titlebar-btn titlebar-folder-combo"
        :aria-label="en?'Open project externally':'在外部打开项目（支持资源管理器、VS Code、Windows 终端）'"
        aria-haspopup="menu" :aria-expanded="show" @keydown.enter="openWithEnter">
        <svg class="titlebar-folder-explorer" width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
          <path d="M2.5 7C2.5 5.6 3.6 4.5 5 4.5H9.5L12 7.5H19C20.4 7.5 21.5 8.6 21.5 10V18C21.5 19.4 20.4 20.5 19 20.5H5C3.6 20.5 2.5 19.4 2.5 18V7Z" fill="#F5BA31" />
          <path d="M2.5 10.5C2.5 9.5 3.3 8.7 4.3 8.7H19.7C20.7 8.7 21.5 9.5 21.5 10.5V18C21.5 19.4 20.4 20.5 19 20.5H5C3.6 20.5 2.5 19.4 2.5 18V10.5Z" fill="#F8D147" />
          <path d="M2 13H22V17.5C22 18.9 20.9 20 19.5 20H4.5C3.1 20 2 18.9 2 17.5V13Z" fill="#0078D4" fill-opacity=".88" />
        </svg>
        <svg class="titlebar-folder-caret" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
          <path d="m6 9 6 6 6-6"/>
        </svg>
      </button>
    </NDropdown>
    <button type="button" class="titlebar-btn titlebar-terminal-btn"
      :aria-label="en?'Open terminal (Ctrl+J)':'打开终端 (Ctrl+J)'" @click="emit('toggleTerminal')">
      <Glyph :path="GLYPHS.terminal" :size="16"/>
    </button>
  </div>
</template>

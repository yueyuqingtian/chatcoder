<script setup lang="ts">
import { computed, onMounted, onScopeDispose, shallowRef } from "vue";
import type { SharedResources } from "../../../../client/src/components/collaboration/inputResources";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import { names, type Agent } from "../../../../client/src/components/collaboration/model";
import { observeGlyph, readGlyph } from "../../../../client/src/components/iconkit/fileGlyphClient";
import Glyph from "../../design/atoms/Glyph.vue";
import CollabAvatar from "./CollabAvatar.vue";

const props = defineProps<{ resources?: SharedResources | null }>();
const draw = shallowRef(readGlyph());
let stop: undefined | (() => void);
onMounted(() => { stop = observeGlyph(() => { draw.value = readGlyph(); }); });
onScopeDispose(() => stop?.());

// 已发送资源这里只读展示；文件名只用于内置字形映射，不读取 URL、不创建预览入口。
const file = (name: string) => draw.value(name, false, false);
const fileMark = (name: string) => {
  const [size, content] = file(name);
  return { box: "0 0 " + size + " " + size, content };
};
const files = computed(() => (props.resources?.attachments ?? []).map(({ file_id, filename }) => ({
  id: file_id, label: filename, mark: fileMark(filename),
})));
const extensions = computed(() => (props.resources?.extensions ?? []).map((item) => {
  const agents = (item.agents ?? []).filter((agent): agent is Agent => Object.hasOwn(names, agent));
  return { key: item.kind + ":" + item.name, kind: item.kind, label: item.label || item.name,
    agents, recipients: agents.map((agent) => names[agent]).join("、") };
}));
const paths = computed(() => props.resources?.project_refs ?? []);
const sessions = computed(() => props.resources?.session_refs ?? []);
</script>

<template>
  <div v-if="files.length || paths.length || sessions.length || extensions.length"
    class="co-sent-resources co-history-resources">
    <div v-if="files.length" class="composer-attachments co-history-files">
      <span v-for="f in files" :key="f.id" class="co-history-file" :title="f.label">
        <span class="co-history-file-name">
          <svg :viewBox="f.mark.box" width="14" height="14" aria-hidden="true" focusable="false"
            v-html="f.mark.content"/>
          <span class="co-history-file-label">{{ f.label }}</span>
        </span>
      </span>
    </div>
    <span v-for="p in paths" :key="p.path" class="co-ref-chip" :title="p.path">
      <Glyph :path="GLYPHS.fileText" :size="13"/><span class="co-resource-label">{{ p.name }}</span>
    </span>
    <span v-for="s in sessions" :key="s.kind + ':' + s.id" class="co-ref-chip" :title="s.title">
      <Glyph :path="s.kind === 'collaboration' ? GLYPHS.team : GLYPHS.message" :size="13"/>
      <span class="co-resource-label">{{ s.title }}</span>
    </span>
    <span v-for="item in extensions" :key="item.key" class="co-ref-chip co-history-extension"
      :title="item.label + (item.recipients ? ' · ' + item.recipients : '')">
      <Glyph :path="item.kind === 'skill' ? GLYPHS.bulb : GLYPHS.api" :size="14"/>
      <span class="co-resource-label">{{ item.label }}</span>
      <span v-if="item.agents.length" class="co-ext-faces" role="img" :aria-label="'接收成员：' + item.recipients">
        <CollabAvatar v-for="agent in item.agents" :key="agent" :agent="agent" :size="14"/>
      </span>
    </span>
  </div>
</template>

<style scoped>
.co-history-resources { min-inline-size: 0; }
.co-history-files { align-items: center; min-inline-size: 0; }
.co-history-file {
  display: inline-flex; align-items: center; box-sizing: border-box;
  block-size: 30px; max-inline-size: 100%; min-inline-size: 0; padding-inline: 4px 6px;
  border-radius: var(--r-ctl); background: var(--bg-hover); color: var(--text-2);
  font-size: 12px; line-height: 1.25;
}
.co-history-file-name {
  display: flex; align-items: center; gap: 4px;
  min-inline-size: 0; max-inline-size: 160px;
}
.co-history-file-name > svg, .co-history-resources .co-ref-chip > svg { flex: none; }
.co-history-file-label, .co-resource-label {
  min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
</style>

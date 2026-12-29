<script setup lang="ts">
/** 排队托盘：1:1 复用老版 QueueList（frontend/src/plugins/queue），新版仅把内部队列映射成老版视图契约。
 *  此前自造的标题行 + 折叠展开区与老版不一致（老版在 plan-20261025-composer 明确去掉标题行、
 *  操作图标常显），这里不再另起一套外观。 */
import { computed } from "vue";
import type { NativeQueueControl } from "./queue";
import { QueueList, type QueueArt, type QueueView, type TrayItem } from "../plugins/queue";
import { GLYPHS } from "../../../client/src/components/iconkit/glyphs";

// plan-1223-parity-fixes-1：从纯 TS glyphs.ts 引入路径，阻断旧 React icons.tsx 渗入纯 Vue 构建图。
function opticalStroke(px: number) {
  if (px <= 12) return 2.2;
  if (px < 18) return 2.2 - (px - 12) * 0.08;
  return Math.max(1.45, 1.72 - (px - 18) * 0.04);
}

const props = defineProps<{queue: NativeQueueControl}>();
const glyph = (key: "paperClip" | "arrowUp" | "edit" | "close", size: number, name: string) =>
  ({ d: GLYPHS[key], stroke: opticalStroke(size), size, name });
const icons: QueueArt = {
  attachment: glyph("paperClip", 12, "paperclip"),
  flush: glyph("arrowUp", 13, "arrow-up"),
  edit: glyph("edit", 13, "pencil"),
  remove: glyph("close", 13, "x"),
};
const Tray = QueueList;
const view = computed<QueueView>(() => {
  const control = props.queue, lane = control.view.value, en = control.en.value;
  const items: TrayItem[] = lane.items.map((job, index) => ({
    id: job.key,
    content: [job.draft.text,...job.draft.refs.map(r=>"@"+(r.kind==="file"||r.kind==="dir"?r.value:r.label))].join(" "),
    mode: null,
    attachments: job.draft.attachments,
    flushing: lane.pending === job.key,
    // 只有发送未获回执的那一条标「待核对」；其余随队列暂停，仍可单独发送或编辑。
    deliveryUnknown: index === 0 && lane.pause === "unknown",
    paused: index === 0 && !!lane.pause && lane.pause !== "unknown",
  }));
  return {
    items,
    label: { flush: en ? "Send now" : "立即发送", remove: en ? "Remove" : "移除", sending: en ? "Sending" : "发送中" },
    act(id, op) {
      if (op === "flush") control.resume(id);
      else if (op === "edit") control.alter(id, "restore");
      else control.alter(id, "remove");
    },
  };
});
</script>

<template>
  <section v-if="queue.view.value.items.length" class="cc-queue" data-queue="vue" aria-label="待发送消息">
    <Tray :view="view" :icons="icons" />
  </section>
</template>

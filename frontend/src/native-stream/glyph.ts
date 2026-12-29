import { h } from "vue";

const icons={
  copy:"M8 7h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM3 15V5a2 2 0 0 1 2-2h10",
  good:"M7 10v10H4a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3Zm0 0 5-7c1-1 3 1 2 4l-.5 2H19a2 2 0 0 1 2 2.5l-1.5 6A3 3 0 0 1 16.6 20H7",
  bad:"M7 14V4H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h3Zm0 0 5 7c1 1 3-1 2-4l-.5-2H19a2 2 0 0 0 2-2.5l-1.5-6A3 3 0 0 0 16.6 4H7",
  undo:"m9 5-5 5 5 5m-5-5h9a7 7 0 0 1 7 7v2",
  retry:"M4 4v6h6M20 20v-6h-6M4.5 9a8 8 0 0 1 14.7-1M19.5 15a8 8 0 0 1-14.7 1",
  done:"m4 12 5 5L20 6",
};
export function glyph(name:keyof typeof icons) {
  return h("svg",{width:16,height:16,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",
    "stroke-width":"1.65","stroke-linecap":"round","stroke-linejoin":"round","aria-hidden":"true"},[
      h("path",{d:icons[name]}),
    ]);
}

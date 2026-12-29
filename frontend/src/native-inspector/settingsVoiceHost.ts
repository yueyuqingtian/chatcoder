// plan-r0108-4：按需加载的一级「语音」设置页适配器。
import { defineComponent, h } from "vue";
import VoiceSettings from "../features/settings/VoiceSettings.vue";
import { scopeProp as props } from "../native-desk/contract";

export const voice = defineComponent({
  name: "NativeVoice",
  props,
  setup({ scope }) {
    return () => h(VoiceSettings, { onNotify: (text: string) => scope.notify(text) });
  },
});

<script setup lang="ts">
import "../../panels/disclosure.css";

defineProps<{
  show: boolean;
}>();

// 收起过渡期间禁焦并隐藏辅助技术树，防止键盘落入即将消失的区域。
function onBeforeLeave(el: Element) {
  el.setAttribute("inert", "");
  el.setAttribute("aria-hidden", "true");
}

function onBeforeEnter(el: Element) {
  el.removeAttribute("inert");
  el.removeAttribute("aria-hidden");
}
</script>

<template>
  <Transition name="wb-fold" @before-leave="onBeforeLeave" @before-enter="onBeforeEnter">
    <div v-if="show" class="wb-fold">
      <div class="wb-fold-inner">
        <slot />
      </div>
    </div>
  </Transition>
</template>

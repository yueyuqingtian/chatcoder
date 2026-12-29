<script setup lang="ts">
/** 更新弹窗与关于页品牌徽标（统一复用 BrandLogo.vue，不重复手写 SVG）。 */
import BrandLogo from "../../design/BrandLogo.vue";
import type { AboutBrand } from "../../core/about";
defineProps<{ brand?: AboutBrand }>();
</script>

<template>
  <div class="wb-update-logo">
    <BrandLogo :size="64" />
  </div>
</template>

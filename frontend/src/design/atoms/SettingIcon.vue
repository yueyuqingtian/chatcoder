<script setup lang="ts">
import type {GlyphKey} from "../../../../client/src/components/iconkit/glyphs";
import {iconGlyph} from "../glyph";
const p=defineProps<{name:GlyphKey;size?:number}>();
const Icon=()=>iconGlyph(p.name,p.size??13,p.name==="reload"?"refresh":p.name);
</script>
<template><Icon/></template>

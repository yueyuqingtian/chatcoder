<script setup lang="ts">
import {computed} from "vue";
import {NButton,NDropdown} from "naive-ui";
const props=defineProps<{label:string; disabled?:boolean; items:{label:string; use:()=>void; disabled?:boolean; danger?:boolean}[]}>();
const options=computed(()=>props.items.map((x,key)=>({label:x.label,key,disabled:x.disabled,props:x.danger?{style:{color:"var(--danger,var(--error))"}}:undefined})));
function select(key:number){const item=props.items[key]; if(!props.disabled && item && !item.disabled)item.use();}
</script>
<template>
  <NDropdown trigger="click" placement="bottom-end" :disabled="disabled" :options="options" @select="select">
    <NButton size="tiny" quaternary class="gp-more-btn" :aria-label="label" aria-haspopup="menu" :disabled="disabled">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="5" cy="12" r="1.75" /><circle cx="12" cy="12" r="1.75" /><circle cx="19" cy="12" r="1.75" />
      </svg>
    </NButton>
  </NDropdown>
</template>

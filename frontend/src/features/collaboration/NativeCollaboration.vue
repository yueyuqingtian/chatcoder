<script setup lang="ts">
import type {NativeScope} from "../../native/scope";
import {useCollabHost} from "../../native-desk/collaboration";
import {roleSymbols} from "../../native-desk/roleHost";
import CollaborationSettings from "./CollaborationSettings.vue";
import Accounts from "./Accounts.vue";

const {scope}=defineProps<{scope:NativeScope}>();
const host=useCollabHost(scope);
</script>
<template>
  <CollaborationSettings :host="host" :isolated="scope.profile?.isolated">
    <template #accounts="{sources}">
      <Accounts :sources="sources" :isolated="!!scope.profile?.isolated" :codex-accounts="scope.profile?.codexAccounts===true"
        :antigravity-accounts="scope.profile?.antigravityAccounts===true"
        :symbol="(name,size)=>({name,size,stroke:1.75,d:roleSymbols[name]})"/>
    </template>
  </CollaborationSettings>
</template>

<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {takeMicroCategory} from "./initialCategory";
import {browse,categories} from "../native-desk/marketCatalog";
import {useMarketImport} from "../native-desk/marketImport";
import {useMicroMarket} from "../native-desk/microMarket";
import type {NativeScope} from "../native/scope";
import type {Kind,TopBar} from "./contract";
import MarketTopbar from "./MarketTopbar.vue";
import MarketHero from "./MarketHero.vue";
import MarketFilters from "./MarketFilters.vue";
import MarketCards from "./MarketCards.vue";
import MarketDetail from "./MarketDetail.vue";
import MarketImportDialog from "./MarketImportDialog.vue";
import MicroShelf from "./MicroShelf.vue";
import MarketPublication from "./MarketPublication.vue";
import "./market.css";

const {scope:s}=defineProps<{scope:NativeScope}>();
const kind=ref<Kind>(takeMicroCategory(s)?"microapp":"plugin"),query=ref("");
const manage=()=>s.openSettings("extensions");
const listing=browse(s,()=>kind.value,()=>query.value,manage);
const micro=useMicroMarket(s,()=>query.value);
const {filters,catalog,details,total,degraded}=listing;
function bindScroll(node:unknown){listing.scroller.value=node instanceof HTMLElement?node:undefined;}
const {shelf,publication}=micro;
function bindFile(node:unknown){micro.file.value=node instanceof HTMLInputElement?node:undefined;}
const imports=useMarketImport(listing.refresh,msg=>s.notify(msg));
const {form}=imports;
const mini=computed(()=>kind.value==="microapp");
watch(kind,v=>{if(v==="microapp")void micro.read();},{immediate:true});
const top=computed<TopBar>(()=>({
  kinds:(Object.keys(categories) as Kind[]).map(key=>({key,label:categories[key],count:key==="microapp"?
    micro.rows.value.length||undefined:listing.counts.value[key]})),
  kind:kind.value,query:query.value,spinning:mini.value?micro.loading.value:listing.loading.value,
  uploading:micro.uploading.value,packagePending:!!listing.busy.value||!!micro.busy.value,
  changeKind:v=>{if(kind.value!==v){query.value="";kind.value=v;}},
  search:v=>query.value=v,refresh:()=>mini.value?void micro.read(true):listing.refresh(),
  manage,create:()=>kind.value==="microapp"?micro.openFile():imports.show(kind.value),
}));
</script>

<template>
  <div class="market-panel desk-market">
    <div class="wb-market-region">
      <MarketTopbar :v="top"/>
      <input v-if="mini" :ref="bindFile" type="file" hidden accept=".ccapp,.zip" @change="micro.upload"/>
      <div :ref="bindScroll" class="market-scroll" @scroll="listing.more">
        <div class="market-inner">
          <MarketHero :kind="kind" :label="categories[kind]" :total="total" :degraded="degraded"/>
          <MicroShelf v-if="mini" :s="shelf"/>
          <template v-else>
            <MarketFilters :v="filters"/>
            <MarketCards :v="catalog"/>
          </template>
        </div>
      </div>
      <MarketDetail v-if="details&&!mini" :key="details.id" :v="details"/>
      <MarketPublication v-if="publication.dialog.value&&mini" :v="publication.dialog.value"/>
      <MarketImportDialog v-if="form" :key="form.which" :form="form"/>
    </div>
  </div>
</template>

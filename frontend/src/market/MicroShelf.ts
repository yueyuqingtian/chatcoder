import {h} from "vue";
import MicroShelf from "./MicroShelf.vue";
import type {MicroShelf as Props} from "./microCatalog";
/** 旧 client 的挂载入口，结构和行为均在同一个 Vue 模板。 */
export const microShelf=(s:Props)=>h(MicroShelf,{s});

/** plan-20261217-kernel：旧 client 通过 Vue 挂载点消费相同模板，不在此维持第二套界面。 */
import {h} from "vue";
import MarketTopbar from "./MarketTopbar.vue";
import MarketFilters from "./MarketFilters.vue";
import MarketCards from "./MarketCards.vue";
import type {Filters,Shelf,TopBar} from "./contract";
import "./market.css";

export const topbar=(v:TopBar)=>h(MarketTopbar,{v});
export const filters=(v:Filters)=>h(MarketFilters,{v});
export const catalog=(v:Shelf)=>[h(MarketCards,{v})];

<script setup lang="ts">
import {computed,nextTick,ref,useId,watch} from "vue";
import {NButton,NInput} from "naive-ui";
type Entry={id:string;name:string;description:string;slot:string};
const props=defineProps<{entries:readonly Entry[]}>();
const pageSize=16;
const query = ref("");
const page = ref(0);
const view = ref<HTMLUListElement>();
const id = "local-manifests-" + useId();
const filtered = computed(() => {
  const word = query.value.trim().toLowerCase();
  return word ? props.entries.filter(row =>
    [row.id, row.name, row.slot, row.description].some(text => text.toLowerCase().includes(word)),
  ) : props.entries;
});

function start(value: string) {
  query.value = value;
  page.value = 0;
  if (view.value) view.value.scrollTop = 0;
}
watch(() => props.entries, () => start(""), { flush: "sync" });
function read() {
  void nextTick(() => {
    const list = view.value;
    if (!list?.isConnected || !filtered.value.length) return;
    list.scrollTop = 0;
    list.focus({ preventScroll: true });
    list.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  });
}
function key(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode===229 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  if (e.key==="Enter" && filtered.value.length) read();
  else if (e.key==="Escape" && query.value) start("");
  else return;
  e.preventDefault();
  e.stopPropagation();
}

const startAt=computed(()=>page.value*pageSize);
const total=computed(()=>filtered.value.length);
const end=computed(()=>Math.min(startAt.value+pageSize,total.value));
const rows=computed(()=>filtered.value.slice(startAt.value,end.value));
function turn(offset:-1|1){
  const next=page.value+offset;
  if(next<0||next*pageSize>=total.value)return;
  page.value=next;read();
}
</script>

<template>
  <div class="wb-local-shelf">
    <template v-if="props.entries.length>8">
      <NInput size="small" :value="query" clearable placeholder="名称、标识或插槽"
        :input-props="{'aria-label':'筛选本地清单','aria-controls':id}" @update:value="start" @keydown="key"/>
      <div class="wb-local-pages">
        <span role="status">{{ total?(startAt+1)+"–"+end+" / "+total:"本地清单没有匹配项" }}</span>
        <div v-if="total>pageSize" class="wb-local-nav">
          <NButton size="tiny" quaternary :disabled="!startAt" aria-label="本地清单上一页" :aria-controls="id" @click="turn(-1)">上一页</NButton>
          <NButton size="tiny" quaternary :disabled="end===total" aria-label="本地清单下一页" :aria-controls="id" @click="turn(1)">下一页</NButton>
        </div>
      </div>
    </template>
    <ul :id="id" ref="view" class="wb-local-readout" :hidden="!total" :tabindex="total?0:-1" aria-label="本地插件清单">
      <li v-for="(row,i) in rows" :key="startAt+i" :aria-posinset="startAt+i+1" :aria-setsize="total">
        <span>{{ row.name }}</span><small>{{ row.id }} · {{ row.slot }} · 未运行</small><p v-if="row.description">{{ row.description }}</p>
      </li>
    </ul>
  </div>
</template>

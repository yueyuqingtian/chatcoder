<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { NButton, NButtonGroup, NSpin, NTooltip } from "naive-ui";
import type { NativeScope } from "../../native/scope";
import { focusSavedHistoryEntry,type SavedHistoryLine,type SavedHistoryView } from "../../native-inspector/savedHistoryDiff";
import PrintGlyph from "../../design/PrintGlyph.vue";
const props=defineProps<{scope:NativeScope;view:SavedHistoryView}>();
const emit=defineEmits<{back:[serial:number]}>();
const box=ref<HTMLElement>(),head=ref<HTMLElement>(),rows=ref<HTMLElement>();
const choice=ref<"inline"|"side">();
const narrow=ref(true), current=ref(0);
const mode=computed(()=>choice.value??(narrow.value?"inline":"side"));
const data=computed(()=>props.view.diff);
let observer:ResizeObserver|undefined;
onMounted(()=>{
  if(box.value){
    observer=new ResizeObserver(([e])=>{if(e)narrow.value=e.contentRect.width<420;});
    observer.observe(box.value);
  }
  void nextTick(()=>{
    const button=head.value?.querySelector<HTMLButtonElement>("button");
    if(button)focusSavedHistoryEntry(props.scope,props.view.serial,button);
  });
});
onBeforeUnmount(()=>observer?.disconnect());

type Block={kind:"context";line:SavedHistoryLine}|{kind:"change";gone:SavedHistoryLine[];added:SavedHistoryLine[];index:number};
const parsed=computed(()=>{
  const blocks:Block[]=[];
  let pending:Extract<Block,{kind:"change"}>|undefined,total=0;
  for(const line of data.value?.lines??[]){
    if(line.type==="ctx"){pending=undefined;blocks.push({kind:"context",line});continue;}
    if(!pending){pending={kind:"change",gone:[],added:[],index:++total};blocks.push(pending);}
    (line.type==="add"?pending.added:pending.gone).push(line);
  }
  return {blocks,total};
});
function jump(to:number){
  if(to<1||to>parsed.value.total)return;
  current.value=to;rows.value?.querySelector('[data-change="'+to+'"]')?.scrollIntoView({block:"nearest"});
}
function back(){emit("back",props.view.serial);}
</script>

<template>
  <section ref="box" class="saved-diff" :aria-label="scope.language==='en'?'Saved file changes':'历史文件差异'"
    data-saved-diff @keydown.esc.stop.prevent="back">
    <header ref="head" class="saved-diff-header">
      <NButton size="tiny" quaternary :aria-label="scope.language==='en'?'Back to files':'返回文件'" @click="back">
        <PrintGlyph name="" :size="14" fallback="M20 12H4m7 7-7-7 7-7"/>
      </NButton>
      <div class="saved-diff-name">
        <NTooltip :disabled="!data?.path" :delay="300" :style="{maxWidth:'min(420px,85vw)',overflowWrap:'anywhere'}"><template #trigger><strong>{{data?.path ?? (scope.language==='en'?'Saved file changes':'历史文件差异')}}</strong></template>{{data?.path}}</NTooltip>
        <span>{{scope.language==='en'?'Saved snapshot · read only':'历史快照 · 只读'}}</span>
      </div>
    </header>
    <div v-if="view.phase==='loading'" class="saved-diff-status" role="status">
      <NSpin size="small"/>{{scope.language==='en'?'Reading saved changes…':'正在读取已保存的变更…'}}
    </div>
    <p v-else-if="view.phase==='unavailable'" class="saved-diff-status" role="status">
      {{scope.language==='en'?'No verified snapshot is available. The current file was not read.':'没有可核对的历史快照，未读取当前文件。'}}
    </p>
    <template v-else-if="data">
      <div class="saved-diff-tools">
        <NButtonGroup size="tiny">
          <NButton :aria-pressed="mode==='inline'" @click="choice='inline'">{{scope.language==='en'?'Unified':'单栏对比'}}</NButton>
          <NButton :aria-pressed="mode==='side'" @click="choice='side'">{{scope.language==='en'?'Split':'并排对比'}}</NButton>
        </NButtonGroup>
        <div class="saved-diff-nav">
          <NButton quaternary size="tiny" :disabled="current<=1" :aria-label="scope.language==='en'?'Previous change':'上一处修改'" @click="jump(current-1)">
            <PrintGlyph name="" :size="14" fallback="m6 15 6-6 6 6"/>
          </NButton>
          <span role="status">{{parsed.total?(current||1)+' / '+parsed.total:(scope.language==='en'?'No differences':'无差异')}}</span>
          <NButton quaternary size="tiny" :disabled="!parsed.total||(current||1)>=parsed.total"
            :aria-label="scope.language==='en'?'Next change':'下一处修改'" @click="jump((current||1)+1)">
            <PrintGlyph name="" :size="14" fallback="m6 9 6 6 6-6"/>
          </NButton>
        </div>
      </div>
      <p v-if="data.truncated" class="saved-diff-notice" role="status">
        {{scope.language==='en'?'Only the saved comparison excerpt is shown.':'历史差异超过预览上限，仅显示已保存的片段。'}}
      </p>
      <div ref="rows" class="saved-diff-rows" :class="mode" tabindex="0"
        :aria-label="scope.language==='en'?'Read-only saved comparison':'只读历史对比内容'">
        <template v-for="(block,idx) in parsed.blocks" :key="idx">
          <div v-if="block.kind==='context'" class="saved-diff-row">
            <div class="saved-diff-line"><i>{{block.line.old_no ?? ''}}</i><code>{{block.line.text}}</code></div>
            <div v-if="mode==='side'" class="saved-diff-line"><i></i><code>{{block.line.text}}</code></div>
          </div>
          <div v-else-if="mode==='side'" class="saved-diff-hunk" :data-change="block.index">
            <div v-for="n in Math.max(block.gone.length,block.added.length)" :key="n" class="saved-diff-row">
              <div class="saved-diff-line" :class="block.gone[n-1]&&'del'"><i>{{block.gone[n-1]?.old_no ?? ''}}</i><code>{{block.gone[n-1]?'− '+block.gone[n-1]?.text:''}}</code></div>
              <div class="saved-diff-line" :class="block.added[n-1]&&'add'"><i>{{block.added[n-1]?.new_no ?? ''}}</i><code>{{block.added[n-1]?'+ '+block.added[n-1]?.text:''}}</code></div>
            </div>
          </div>
          <div v-else class="saved-diff-hunk" :data-change="block.index">
            <div v-for="(line,j) in [...block.gone,...block.added]" :key="j" class="saved-diff-line" :class="line.type">
              <i>{{line.old_no ?? line.new_no ?? ''}}</i><code>{{line.type==='add'?'+ ':'− '}}{{line.text}}</code>
            </div>
          </div>
        </template>
      </div>
    </template>
  </section>
</template>

<style scoped>
.saved-diff{display:flex;flex:1;flex-direction:column;min-height:0;min-width:0;overflow:hidden}
.saved-diff-header,.saved-diff-tools,.saved-diff-nav{display:flex;align-items:center;gap:8px}
.saved-diff-header,.saved-diff-tools{padding:8px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,.2))}
.saved-diff-header{min-height:44px}
.saved-diff-name{display:grid;line-height:1.55;min-width:0;gap:2px}
.saved-diff-name strong{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.saved-diff-name span,.saved-diff-nav{font-size:11px;opacity:.78}
.saved-diff-tools{justify-content:space-between;flex-wrap:wrap}
.saved-diff-status,.saved-diff-notice{display:flex;align-items:center;padding:12px;gap:8px;margin:0;font-size:12px;line-height:1.55}
.saved-diff-rows{line-height:1.55;overflow:auto;min-height:0;flex:1;outline-offset:-2px;font-size:12px}
.saved-diff-row,.saved-diff-line{display:flex;min-height:21px;min-width:0;flex:1}
.saved-diff-rows.side .saved-diff-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
.saved-diff-rows.side .saved-diff-line+.saved-diff-line{border-inline-start:1px solid var(--border,rgba(128,128,128,.2))}
.saved-diff-line i{min-width:30px;text-align:end;padding:1px 5px;opacity:.65;font-style:normal;flex-shrink:0}
.saved-diff-line code{padding:1px 5px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.saved-diff-line.add{background:rgba(51,157,94,.16)}
.saved-diff-line.del{background:rgba(214,76,86,.16)}
</style>

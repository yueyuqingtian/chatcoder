<script setup lang="ts">
import {NButton,NCollapseTransition,NModal,NSwitch} from "naive-ui";
import {nextTick,onBeforeUnmount,useTemplateRef,watch} from "vue";
import type {PetHost} from "../../plugins/pets";
import Glyph from "../../design/atoms/Glyph.vue";


import PetRow from "./PetRow.vue";
import PetControls from "./PetControls.vue";
import PetInstalled from "./PetInstalled.vue";
import PetGallery from "./PetGallery.vue";
import {usePets} from "./usePets";
import "../../plugins/pets.css";
import "../../design/petShelf.css";
const {host}=defineProps<{host:PetHost}>();
const {state:s,loading,warning,notice,approval,blocked,current,directoryLabel,
  init,call,edit,choose,remove,directory,confirm,reveal}=usePets(host);
const surface=useTemplateRef<HTMLElement>("surface");
let directoryTrigger:HTMLButtonElement|undefined;
const directoryResult=useTemplateRef<HTMLElement>("directoryResult");
const petAlert=useTemplateRef<HTMLElement>("petAlert");
type DirectoryConfirmation={source:HTMLButtonElement;dialogClosed:boolean;yielded:boolean};
let approvedDirectory:DirectoryConfirmation|undefined;

// 仅恢复本次目录操作的发起控件。离页、已聚焦到别处或按钮失效时不能抢焦。
function restoreDirectoryFocus(){
  const target=directoryTrigger;
  directoryTrigger=undefined;
  if(!target)return;
  void nextTick(()=>{
    if(directoryTrigger||!surface.value?.contains(target)||!target.isConnected||target.disabled||
      !target.getClientRects().length||target.closest("[inert],[hidden]"))return;
    const active=document.activeElement;
    if(!active||active===document.body||active===document.documentElement)target.focus({preventScroll:true});
  });
}
async function chooseDirectory(event:MouseEvent,target?:string){
  if(blocked.value||approval.value||!(event.currentTarget instanceof HTMLButtonElement))return;
  const source=event.currentTarget;
  directoryTrigger=source;
  await call(()=>directory(target));
  if(!approval.value&&directoryTrigger===source)restoreDirectoryFocus();
}
// 用户已转焦、切换界面或主动点到确认框之外时，迟到的结果不能把焦点拽回来。
function yieldApprovalFocus(event:Event){
  const confirmed=approvedDirectory;
  if(!confirmed)return;
  if(event instanceof KeyboardEvent){
    if(event.key==="Tab")confirmed.yielded=true;
    return;
  }
  const target=event.target;
  if(!(target instanceof Element)||target===document.body||target===document.documentElement||
    target.closest(".settings-pet-approval"))return;
  // Naive 退场先自动还焦给原按钮；忙态紧接着会禁用/卸载它。点击和 Tab 仍按用户主动移焦处理。
  if(event.type==="focusin"&&target===confirmed.source&&!confirmed.dialogClosed)return;
  confirmed.yielded=true;
}
function stopApprovalFocus(){
  approvedDirectory=undefined;
  document.removeEventListener("focusin",yieldApprovalFocus,true);
  document.removeEventListener("pointerdown",yieldApprovalFocus,true);
  document.removeEventListener("keydown",yieldApprovalFocus,true);
}
function settleApprovalFocus(){
  const confirmed=approvedDirectory;
  if(!confirmed?.dialogClosed||blocked.value)return;
  void nextTick(()=>{
    if(approvedDirectory!==confirmed||blocked.value)return;
    stopApprovalFocus();
    const active=document.activeElement;
    if(confirmed.yielded||!surface.value?.isConnected||document.hidden||!document.hasFocus()||
      (active&&active!==document.body&&active!==document.documentElement))return;
    // 结果/错误不是按钮，再按 Enter 不会重复打开选择器或迁移。原“恢复默认”按钮也可能已卸载。
    const result=warning.value||s.value.actionError?petAlert.value:directoryResult.value;
    const target=result??confirmed.source;
    if(surface.value.contains(target)&&target.isConnected&&target.getClientRects().length&&
      !target.matches(":disabled")&&!target.closest("[inert],[hidden]"))target.focus();
  });
}
function afterApprovalLeave(){
  restoreDirectoryFocus();
  if(approvedDirectory&&!approval.value){
    approvedDirectory.dialogClosed=true;
    settleApprovalFocus();
  }
}
watch(blocked,settleApprovalFocus,{flush:"post"});
onBeforeUnmount(stopApprovalFocus);
function confirmApproval(){
  const source=directoryTrigger;
  directoryTrigger=undefined;
  if(source&&approval.value?.label==="迁移"){
    // 对象身份作为代次。只属于本次明确确认；原迁移校验、队列与反馈不变。
    stopApprovalFocus();
    approvedDirectory={source,dialogClosed:false,yielded:false};
    document.addEventListener("focusin",yieldApprovalFocus,true);
    document.addEventListener("pointerdown",yieldApprovalFocus,true);
    document.addEventListener("keydown",yieldApprovalFocus,true);
  }
  confirm();
}
</script>
<template>
  <div ref="surface" class="wb-pets" :class="{'pref-book':host.desktop}">
    <section v-if="!host.desktop" class="pet-readonly">
      <Glyph name="pets" :size="34"/>
      <div>
        <h3>桌面陪伴与任务进度</h3><p role="status">桌宠仅在桌面客户端可用。</p>
        <p>在桌面端选择本机宠物或浏览图库，可调整大小、任务浮窗和点击穿透。</p>
      </div>
    </section>
    <template v-else>

      <p v-if="warning||s.actionError" ref="petAlert" role="alert" tabindex="-1">{{warning||s.actionError}}</p>
      <PetRow v-if="!loading&&!s.pref" label="偏好未能读取" note="请重新连接桌面客户端。">
        <NButton size="small" :disabled="blocked" @click="init">重试</NButton>
      </PetRow>
      <section class="pet-overview">
        <PetRow label="在桌面显示宠物" note="宠物常驻桌面（置顶、不占任务栏），实时反映任务执行状况">
          <NSwitch aria-label="在桌面显示宠物" :disabled="!s.pref||blocked" :value="!!s.pref?.enabled"
            @update:value="value=>edit({enabled:value})"/>
        </PetRow>
        <NCollapseTransition :show="s.pref?.visible===false">
          <PetRow label="宠物已隐藏" note="也可以从桌面角标隐藏。">
            <NButton type="primary" size="small" :disabled="blocked||s.pref?.visible!==false" @click="call(s.showPet)">重新显示</NButton>
          </PetRow>
        </NCollapseTransition>
        <PetRow label="当前宠物" :note="current?(current.displayName||current.slug)+' · '+current.slug:
          s.installed.length?'请选择一只已安装的宠物。':'尚未安装宠物，请在下方图库中安装或从本地导入'">
          <template v-if="current">
            <NButton size="small" :disabled="blocked" @click="reveal(host.source)">来源</NButton>
            <NButton size="small" :disabled="blocked" @click="reveal(host.reveal)">文件夹</NButton>
            <NButton size="small" type="error" quaternary :disabled="blocked" @click="remove(current)">移除</NButton>
          </template>
        </PetRow>
      </section>
      <section class="pet-location">
        <PetRow label="安装目录" :note="directoryLabel">
          <NButton size="small" :disabled="blocked" @click="chooseDirectory($event)">更改</NButton>
          <NButton size="small" :disabled="blocked" @click="call(s.openPetsDir)">打开</NButton>
          <NButton v-if="s.petsDir?.custom" size="small" :disabled="blocked" @click="chooseDirectory($event,'')">恢复默认</NButton>
        </PetRow>
        <p v-if="notice" ref="directoryResult" role="status" tabindex="-1">{{notice}}</p>
      </section>
      <PetControls :pref="s.pref" :disabled="!s.pref||blocked" @edit="edit"/>
      <PetInstalled :state="s" :blocked="blocked" @choose="choose" @remove="remove" @import-local="call(s.importLocal)"/>
      <PetGallery :state="s" :blocked="blocked" @install="slug=>call(()=>s.install(slug))"/>
      <NModal :show="!!approval" preset="dialog" :type="approval?.danger?'error':'warning'" class="settings-pet-approval" :title="approval?.title" :content="approval?.message"
        :positive-text="approval?.label" negative-text="取消" @positive-click="confirmApproval" @after-leave="afterApprovalLeave"
        @update:show="visible=>{if(!visible)approval=undefined;}"/>
    </template>
  </div>
</template>

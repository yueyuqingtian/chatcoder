<script setup lang="ts">
import {computed,ref,watch,onBeforeUnmount} from "vue";
import {NModal,NInput,NCollapseTransition,NTooltip,NDropdown} from "naive-ui";
import {api,type BrowserBookmarkOut,type BrowserHistoryOut} from "../../../client/src/api/client";
import {browserLibraryState as library,isBrowserHttpUrl} from "../../../client/src/components/panel/browserLibrary.vanilla";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import Glyph from "../design/atoms/Glyph.vue";
import GeneralChoice from "../features/settings/GeneralChoice.vue";
import {confirmDialog} from "../design/confirmStore";

interface VaultItem {
  id: string;
  origin: string;
  url: string;
  username: string;
  label?: string;
}
interface VaultHostApi {
  browserVaultList?: (origin?: string) => Promise<{ ok?: boolean; available?: boolean; items?: VaultItem[]; neverOrigins?: string[]; error?: string }>;
  browserVaultSave?: (entry: { id?: string; url: string; username: string; password?: string; label?: string }) => Promise<{ ok?: boolean; error?: string }>;
  browserVaultDelete?: (id: string) => Promise<{ ok?: boolean; error?: string }>;
  browserVaultCopyPassword?: (id: string) => Promise<{ ok?: boolean; error?: string }>;
  browserVaultSetNever?: (origin: string, never: boolean) => Promise<{ ok?: boolean; error?: string }>;
}
const vaultHost = () => (window as unknown as { chatcoderAPI?: VaultHostApi }).chatcoderAPI;

const props=defineProps<{initial:"books"|"history"|"vault";hasVault?:boolean;url:string;title:string;editId?:number}>();
const emit=defineEmits<{close:[];visit:[url:string]}>();
const mode=ref<"books"|"history"|"vault">(props.initial),query=ref(""),folder=ref(""),error=ref(""),status=ref("");
const busy=ref(false),loading=ref(false),file=ref<HTMLInputElement>();
const books=ref<BrowserBookmarkOut[]>(library.getState().bookmarks);
const history=ref<BrowserHistoryOut[]>([]);
const vault=ref<VaultItem[]>([]),neverOrigins=ref<string[]>([]),vaultAvailable=ref(false);
const edit=ref<{id?:number;title:string;url:string;folder:string}>();
const vaultEdit=ref<{id?:string;url:string;username:string;password:string;label:string}>();
const folders=computed(()=>[...new Set(books.value.map(b=>b.folder).filter(Boolean))]);
const visibleVault=computed(()=>{
  const q=query.value.trim().toLowerCase();
  if(!q)return vault.value;
  return vault.value.filter(v=>[v.origin,v.url,v.username,v.label??""].some(s=>s.toLowerCase().includes(q)));
});
const moduleTabs=computed(()=>props.hasVault?([["books","书签"],["history","历史"],["vault","密码库"]] as const):([["books","书签"],["history","历史"]] as const));
const results=computed<(BrowserBookmarkOut|BrowserHistoryOut)[]>(()=>mode.value==="history"?history.value:
  books.value.filter(b=>(!folder.value||folder.value===b.folder)&&[b.title,b.url,b.folder].some(s=>s.toLowerCase().includes(query.value.trim().toLowerCase()))));
let ticket=0,disposed=false;
const off=library.subscribe(state=>{books.value=state.bookmarks;});
onBeforeUnmount(()=>{disposed=true;ticket++;off();});
function revise(item?:BrowserBookmarkOut){
  error.value=status.value="";
  edit.value=item?{id:item.id,url:item.url,title:item.title,folder:item.folder}:
    {url:isBrowserHttpUrl(props.url)?props.url:"",title:props.title,folder:folder.value};
}
if(props.editId)revise(books.value.find(b=>b.id===props.editId));
async function refresh(){
  const current=++ticket;
  loading.value=true;
  try{
    if(mode.value==="books")await library.getState().refreshBookmarks();
    else if(mode.value==="history"){
      const data=await api.listBrowserHistory(query.value.trim(),250);
      if(current===ticket)history.value=data.items;
    }else{
      const res=await vaultHost()?.browserVaultList?.();
      if(current===ticket){
        if(!res?.ok){vaultAvailable.value=false;error.value=res?.error||"当前宿主无法访问本机密码库";}
        else{vaultAvailable.value=res.available!==false;vault.value=res.items??[];neverOrigins.value=res.neverOrigins??[];}
      }
    }
  }catch{if(current===ticket)error.value="读取失败，请刷新重试。";}
  finally{if(current===ticket)loading.value=false;}
}
watch(mode,()=>{folder.value=query.value=error.value=status.value="";edit.value=undefined;vaultEdit.value=undefined;});
watch([mode,query],([tab,text],previous,cleanup)=>{
  ticket++;
  if((tab==="books"&&previous?.[0]==="books"||tab==="vault"&&previous?.[0]==="vault")&&!loading.value)return;
  const timer=window.setTimeout(()=>void refresh(),tab==="history"&&text?220:0);
  cleanup(()=>window.clearTimeout(timer));
},{immediate:true});
function openVaultForm(item?:VaultItem){
  error.value=status.value="";
  vaultEdit.value=item
    ?{id:item.id,url:item.url||item.origin,username:item.username,password:"",label:item.label??""}
    :{url:isBrowserHttpUrl(props.url)?props.url:"",username:"",password:"",label:""};
}
function generatePassword(){
  if(!vaultEdit.value)return;
  const chars="ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-";
  const arr=new Uint32Array(18);
  crypto.getRandomValues(arr);
  vaultEdit.value.password=Array.from(arr,v=>chars[v%chars.length]).join("");
}
function saveVault(){
  const row=vaultEdit.value;
  if(!row||!isBrowserHttpUrl(row.url.trim())||!row.username.trim()||(!row.id&&!row.password))return;
  void operate(async()=>{
    const res=await vaultHost()?.browserVaultSave?.({
      id:row.id,url:row.url.trim(),username:row.username.trim(),
      password:row.password||undefined,label:row.label.trim()||undefined,
    });
    if(!res?.ok)throw Error(res?.error||"保存凭据失败");
    vaultEdit.value=undefined;
    status.value="已安全保存到本机钥匙串";
    await refresh();
  });
}
function copyVaultPassword(item:VaultItem){
  void confirmDialog({
    title:"复制密码到系统剪贴板",
    message:`确认复制 ${item.origin} 的账号「${item.username}」密码？`,
    confirmText:"复制密码",
    onConfirm:()=>operate(async()=>{
      const res=await vaultHost()?.browserVaultCopyPassword?.(item.id);
      if(!res?.ok)throw Error(res?.error||"复制失败");
      status.value="已复制密码到剪贴板";
    }),
  });
}
function removeVaultItem(item:VaultItem){
  void confirmDialog({
    title:"删除保存的账号",
    message:`确定从此设备永久删除「${item.username}」（${item.origin}）的登录凭据？`,
    danger:true,confirmText:"删除",
    onConfirm:()=>operate(async()=>{
      const res=await vaultHost()?.browserVaultDelete?.(item.id);
      if(!res?.ok)throw Error(res?.error||"删除失败");
      await refresh();
    }),
  });
}
function restoreNeverOrigin(origin:string){
  void operate(async()=>{
    const res=await vaultHost()?.browserVaultSetNever?.(origin,false);
    if(!res?.ok)throw Error(res?.error||"无法恢复提醒");
    await refresh();
  });
}
async function operate(action:()=>Promise<void>){
  if(busy.value||disposed)return;
  error.value=status.value="";
  busy.value=true;
  try{await action();}
  catch(e){error.value=e instanceof Error&&e.message==="format"?"请选择包含有效网页地址的书签 JSON 文件，最多 2000 条。":(e instanceof Error&&e.message.trim()?e.message.trim():"未能完成操作，请刷新核对后重试。");}
  finally{busy.value=false;}
}
function save(){
  const row=edit.value;
  if(!row||!isBrowserHttpUrl(row.url.trim()))return;
  const data={url:row.url.trim(),title:row.title.trim(),folder:row.folder.trim()};
  void operate(async()=>{
    const result=row.id?await api.updateBrowserBookmark(row.id,data):await api.saveBrowserBookmark(data);
    if(!result.item?.id||(row.id&&row.id!==result.item.id))throw Error();
    edit.value=undefined;
    folder.value="";
    await refresh();
  });
}
function pin(row:BrowserBookmarkOut){
  void operate(async()=>{
    const order=row.sort_order<0?0:Math.max(-2147483648,books.value.reduce((first,b)=>Math.min(first,b.sort_order),0)-1);
    const {item}=await api.updateBrowserBookmark(row.id,{sort_order:order});
    if(item?.sort_order!==order)throw Error();
    await refresh();
  });
}
function remove(row:BrowserBookmarkOut|BrowserHistoryOut){
  const book="folder" in row;
  void confirmDialog({title:book?"删除书签？":"删除浏览记录？",message:row.title||row.url,danger:true,confirmText:"删除",
    onConfirm:()=>operate(async()=>{
      const result=book?await api.deleteBrowserBookmark(row.id):await api.deleteBrowserHistoryItem(row.id);
      if(!result.ok)throw Error();
      if(book&&edit.value?.id===row.id)edit.value=undefined;
      if(!book)await library.getState().refreshHistory();
      await refresh();
      if(!folders.value.includes(folder.value))folder.value="";
    })});
}
function clearHistory(days?:number){
  void confirmDialog({title:days?"清理最近一天的历史":"清空全部浏览历史",message:days?"删除最近 24 小时的浏览记录？":"确认删除所有会话共享的浏览记录？此操作不可撤销。",
    danger:true,confirmText:"确认清理",onConfirm:()=>operate(async()=>{
      const result=await api.clearBrowserHistory(days);
      if(!result.ok)throw Error();
      status.value="已删除 "+result.deleted+" 条记录";
      await library.getState().refreshHistory();
      await refresh();
    })});
}
function download(){
  void operate(async()=>{
    const data=await api.exportBrowserBookmarks();
    if(disposed||!Array.isArray(data.items))return;
    const href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
    const link=document.createElement("a");
    link.href=href;link.download="ChatCoder-bookmarks.json";
    try{link.click();}finally{window.setTimeout(()=>URL.revokeObjectURL(href),1000);}
  });
}
function upload(){
  const source=file.value?.files?.[0];
  if(!source||!file.value)return;
  file.value.value="";
  void operate(async()=>{
    if(source.size>8*1024*1024)throw Error("format");
    const text=await source.text();
    let data;
    try{data=JSON.parse(text.replace(/^\uFEFF/,""));}catch{throw Error("format");}
    const items=Array.isArray(data)?data:data?.items;
    if(!Array.isArray(items)||!items.length||items.length>2000||!items.every(r=>typeof r?.url==="string"&&isBrowserHttpUrl(r.url)))throw Error("format");
    if(disposed||!await confirmDialog({title:"导入书签",message:"导入 "+items.length+" 条书签？已存在的书签不会被覆盖。",confirmText:"导入"})||disposed)return;
    const result=await api.importBrowserBookmarks(items);
    if(!Number.isSafeInteger(result.imported))throw Error();
    status.value="已导入 "+result.imported+" 条书签";
    await refresh();
  });
}
</script>

<template>
  <NModal :show="true" preset="card" :title="mode==='books'?'书签管理':mode==='vault'?'密码库':'浏览历史'" class="bp-manager-dialog"
    :style="{width:'min(760px,94vw)'}" :mask-closable="!busy" :close-on-esc="!busy" :closable="!busy" @update:show="v=>!v&&emit('close')">
    <div class="bp-manager">
      <div class="bp-manager-nav">
        <GeneralChoice label="管理模块切换" :current="mode" :values="moduleTabs" @change="v=>{if(!busy)mode=v}"/>
        <div class="bp-manager-nav-end">
          <template v-if="mode==='books'">
            <input ref="file" hidden type="file" accept=".json,application/json" @change="upload"/>
            <button class="btn btn-sm btn-ghost" :disabled="busy" @click="file?.click()">导入</button>
            <button class="btn btn-sm btn-ghost" :disabled="busy" @click="download">导出</button>
            <button class="btn btn-sm btn-primary" :disabled="busy" @click="revise()"><Glyph :path="GLYPHS.plus" :size="14"/>新建书签</button>
          </template>
          <button v-else-if="mode==='vault'" class="btn btn-sm btn-primary" :disabled="busy||!vaultAvailable" @click="openVaultForm()"><Glyph :path="GLYPHS.plus" :size="14"/>添加账号</button>
          <NDropdown v-else trigger="click" :options="[{key:'day',label:'清理最近一天'},{key:'all',label:'清空全部浏览历史'}]" @select="v=>clearHistory(v==='day'?1:undefined)">
            <button class="btn btn-sm btn-ghost" :disabled="busy">更多</button>
          </NDropdown>
          <button class="btn btn-sm btn-ghost" :disabled="busy" @click="error='';refresh()">刷新</button>
        </div>
      </div>
      <NInput v-model:value="query" clearable :placeholder="mode==='books'?'搜索书签名称、网址或文件夹':mode==='vault'?'搜索站点、账号或备注':'搜索浏览历史'">
        <template #prefix><Glyph :path="GLYPHS.search" :size="15"/></template>
      </NInput>
      <div v-if="mode==='books'&&folders.length" class="bp-manager-folders">
        <button v-for="f in ['',...folders]" :key="f" class="btn btn-xs" :class="folder===f?'btn-subtle':'btn-ghost'" :aria-pressed="folder===f" @click="folder=f">{{f||'全部'}}</button>
      </div>
      <NCollapseTransition :show="!!edit">
        <form class="bp-manager-form" @submit.prevent="save">
          <template v-if="edit">
            <strong class="bp-manager-form-title">{{edit.id?'编辑书签':'新建书签'}}</strong>
            <NInput v-model:value="edit.title" placeholder="名称" :disabled="busy"/>
            <NInput v-model:value="edit.url" placeholder="https://" :disabled="busy"/>
            <NInput v-model:value="edit.folder" placeholder="文件夹（可选）" :disabled="busy"/>
            <div class="bp-manager-form-actions">
              <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="edit=undefined">取消</button>
              <button type="submit" class="btn btn-sm btn-primary" :disabled="busy||!isBrowserHttpUrl(edit.url.trim())">保存</button>
            </div>
          </template>
        </form>
      </NCollapseTransition>
      <NCollapseTransition :show="mode==='vault'&&!!vaultEdit">
        <form class="bp-manager-form" @submit.prevent="saveVault">
          <template v-if="vaultEdit">
            <strong class="bp-manager-form-title">{{vaultEdit.id?'更新账号凭据':'添加账号凭据'}}</strong>
            <NInput v-model:value="vaultEdit.url" placeholder="网站地址（如 https://github.com）" :disabled="busy||!!vaultEdit.id"/>
            <NInput v-model:value="vaultEdit.username" placeholder="用户名或邮箱" :disabled="busy"/>
            <NInput v-model:value="vaultEdit.password" type="password" show-password-on="click" :placeholder="vaultEdit.id?'输入新密码以更新（留空不修改）':'密码'" :disabled="busy"/>
            <NInput v-model:value="vaultEdit.label" placeholder="备注（选填）" :disabled="busy"/>
            <div class="bp-manager-form-actions">
              <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="generatePassword">生成随机密码</button>
              <button type="button" class="btn btn-sm btn-ghost" :disabled="busy" @click="vaultEdit=undefined">取消</button>
              <button type="submit" class="btn btn-sm btn-primary" :disabled="busy||!isBrowserHttpUrl(vaultEdit.url.trim())||!vaultEdit.username.trim()||(!vaultEdit.id&&!vaultEdit.password)">保存</button>
            </div>
          </template>
        </form>
      </NCollapseTransition>
      <div v-if="mode==='vault'&&!vaultAvailable&&!loading&&!error" role="status" class="resource-notice">当前系统加密服务不可用，无法读写密码库</div>
      <div v-if="error" role="alert" class="resource-notice">{{error}}</div>
      <div v-if="status" role="status" class="bp-manager-status">{{status}}</div>
      <template v-if="mode==='vault'">
        <div class="bp-manager-card">
          <div v-if="!visibleVault.length" class="bp-manager-empty">{{loading?'正在读取…':query?'没有匹配的账号':'暂无已保存账号，可点击右上角「添加账号」安全保存'}}</div>
          <div v-else class="bp-manager-list">
            <div v-for="item in visibleVault" :key="item.id" class="bp-manager-row">
              <span class="bp-manager-ico"><Glyph :path="GLYPHS.lock" :size="14"/></span>
              <span class="bp-manager-entry">
                <strong>{{item.username}}<span v-if="item.label" class="bp-manager-tag"> · {{item.label}}</span></strong>
                <small>{{item.origin}}</small>
              </span>
              <div class="bp-manager-row-actions">
                <button type="button" class="btn btn-xs btn-ghost" :disabled="busy" @click="openVaultForm(item)">编辑</button>
                <NTooltip><template #trigger><button type="button" class="btn btn-xs btn-ghost btn-icon-only" :disabled="busy||!vaultAvailable" aria-label="复制密码" @click="copyVaultPassword(item)"><Glyph :path="GLYPHS.copy" :size="14"/></button></template>复制密码</NTooltip>
                <NTooltip><template #trigger><button type="button" class="btn btn-xs btn-ghost btn-icon-only" :disabled="busy" aria-label="删除账号" @click="removeVaultItem(item)"><Glyph :path="GLYPHS.delete" :size="14"/></button></template>删除账号</NTooltip>
              </div>
            </div>
          </div>
        </div>
        <div v-if="neverOrigins.length" class="bp-manager-card">
          <div class="bp-manager-subhead">已关闭保存提醒的站点</div>
          <div class="bp-manager-list">
            <div v-for="origin in neverOrigins" :key="origin" class="bp-manager-row">
              <span class="bp-manager-ico"><Glyph :path="GLYPHS.global" :size="14"/></span>
              <span class="bp-manager-entry"><strong>{{origin}}</strong><small>登录时不再提示保存密码</small></span>
              <button type="button" class="btn btn-xs btn-secondary" :disabled="busy" @click="restoreNeverOrigin(origin)">恢复提醒</button>
            </div>
          </div>
        </div>
      </template>
      <div v-else class="bp-manager-card">
        <div v-if="!results.length" class="bp-manager-empty">{{loading?'正在读取…':query?'没有匹配项':mode==='books'?'暂无书签':'暂无浏览记录'}}</div>
        <div v-else class="bp-manager-list">
          <div v-for="row in results" :key="mode+row.id" class="bp-manager-row">
            <button type="button" class="btn btn-ghost bp-manager-hit" :disabled="!isBrowserHttpUrl(row.url)" @click="emit('visit',row.url)">
              <span class="bp-manager-ico"><Glyph :path="mode==='books'?GLYPHS.star:GLYPHS.history"/></span>
              <span class="bp-manager-entry"><strong>{{row.title||row.url}}</strong><small>{{row.url}}</small></span>
            </button>
            <div class="bp-manager-row-actions">
              <template v-if="'folder' in row">
                <span v-if="row.folder" class="bp-manager-tag">{{row.folder}}</span>
                <button class="btn btn-xs btn-ghost" :disabled="busy" @click="pin(row)">{{row.sort_order<0?'取消置顶':'置顶'}}</button>
                <button class="btn btn-xs btn-ghost" :disabled="busy" @click="revise(row)">编辑</button>
              </template>
              <small v-else>{{row.visit_count}} 次</small>
              <NTooltip><template #trigger><button class="btn btn-xs btn-ghost btn-icon-only" :disabled="busy" aria-label="删除" @click="remove(row)"><Glyph :path="GLYPHS.delete" :size="14"/></button></template>删除</NTooltip>
            </div>
          </div>
        </div>
      </div>
    </div>
  </NModal>
</template>
<style scoped>
.bp-manager { max-height:72vh; overflow:auto; }
.bp-manager-nav,.bp-manager-nav-end,.bp-manager-folders,.bp-manager-row-actions { display:flex; align-items:center; gap:4px; }
.bp-manager-nav { flex-wrap:wrap; gap:8px; }
.bp-manager-hit.btn { height:auto; min-width:0; justify-content:flex-start; text-align:start; }
.bp-manager-tag { max-width:10em; overflow:hidden; text-overflow:ellipsis; }
@media (max-width:560px) { .bp-manager-row { flex-wrap:wrap; } .bp-manager-row-actions { margin-inline-start:auto; } }
</style>

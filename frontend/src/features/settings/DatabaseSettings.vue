<script setup lang="ts">
import { NButton,NCheckbox,NInput,NModal,NSwitch } from "naive-ui";
import { SettingChoice } from "../../design-support/namedSelect";
import { useDatabase,type DatabaseProps } from "../../native-desk/database";

const props=defineProps<DatabaseProps>();
const emit=defineEmits<{close:[]}>();
const {engines,features,choices,choose,project,engine,rows,draft,rowLimit,timeout,editor,pending,
  loading,error,message,busy,dirty,close,load,edit,saveConnection,savePolicy,toggle,remove,probe,revert}=useDatabase(props,emit);
const fields=[["name","连接名称"],["kind","类型"],["host","主机"],["port","端口"],
  ["database","数据库"],["username","用户名"],["password","密码"]] as const;
</script>

<template>
  <NModal :show="true" class="desk-db-modal" preset="card" style="width:min(640px,94vw)" title="数据库连接配置"
    :mask-closable="!pending" :close-on-esc="!pending" :closable="!pending" @update:show="v=>{if(!v)close()}">
    <div class="desk-form">
      <div class="desk-tools">
        <strong>数据库连接器</strong>
        <NSwitch aria-label="启用数据库连接器" :value="control.active" :disabled="busy" @update:value="control.toggle"/>
      </div>
      <p v-if="!choices.length" role="status">请先添加项目。</p>
      <SettingChoice v-else :config="{'aria-label':'所属项目',value:project,disabled:pending||control.busy,filterable:true,
        options:choices,onUpdateValue:choose}"/>
      <div v-if="error" role="alert" class="desk-tools">{{error}}
        <NButton v-if="!draft" size="small" @click="load">重试</NButton>
      </div>
      <p v-if="message" role="status">{{message}}</p>
      <p v-if="loading" role="status">正在读取连接…</p>
      <section v-else-if="editor" class="desk-form">
        <strong>{{editor.original?"编辑连接":"添加连接"}}</strong>
        <div class="desk-db-grid">
          <div v-for="[key,label] in fields" :key="key" class="desk-db-field">
            <span>{{label}}</span>
            <SettingChoice v-if="key==='kind'" :config="{value:editor.kind,options:engines,'aria-label':'数据库类型',
              disabled:busy,onUpdateValue:engine}"/>
            <NInput v-else v-model:value="editor[key]" :disabled="busy" :type="key==='password'?'password':'text'"
              :placeholder="key==='password'&&editor.original?'留空保留原密码':''"
              :input-props="{'aria-label':label,autocomplete:key==='password'?'new-password':'off',spellcheck:false}"/>
          </div>
        </div>
        <small v-if="editor.original?.has_password">更换地址、类型、数据库或用户时需要重新输入密码。</small>
        <div class="desk-tools">
          <NButton :disabled="busy" @click="editor=undefined;error=''">取消</NButton>
          <NButton type="primary" :disabled="busy" @click="saveConnection">保存连接</NButton>
        </div>
      </section>
      <template v-else-if="draft">
        <div v-for="item in rows" :key="item.id" class="desk-db-entry">
          <div><strong>{{item.name}}</strong><small>{{item.kind}} · {{item.host}}:{{item.port}}{{item.has_password?" · 已设密码":""}}</small></div>
          <div class="desk-tools">
            <NSwitch :value="item.is_active" :disabled="busy" :aria-label="item.name+' 启用'" @update:value="v=>toggle(item,v)"/>
            <NButton size="small" :disabled="busy" @click="probe(item)">测试连接</NButton>
            <NButton size="small" :disabled="busy" @click="edit(item)">编辑</NButton>
            <NButton size="small" quaternary type="error" :disabled="busy" @click="remove(item)">删除</NButton>
          </div>
        </div>
        <NButton :disabled="busy" @click="edit()">添加连接</NButton>
        <section class="desk-form" aria-label="AI 操作权限">
          <strong>AI 操作权限</strong>
          <NCheckbox v-for="[key,label] in features" :key="key" v-model:checked="draft[key]" :disabled="busy"
            @update:checked="message=error=''">{{label}}</NCheckbox>
          <div class="desk-db-grid">
            <div class="desk-db-field"><span>行数上限</span><NInput v-model:value="rowLimit" :disabled="busy" :input-props="{'aria-label':'行数上限'}"/></div>
            <div class="desk-db-field"><span>超时秒数</span><NInput v-model:value="timeout" :disabled="busy" :input-props="{'aria-label':'超时秒数'}"/></div>
          </div>
          <div class="desk-tools">
            <NButton :disabled="!dirty||busy" @click="revert">还原</NButton>
            <NButton type="primary" :disabled="!dirty||busy" @click="savePolicy">保存权限</NButton>
          </div>
        </section>
      </template>
    </div>
  </NModal>
</template>

<style scoped>
.desk-tools {display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.desk-form {line-height:1.55;overflow-wrap:anywhere;min-width:0}
</style>

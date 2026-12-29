# 显式指定新建的独立副本，A/B 共用一个进程、同一只读内存数据库和 SQL 缓存。
param(
    [Parameter(Mandatory=$true)][string]$Before,
    [Parameter(Mandatory=$true)][string]$Lane,
    [ValidateSet("workflow","memory","review","reviewedge","mention","session","store","batch","message","usage","usageedge","estimate")][string]$Kind="workflow",
    [switch]$Release
)
$ErrorActionPreference='Stop'
$Root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Source=Join-Path $Root 'server-rs'
$Baseline=[IO.File]::ReadAllText((Resolve-Path $Before).Path).Replace(([string][char]13+[char]10),[string][char]10)
$Utf8=[Text.UTF8Encoding]::new($false)
$Hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Utf8.GetBytes($Baseline)))
$References=@{
    reviewedge = @('392CA47A3E0F063B5B0F1FF3A6ECD4C72906767D7F4C0FD73DF2ACBC27A16C3D','reviews::card_tests')
    usageedge = @('8A654C8E72F061B569BFC012D9EC3C1F4077E28E301967EC707B7357A7E094C2','usage::edge_tests')
    estimate = @('52BB24656255BDF390FA18F5A4F59988FBECB5A1DB84FBFC43D2D92EF1E56077','messages::message_estimate::card_tests')
    usage = @('D9E2964F8504B6BB742D1E1D9BA0A6F706E4F2ED9FAA584FA5D4DDDED2CA38DB','usage::card_tests')
    message = @('7BD360F2FD76D112A0303C6D88D7375ADF8BCC889905492948BD31BC5A573096','messages::card_tests')
    batch = @('F27E89B0FE92A297458F6504518BFD8F2BFA72344A9BBE5C1912012862A64EF5','messages::batch::card_tests')
    workflow = @('7752DDF068D366805EDE197E6A329484EDB9FA32E74743E925FB8F28F12AB69B','workflows::card_tests')
    memory = @('D517DC1AA5EEA270B6E08D4B679D7B0F1FDDA65A9F689E68D52DCFBBE2E09D23','knowledge::card_tests')
    review = @('744C7E4E12F5D0747E539EC9C3FE304146C7364AE848C73A1777333E35C215E0','reviews::card_tests')
    mention = @('0735F5A1739DBD3BC334E6FFF5F52725782E7BF9ADAE7D447FA8361931975868','mentions::card_tests')
    session = @('872ABA584618CF622442D0F4D0C7CB97919B75A695800D43EEE21F340B8ACA36','sessions::card_tests')
    store = @('61ADF43AE8EDCBA8C1E8B23671A37DBA5B7188DA51FD787B5C31761E4E26EEBE','store::card_tests')
}
$Expected,$Filter=$References[$Kind]
if($Hash -ne $Expected){throw '不认可的旧面板源码'}
$Lane=[IO.Path]::GetFullPath($Lane)
if(Test-Path -LiteralPath $Lane){throw '目标应为新建的独立目录'}
$Parent=Get-Item -LiteralPath (Split-Path -Parent $Lane)
if((-not $Parent.PSIsContainer) -or ($Parent.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw '拒绝重定向父目录'}
New-Item -Type Directory -Path $Lane |Out-Null
foreach($sub in 'src','sql','assets','Cargo.toml','Cargo.lock','contracts.tsv'){
    $p=Join-Path $Source $sub
    $item=Get-Item -LiteralPath $p
    if($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw "拒绝链接 $sub"}
    if($item.PSIsContainer -and (Get-ChildItem -LiteralPath $p -Force -Recurse -Attributes ReparsePoint)){
        throw "拒绝链接目录 $sub"
    }
    Copy-Item -LiteralPath $p -Destination $Lane -Recurse
}
if($Kind -eq 'batch'){
    # 原 capture/encode 不变；仅增加直接调用私有结构的临时测试包装。
    $Baseline+=[Environment]::NewLine+'pub(super) fn bytes(c:&Connection,sid:i64)->Result<Vec<u8>> {Batch::capture(c,sid,None)?.encode(Some(Path::new("fixture")))}'
}
if($Kind -eq 'message'){
    # 仅基准副本排除本次没有测的全量历史子模块，保留页、搜索和大纲原实现不变。
    $Baseline=$Baseline.Replace('mod batch;', '').Replace('pub(crate) use batch::full;', '').Replace('#[path = "message_batch.rs"]', '')
}
if($Kind -eq 'estimate'){
    # 只在隔离基准副本中把当前父调用同一段路由分别绑定现/旧估算器。
    $parent=[IO.File]::ReadAllText((Join-Path $Lane 'src/messages.rs'))
    $start=$parent.IndexOf('fn usage(c:')
    $end=$parent.IndexOf('pub fn handle(')
    if($start -lt 0 -or $end -le $start){throw '估算器父调用不匹配'}
    $Baseline+=[Environment]::NewLine+'use crate::store::{Connection,OptionalExtension,Result,fail};'+[Environment]::NewLine+'pub(super) '+$parent.Substring($start,$end-$start)
}
if($Kind -eq 'store'){
    # 只取已校验旧实现中的原查询函数，避免重复编译整个连接池并引入第二套错误类型。
    $start=$Baseline.IndexOf('pub fn rows(c:')
    $end=$Baseline.IndexOf('pub fn single(')
    if($start -lt 0 -or $end -le $start){throw '投影函数旧版不匹配'}
    $Baseline='use crate::store::*; use rusqlite::{Params,types::ValueRef};'+[Environment]::NewLine+$Baseline.Substring($start,$end-$start)
}
if($Kind -eq 'mention'){
    # A/B 仅在临时基准共享同一进程一次性翻页密钥；两版本签名与验证函数完全不变。
    $start=$Baseline.IndexOf('fn signing_key()')
    $end=$Baseline.IndexOf('fn make(')
    if($start -lt 0 -or $end -le $start){throw '翻页夹具旧版不匹配'}
    $Baseline=$Baseline.Substring(0,$start)+'use super::super::signing_key;'+[Environment]::NewLine+$Baseline.Substring($end)
    $Baseline=$Baseline.Replace('use ring::{hmac, rand::SystemRandom};','use ring::hmac;').Replace('use std::{fmt::Write, sync::OnceLock};','use std::fmt::Write;')
}
if($Kind -eq 'reviewedge'){
    # 仅隔离基线去掉测试模块声明，否则引用追加后的同一测试文件会递归。
    $marker="#[cfg(test)]"+[char]10+'#[path = "review_card_tests.rs"]'+[char]10+"mod card_tests;"
    if(-not $Baseline.Contains($marker)){throw '未找到变更清单基线测试标记'}
    $Baseline=$Baseline.Replace($marker,'')
    $Kind='review'
}
if($Kind -eq 'review'){
    # 仅加本地测试包装，原文件的私有 collector 等实现不作修改。
    $Baseline+=[Environment]::NewLine+@'
pub(super) fn projection(c:&Connection,i:&Input)->Result {
    if i.route.ends_with("/diff"){detail(collect(c,i,true)?,i)}else{list(collect(c,i,false)?)}
}
'@
}
[IO.File]::WriteAllText((Join-Path $Lane "src/${Kind}_before.rs"),$Baseline,$Utf8)
$Extra=[IO.File]::ReadAllText((Join-Path $PSScriptRoot "backend-qa/native_${Kind}_abba.rs"))
[IO.File]::AppendAllText((Join-Path $Lane "src/${Kind}_card_tests.rs"),[Environment]::NewLine+$Extra,$Utf8)
$flags=@('test','--offline','--locked','-j','2')
if($Release){$flags+='--release'}
Push-Location $Lane
try{
    & cargo @flags $Filter -- --nocapture --test-threads=1
    if($LASTEXITCODE){throw '面板原生对照未通过'}
} finally {
    Pop-Location
}

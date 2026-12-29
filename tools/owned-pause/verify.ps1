$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path "$PSScriptRoot/../..").Path
$qa = Join-Path (Split-Path $repo) 'chatcoder-qa-1217'
$base = "$qa/backend-host-next/server-rs-09-44-integrate"
$hostFile = "$qa/front/native-owned-debug-0937-integrate/electron/native-owned-debug.cjs"
$list = "$repo/docs/refactor-handoffs/backend/175-integrated-source.sha256"
if ((Get-FileHash $list).Hash -ne '8bcb8519d0ea59e8df1aa46aaa0649604611caae754446961e9810c33a07ee5f') { throw '清单已变化' }
$items = Get-Content $list
if ($items.Count -ne 194) { throw '清单长度错误' }
foreach ($line in $items) {
    $hash,$file = $line -split '  '
    if ((Get-FileHash "$base/$file").Hash -ne $hash) { throw $file }
}
$native = Get-Content "$base/src/native_routes.rs" -Raw
$managed = Get-Content "$base/src/managed_debug_host.rs" -Raw
$missing = foreach ($row in Get-Content "$base/contracts.tsv") {
    $method,$route,$group = $row -split "`t"
    if ($route.StartsWith('/api/debug/') -and !$native.Contains('"'+$route+'"') -and !$managed.Contains('"'+$route+'"')) {
        "$method $route"
    }
}
$expected = Get-Content "$repo/docs/refactor-handoffs/pair-c-managed-debug.md" | ForEach-Object {
    if ($_ -match '^\|([a-z]+/[a-z]+)\|') { 'POST /api/debug/'+$Matches[1] }
}
if ($missing.Count -ne 16 -or (Compare-Object $expected $missing)) { throw '调试差额变化' }
$missing
if ((Get-FileHash $hostFile).Hash -ne '0b56ea5cfa6e9165021d83e206d39dda7240c9760b188c2cb4ed2d2ac2502155') { throw '宿主版本变化' }
$temp = Join-Path $env:TEMP ("owned-pause-"+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory "$temp/data" | Out-Null
Write-Output $temp
# plan-ownedpause-01 只在全新合成目录验证接点，绝不回写原宿主。
$source = Get-Content $hostFile -Raw -Encoding utf8
$source = $source.Replace('wc.debugger.attach("1.3");','wc.debugger.attach("1.3");ctx.reader=require("./owned-pause.cjs").bindPause(ctx,current,authority);')
$source = $source.Replace('ctx.closing=true;', 'ctx.reader?.dispose();ctx.closing=true;')
$source = $source.Replace('if(raw.op==="close"){', 'const sample=raw.op==="status"?await ctx.reader.read(raw):undefined; if(raw.op==="close"){')
$index = $source.LastIndexOf('return {handle:ctx.handle,report:report(ctx)};')
$source = $source.Insert($index,'if(sample && ctx.paused && ctx.pauseSeq===sample.pause) return {handle:ctx.handle,report:report(ctx),sample}; ')
$source | Set-Content "$temp/native-owned-debug.cjs" -Encoding utf8
Copy-Item "$PSScriptRoot/*.cjs" -Destination $temp
$proc = Start-Process -FilePath "$repo/node_modules/electron/dist/electron.exe" -ArgumentList '"./probe.cjs"','"--user-data-dir=./data"' -WorkingDirectory $temp -WindowStyle Hidden -PassThru -Wait -RedirectStandardError "$temp/err.log" -RedirectStandardOutput "$temp/out.log"
if (Test-Path "$temp/result.txt") { Get-Content "$temp/result.txt" }
if ($proc.ExitCode -ne 0 -or !(Test-Path "$temp/receipt.json")) { Get-Content "$temp/err.log"; throw '宿主验证失败' }
$ru = "$env:TEMP/chatcoder_rust_1216"
$env:CARGO_HOME="$ru/cargo"
$env:RUSTUP_HOME="$ru/rustup"
$env:CARGO_TARGET_DIR="$temp/target"
$env:PATH="$env:CARGO_HOME/bin;$env:PATH"
@"
[package]
name="owned-pause-proof"
version="0.0.0"
edition="2024"
[lib]
path="lib.rs"
[dependencies]
serde_json={version="=1.0.157",features=["preserve_order"]}
"@ | Set-Content "$temp/Cargo.toml" -Encoding utf8
Get-Content "$PSScriptRoot/owned_pause.rs","$PSScriptRoot/receipt_test.rs" -Encoding utf8 | Set-Content "$temp/lib.rs" -Encoding utf8
Copy-Item "$base/Cargo.lock" $temp
cargo test --offline --manifest-path "$temp/Cargo.toml" --lib -j 2 isolated_receipt
if ($LASTEXITCODE) { throw '回执校验失败' }



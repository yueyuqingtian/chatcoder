# plan-align23-1 在新进程中运行。只使用离线依赖和临时输出，记录互斥配置下的全部用例。
[CmdletBinding()]
param(
    [string] $ToolchainRoot,
    [string] $VcVars,
    [string] $BuildDirectory
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
if (-not $ToolchainRoot) { $ToolchainRoot = Join-Path $root 'tmp_kernel_1217/toolchain' }
if (-not $VcVars) { $VcVars = 'D:\aiTools\VS2022BuildTools\install\VC\Auxiliary\Build\vcvars64.bat' }
if (-not $BuildDirectory) { $BuildDirectory = Join-Path ([IO.Path]::GetTempPath()) ('chatcoder-align23-' + [Guid]::NewGuid().ToString('N')) }
if (Test-Path -LiteralPath $VcVars) {
    $env:VSCMD_SKIP_SENDTELEMETRY = '1'
    cmd.exe /d /s /c ('"' + $VcVars + '" >nul && set') | ForEach-Object {
        if ($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($Matches[1],$Matches[2],'Process') }
    }
    if ($LASTEXITCODE) { throw 'MSVC 初始化失败' }
}
$compiler = Join-Path $ToolchainRoot 'rustup/toolchains/1.100.1-x86_64-pc-windows-msvc/bin'
if (Test-Path -LiteralPath (Join-Path $compiler 'cargo.exe')) {
    $env:CARGO_HOME = Join-Path $ToolchainRoot 'cargo'
    $env:RUSTUP_HOME = Join-Path $ToolchainRoot 'rustup'
    $env:PATH = $compiler + ';' + $env:PATH
}
$env:CARGO_TARGET_DIR = [IO.Path]::GetFullPath($BuildDirectory)
$env:CARGO_NET_OFFLINE = 'true'
$env:CARGO_PROFILE_DEV_DEBUG = '0'
$env:CARGO_PROFILE_TEST_DEBUG = '0'
$env:CARGO_BUILD_JOBS = '4'
$env:PYTHONUTF8 = '1'
$env:CHATCODER_LOCAL_WORKFLOWS = '1'
$manifest = @('--manifest-path','server-rs/Cargo.toml','--locked','--offline','--workspace')
$failed = [System.Collections.Generic.List[string]]::new()
function Invoke-AlignmentGate([string] $Name, [scriptblock] $Check) {
    Write-Host "正在核验 $Name"
    & $Check
    if ($LASTEXITCODE -ne 0) { $failed.Add($Name) }
}
Write-Host "临时构建目录为 $env:CARGO_TARGET_DIR"
Invoke-AlignmentGate '老版类型' { npm --prefix client run typecheck }
Invoke-AlignmentGate '源码长度' { npm --prefix client run lint:size }
Invoke-AlignmentGate '设计规范' { npm --prefix client run lint:design }
Invoke-AlignmentGate '新版类型' { npm --prefix frontend run typecheck }
Invoke-AlignmentGate '新版前端回归' { npm --prefix frontend test }
Invoke-AlignmentGate '接口集合反例' { node --test tools/align23-contract.test.cjs }
Invoke-AlignmentGate '老版与当前工作树' { & server/.venv/Scripts/python.exe -B tools/align23-audit.py }
Invoke-AlignmentGate '默认特性编译' { cargo check @manifest }
Invoke-AlignmentGate '默认特性回归' { cargo test @manifest --no-fail-fast }
$env:CHATCODER_NATIVE_EXACT_STOP = '1'
Invoke-AlignmentGate '桌面整会话停止开启' {
    cargo test @manifest --all-features --no-fail-fast -- --skip default_disabled_subagent_runtime_keeps_legacy_registry
}
Remove-Item -LiteralPath Env:CHATCODER_NATIVE_EXACT_STOP
Invoke-AlignmentGate '桌面整会话停止关闭' {
    cargo test @manifest --all-features default_disabled_subagent_runtime_keeps_legacy_registry
}
cargo build @manifest --all-features
if ($LASTEXITCODE) { throw '本次编译失败，禁止复用旧程序生成验收结果' }
$binary = Join-Path $env:CARGO_TARGET_DIR 'debug/chatcoder-server-rs.exe'
$sha = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash
Invoke-AlignmentGate '当前程序注册集合' { node tools/align23-binary.cjs $binary $sha }
Invoke-AlignmentGate 'Python 实际建库及 Rust 迁移' { & server/.venv/Scripts/python.exe -B tools/align23-migration.py $binary }
Invoke-AlignmentGate '离线会话与 WebSocket 回执' { node tools/align23-replay.cjs $binary $sha }
if ($failed.Count) { throw ('以下门禁未通过，其他项已继续核验。' + ($failed -join '、')) }

# chatcoder 一键打包脚本(Windows；本地与 GitHub Actions 共用同一份)
# 产物目录取 package.json 的 build.directories.output（下文 $outDir），不再在脚本里写死。
# 用法:
#   powershell -ExecutionPolicy Bypass -File build-release.ps1            本地打包
#   powershell -ExecutionPolicy Bypass -File build-release.ps1 -Publish   本地打包并发布到 GitHub Releases（需 gh 已登录）
#   pwsh -File build-release.ps1 -CI                                      GitHub Actions：跳过「部署到本地运行目录」，发布由工作流负责
# 正式发布推荐走 tag：git tag v<version> && git push origin v<version>，由 .github/workflows/release.yml 自动打包发布。
param(
    [switch]$Publish,
    [switch]$CI,
    [switch]$DirectoryOnly
)
$ErrorActionPreference = 'Stop'
if ($DirectoryOnly -and ($Publish -or $CI)) { throw 'DirectoryOnly 仅供本地目录包，不能发布或作为 CI 安装包。' }
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$pkg = Get-Content "$root\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $pkg.version
$outDir = Join-Path $root $pkg.build.directories.output
# 目录包与正式安装包三件套分开，避免新 win-unpacked 和旧安装器混在一起。
if ($DirectoryOnly) { $outDir += "-dir" }
$exeName = "chatcoder-Setup-$version.exe"
Write-Host ("版本 v{0}，产物目录 {1}" -f $version, $outDir) -ForegroundColor Cyan

Write-Host "=== [1/6] 内置能力预检（桌面操控内核 / ripgrep / 厂商运行时）===" -ForegroundColor Cyan
# 桌面操控内核：用系统自带 csc.exe 编译到 tools/desktop-core/bin
& "$root\tools\desktop-core\build.ps1" -OutDir "$root\tools\desktop-core\bin"
# 增强搜索的 ripgrep（可选，不阻塞发布）
& "$root\server\prepare-ripgrep.ps1"
& node "$root\tools\cordis-runtime.cjs" --prepare
if ($LASTEXITCODE -ne 0) { throw "Cordis 厂商运行时准备失败" }

Write-Host "=== [2/6] 构建新版前端（纯 Vue 3 + 零 React 审计）===" -ForegroundColor Cyan
Push-Location "$root\frontend"
npm run build
if ($LASTEXITCODE -ne 0) { throw "Vue 前端构建失败" }
Pop-Location

Write-Host "=== [3/6] 构建 Rust 后端（release --locked）===" -ForegroundColor Cyan
$localTc = Join-Path $root "tmp_kernel_1217\toolchain"
if (-not (Get-Command cargo -ErrorAction SilentlyContinue) -and (Test-Path (Join-Path $localTc "cargo\bin\cargo.exe"))) {
    $env:RUSTUP_HOME = Join-Path $localTc "rustup"
    $env:CARGO_HOME = Join-Path $localTc "cargo"
    $env:CARGO_TARGET_DIR = Join-Path $localTc "target"
    $env:PATH = "$(Join-Path $localTc 'cargo\bin');$env:PATH"
}
$cargoTarget = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root "server-rs\target" }
$cargoArgs = @("build", "--manifest-path", "$root\server-rs\Cargo.toml", "--release", "--locked")
if (Test-Path (Join-Path $localTc "cargo\registry\cache")) {
    if (-not $CI) { $cargoArgs += "--offline" }
}
& cargo @cargoArgs
if ($LASTEXITCODE -ne 0) { throw "Rust 后端编译失败" }
$serverExe = Join-Path $cargoTarget "release\chatcoder-server-rs.exe"
if (-not (Test-Path $serverExe)) { throw "Rust 后端产物缺失: $serverExe" }
$serverExeItem = Get-Item $serverExe
Write-Host ("Rust 后端产物: {0} ({1:N1} MB, {2})" -f $serverExe, ($serverExeItem.Length/1MB), $serverExeItem.LastWriteTime) -ForegroundColor Yellow

$coreExe = "$root\tools\desktop-core\bin\desktop-core.exe"
if (-not (Test-Path $coreExe)) {
    throw "缺少桌面操控内核（$coreExe），用户端电脑操控将不可用"
}
Write-Host ("桌面操控内核: {0} ({1:N0} KB)" -f (Split-Path $coreExe -Leaf), ((Get-Item $coreExe).Length/1KB)) -ForegroundColor Yellow

Write-Host "=== [4/6] 生成更新说明（CHANGELOG 当前版本区块）===" -ForegroundColor Cyan
# 更新说明与 CHANGELOG 同源：同一份文本既是 GitHub Release 正文，也由 electron-builder 写进 latest.yml 的
# releaseNotes——三条更新线路（自建源 / 镜像 / GitHub）的客户端都能直接看到「更新了什么」。
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$notesFile = Join-Path $outDir "release-notes.md"
$changelog = Get-Content "$root\CHANGELOG.md" -Raw -Encoding UTF8
$notesText = ""
if ($changelog -match "(?ms)^## v$([regex]::Escape($version))\s*\r?\n(.*?)(?=^## |\z)") {
    $notesText = $matches[1].Trim()
}
if (-not $notesText) {
    if ($CI -or $Publish) { throw "CHANGELOG.md 缺少 ## v$version 区块，发布前请先写好本版本的更新内容" }
    $notesText = "ChatCoder v$version"
    Write-Host "CHANGELOG.md 没有 v$version 区块，更新说明暂用版本号占位（本地打包不阻塞）" -ForegroundColor Yellow
}
[IO.File]::WriteAllText($notesFile, ($notesText -replace "`r`n", "`n"), (New-Object Text.UTF8Encoding $false))
Write-Host ("更新说明: {0}（{1} 字）" -f $notesFile, $notesText.Length) -ForegroundColor Yellow

Write-Host "=== [5/6] 打包纯 Vue + Rust 正式版桌面安装包（继承安装目录与自动更新通道）===" -ForegroundColor Cyan
$env:CHATCODER_NATIVE_EXE = $serverExe
$nativeArgs = @("--release", "--output-dir=$outDir", "--release-notes=$notesFile")
if ($DirectoryOnly) { $nativeArgs += "--dir-only" }
& node "$root\tools\build-native-installer.cjs" @nativeArgs
if ($LASTEXITCODE -ne 0) { throw "正式版桌面安装包打包失败" }

Write-Host "=== [6/6] 安装包自检 ===" -ForegroundColor Cyan
& node "$root\tools\verify-package.cjs" --release (Join-Path $outDir "win-unpacked")
if ($LASTEXITCODE -ne 0) { throw "安装包自检未通过" }
if ($DirectoryOnly) {
    Write-Host "仅目录包: $outDir\win-unpacked（正式版身份，不含 NSIS 或自动更新三件套）" -ForegroundColor Green
    return
}
$assets = @(
    (Join-Path $outDir $exeName),
    (Join-Path $outDir "$exeName.blockmap"),
    (Join-Path $outDir "latest.yml")
)
foreach ($a in $assets) {
    if (-not (Test-Path $a)) { throw "发布三件套缺失: $a" }
}
$ymlPath = Join-Path $outDir "latest.yml"
$yml = Get-Content $ymlPath -Raw -Encoding UTF8
if ($yml -notmatch "(?m)^version:\s*$([regex]::Escape($version))\s*$") { throw "latest.yml 的版本号与 package.json（$version）不一致" }
if ($yml -notmatch "(?m)^releaseNotes:") {
    # 兜底：electron-builder 没写入时自己追加块标量（顶层键，放在文件末尾即可）
    $lines = ($notesText -replace "`r`n", "`n").Split("`n") | ForEach-Object { ("  " + $_).TrimEnd() }
    $block = "releaseNotes: |`n" + ($lines -join "`n")
    [IO.File]::WriteAllText($ymlPath, ($yml.TrimEnd() + "`n" + $block + "`n"), (New-Object Text.UTF8Encoding $false))
    Write-Host "latest.yml 未带更新说明，已补写 releaseNotes" -ForegroundColor Yellow
}
foreach ($a in $assets) {
    Write-Host ("产物: {0} ({1:N1} MB)" -f (Split-Path $a -Leaf), ((Get-Item $a).Length/1MB)) -ForegroundColor Yellow
}

# ── 本地发布到 GitHub Releases（自动更新源：latest.yml + exe + blockmap）──
# 正式发布推荐推送 tag 交给 GitHub Actions；此处保留本地发布能力，便于 Actions 不可用时兜底。
if ($Publish) {
    $tag = "v$version"
    Write-Host "=== 发布 $tag 到 GitHub Releases ===" -ForegroundColor Cyan
    # 先建草稿、传完三件套再公开：公开的瞬间资产就是齐的，
    # 自建源的定时同步不会抓到「有 release 没安装包」的半成品。
    # Never promote a prerelease tag to the stable mirror.
    $isPrerelease = ($version -split '\+', 2)[0].Contains('-')
    if ($isPrerelease) {
        gh release create $tag @assets --title $tag --notes-file $notesFile --draft --prerelease
    } else {
        gh release create $tag @assets --title $tag --notes-file $notesFile --draft
    }
    if ($LASTEXITCODE -ne 0) { throw "gh release create 失败" }
    if ($isPrerelease) {
        gh release edit $tag --draft=false --prerelease
    } else {
        gh release edit $tag --draft=false --latest
    }
    if ($LASTEXITCODE -ne 0) { throw "gh release edit（公开草稿）失败" }
    Write-Host "发布完成: https://github.com/yueyuqingtian/chatcoder/releases/tag/$tag" -ForegroundColor Green

    if ($isPrerelease) { return } # This mirror serves stable releases only.

    # 自建更新源已改为服务器定时从 GitHub 拉取（tools/server-sync-updates.sh，见 docs/release.md），
    # 这里只是立即触发一次，省去最多 5 分钟的等待；失败不影响已完成的发布。
    Write-Host "=== 触发自建更新源同步（服务器直接从 GitHub 拉取）===" -ForegroundColor Cyan
    python "$root\tools\sync-updates.py" --version $version
    if ($LASTEXITCODE -ne 0) {
        Write-Host "立即同步失败：服务器的定时同步仍会在 5 分钟内从 GitHub 拉取新版本" -ForegroundColor Yellow
    } else {
        Write-Host "更新源就绪: https://service.guyueyu.asia/updates/latest.yml" -ForegroundColor Green
    }
}

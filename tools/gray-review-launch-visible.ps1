# Requires Windows PowerShell 5.1 or PowerShell 7 on Windows x64.
# Invoke manually with normal PowerShell policy. No path or scope argument.
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ExpectedNonce = '0862baead4744095937b43f5754354ab'
$PackageSha = 'f365cb6d0f703f7f4f3079b649e429af50ff35232fc3032e1def289674539621'
$EngineSha = '1a509a3d926bdeaa612ddd72048c1e40fad3c94ce7a5a5c47651ba5a7db9e360'
$GuiSha = 'bd14928e0728366fd3f41499cb398ff3f4304dab259a3e605077899a6f8c748e'
$RuntimeSha = 'd7b62ac99cfc320d961738993508c5a46653d582a917803115c44aa6995fe10f'
$HostSha = '3091622a849bfe12680e9fa4d7b5a93b8164957f5a24561db4d155d7c3c15114'
$PreloadSha = '8683f7d71bafdb1cd7568afa014a2827dbfea10a27b5ad6469f3ef9bce06e6e9'
$CapsuleSha = '68053ec19c66ed9bff0e49a8008f6360691d6408837e0828a68aa618c207eb1d'
$SqliteSha = '3b9d9203957a42c37b50b193381fb3bb9435bb0af0fb842b4aa8e2bdea83cbf5'
$SourceSha = 'ec7ce399c1f9e586f56c4ea12ff7e183de5fdbc6f0e9a14e588773e5658b9afd'
$TreeSha = '5898043e476a9263f6dfa74e9ea59fe17fb2438013e4dde3dbe5855f65fb7806'
$LeaseSchema = 'chatcoder-gray-review-synthetic-engine-lease-v1'
$Utf8 = [Text.UTF8Encoding]::new($false,$true)
$Ascii = [Text.Encoding]::ASCII
$Stock = [Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
$Pinned = [Collections.Generic.List[IO.FileStream]]::new()

function Need([bool]$condition) {
    if (!$condition) { throw [InvalidOperationException]::new('Gray Review guard declined.') }
}
function Ordinary([string]$path,[bool]$directory) {
    Need ($path -match '^[A-Za-z]:\\' -and [IO.Path]::GetFullPath($path) -ieq $path)
    $first=$true
    for ($at=$path; $at; $at=[IO.Path]::GetDirectoryName($at)) {
        $item=Microsoft.PowerShell.Management\Get-Item -LiteralPath $at -Force
        Need (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0 -and $item.FullName -ieq $at)
        if ($first) { Need ([bool]$item.PSIsContainer -eq $directory) }
        else { Need ([bool]$item.PSIsContainer) }
        $first=$false
    }
}
function PrivateAcl([string]$path,[bool]$isRoot) {
    $acl=Microsoft.PowerShell.Security\Get-Acl -LiteralPath $path
    $sidType=[Security.Principal.SecurityIdentifier]
    $rules=@($acl.GetAccessRules($true,$true,$sidType))
    Need ($acl.GetOwner($sidType).Value -ceq $self -and (!$isRoot -or $acl.AreAccessRulesProtected))
    Need ($rules.Count -eq 2 -and @($rules | Where-Object {$_.IdentityReference.Value -ceq $self}).Count -eq 1 -and
        @($rules | Where-Object {$_.IdentityReference.Value -ceq 'S-1-5-18'}).Count -eq 1)
    $full=[Security.AccessControl.FileSystemRights]::FullControl
    $inherit=[Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    foreach ($r in $rules) {
        Need ($r.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and ($r.FileSystemRights -band $full) -eq $full)
        if ($isRoot) { Need (!$r.IsInherited -and $r.InheritanceFlags -eq $inherit -and $r.PropagationFlags -eq 'None') }
    }
}
function HashBytes([byte[]]$bytes) {
    $h=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($h.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() }
    finally { $h.Dispose() }
}
function HashFile([string]$file) {
    return (Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Pin([string]$file,[string]$want) {
    Ordinary $file $false
    PrivateAcl $file $false
    $handle=[IO.File]::Open($file,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    try {
        $actual=(Microsoft.PowerShell.Utility\Get-FileHash -InputStream $handle -Algorithm SHA256).Hash.ToLowerInvariant()
        Need ($actual -ceq $want)
        $Pinned.Add($handle)
    } catch { $handle.Dispose(); throw }
}
function JSONFile([string]$file,[int]$limit) {
    Ordinary $file $false
    PrivateAcl $file $false
    $handle=[IO.File]::Open($file,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    try {
        Need ($handle.Length -gt 0 -and $handle.Length -le $limit)
        $reading=[IO.StreamReader]::new($handle,$Utf8,$false,1024,$true)
        try { $obj=Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $reading.ReadToEnd() }
        finally { $reading.Dispose() }
        $Pinned.Add($handle)
        return $obj
    } catch { $handle.Dispose(); throw }
}
function FileNames([string]$directory) {
    [string[]]$names=@([IO.Directory]::EnumerateFileSystemEntries($directory) | ForEach-Object { [IO.Path]::GetFileName($_) })
    [Array]::Sort($names,[StringComparer]::Ordinal)
    return $names
}
function RuntimeTree([string]$directory,[int]$depth) {
    Need ($depth -le 3)
    foreach ($item in Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $directory -Force) {
        Need (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0)
        $relative=$item.FullName.Substring($unpacked.Length+1).Replace('\','/')
        if ($depth -eq 0 -and $relative -ceq 'resources') { Need $item.PSIsContainer; continue }
        if ($item.PSIsContainer) { RuntimeTree $item.FullName ($depth+1); continue }
        if ($relative -ceq 'ChatCoder Gray Review.exe') { $relative='electron.exe' }
        Need ($relative -cmatch '^[A-Za-z0-9_./-]+$' -and $Stock.Count -lt 72)
        $Stock.Add($relative,(HashFile $item.FullName))
    }
}
function StartOwned([string]$image,[string]$arguments,[string]$work,[bool]$engine) {
    $p=[Diagnostics.Process]::new()
    $s=[Diagnostics.ProcessStartInfo]::new()
    $s.FileName=$image
    $s.Arguments=$arguments
    $s.WorkingDirectory=$work
    $s.UseShellExecute=$false
    $s.RedirectStandardInput=$true
    $s.RedirectStandardOutput=$true
    $s.RedirectStandardError=$true
    $s.CreateNoWindow=$engine
    if ($engine) { $s.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden }
    $s.EnvironmentVariables.Clear()
    $s.EnvironmentVariables['SystemRoot']=$systemRoot
    $s.EnvironmentVariables['WINDIR']=$systemRoot
    $s.EnvironmentVariables['LOCALAPPDATA']=$local
    $s.EnvironmentVariables['PATH']=[IO.Path]::Combine($systemRoot,'System32')
    foreach ($name in @('TEMP','TMP')) {$s.EnvironmentVariables[$name]=Join-Path $root 'ui-temp'}
    foreach ($name in @('HOME','USERPROFILE')) {$s.EnvironmentVariables[$name]=Join-Path $root 'ui-home'}
    $s.EnvironmentVariables['APPDATA']=Join-Path $root 'ui-roaming'
    if ($engine) { $s.EnvironmentVariables['CHATCODER_GRAY_REVIEW_TOKEN']=$token }
    $p.StartInfo=$s
    try {
        Need ($p.Start())
        # Keep this .NET process object's own OS handle. Never look up a PID to kill.
        Need ($p.Handle -ne [IntPtr]::Zero)
        return $p
    } catch {
        try { if (!$p.HasExited) { $p.Kill(); [void]$p.WaitForExit(2500) } } catch {}
        $p.Dispose(); throw
    }
}
function ReadLine([Threading.Tasks.Task[string]]$task,[int]$ms) {
    Need ($task.Wait($ms) -and $task.Status -eq [Threading.Tasks.TaskStatus]::RanToCompletion)
    $text=$task.Result
    Need ($text -and $text.Length -le 8192)
    return $text
}
function Record([string]$line) {
    return Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $line
}
function CheckOpened([Diagnostics.Process]$p,[string]$image) {
    Need (!$p.HasExited -and $p.MainModule.FileName -ieq $image)
}
function RequireOwnedPort([int]$pidValue,[int]$portValue) {
    for ($i=0; $i -lt 12; $i++) {
        $found=@(NetTCPIP\Get-NetTCPConnection -State Listen -OwningProcess $pidValue -ErrorAction SilentlyContinue)
        if ($found.Count -gt 0) {
            Need ($found.Count -eq 1 -and $found[0].OwningProcess -eq $pidValue -and
                $found[0].LocalAddress -ceq '127.0.0.1' -and $found[0].LocalPort -eq $portValue)
            return
        }
        Start-Sleep -Milliseconds 75
    }
    throw [InvalidOperationException]::new('Rust listener ownership not observed.')
}
function PortClosed([int]$portValue) {
    $network=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
    for ($i=0; $i -lt 15; $i++) {
        if (@($network.GetActiveTcpListeners() | Where-Object { $_.Port -eq $portValue }).Count -eq 0) { return $true }
        Start-Sleep -Milliseconds 80
    }
    return $false
}
function StopOwned($process) {
    if ($null -eq $process) { return }
    try { if (!$process.HasExited) { $process.Kill(); [void]$process.WaitForExit(3000) } } catch {}
}
function ClearLease {
    if (!$wroteLease) { return }
    Ordinary $lease $false
    PrivateAcl $lease $false
    Need ((HashFile $lease) -ceq $leaseDigest)
    [IO.File]::Delete($lease)
}

$stage='preflight'
$problem=$null
$rust=$null
$gui=$null
$wroteLease=$false
$removalHealthy=$true
$leaseDigest=$null
$token=$null
try {
    Need ($args.Count -eq 0 -and [Environment]::OSVersion.Platform -eq 'Win32NT' -and [Environment]::Is64BitProcess)
    $self=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Need ($self -ne 'S-1-5-18')
    $local=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $systemRoot=[IO.Path]::GetDirectoryName([Environment]::SystemDirectory)
    $temp=Join-Path $local 'Temp'
    $root=$PSScriptRoot
    $name=[IO.Path]::GetFileName($root)
    Need ([IO.Path]::GetDirectoryName($root) -ieq $temp -and $name -ceq ('ChatCoder-Gray-Review-'+$ExpectedNonce))
    $nonce=$ExpectedNonce
    Ordinary $temp $true
    Ordinary $root $true
    Ordinary $systemRoot $true
    Ordinary $PSCommandPath $false
    Need ($PSCommandPath -ieq (Join-Path $root 'gray-review-launch-visible.ps1'))
    PrivateAcl $root $true
    PrivateAcl $PSCommandPath $false
    $rootNames=FileNames $root
    foreach ($n in @('synthetic-engine-lease.json','hidden-synthetic-launch-used','hidden-launch.key')) {
        Need ($rootNames -inotcontains $n)
    }
    $lease=Join-Path $root 'synthetic-engine-lease.json'
    $cap=Join-Path $root 'capsule'
    $unpacked=Join-Path $root 'bundle\win-unpacked'
    $res=Join-Path $unpacked 'resources'
    $appDir=Join-Path $res 'app'
    $engineDir=Join-Path $res 'gray-engine'
    $front=Join-Path $res 'frontend'
    $guiImage=Join-Path $unpacked 'ChatCoder Gray Review.exe'
    $rustImage=Join-Path $engineDir 'chatcoder-gray-review.exe'
    foreach ($d in @($cap,$unpacked,$res,$appDir,$engineDir,$front)) { Ordinary $d $true; PrivateAcl $d $false }
    foreach ($n in @('ui-home','ui-roaming','ui-temp','ui-userdata','ui-session','ui-logs','ui-crash')) {
        $p=Join-Path $root $n
        Ordinary $p $true
        PrivateAcl $p $false
    }
    Need (((FileNames $cap) -join '|') -ceq 'review-manifest.json|review.sqlite3')
    Need (((FileNames $res) -join '|') -ceq 'app|frontend|gray-engine')
    Need (((FileNames $engineDir) -join '|') -ceq 'chatcoder-gray-review.exe')
    Need (((FileNames $appDir) -join '|') -ceq 'gray-assets.json|native-gray-review-preload.cjs|native-gray-review.cjs|package.json')
    $contained=Join-Path $cap 'review-manifest.json'
    $db=Join-Path $cap 'review.sqlite3'
    Pin $guiImage $GuiSha
    Pin $rustImage $EngineSha
    Pin $contained $CapsuleSha
    Pin $db $SqliteSha
    Pin (Join-Path $appDir 'native-gray-review.cjs') $HostSha
    Pin (Join-Path $appDir 'native-gray-review-preload.cjs') $PreloadSha
    $proofPath=Join-Path $root 'gray-review-package.json'
    Pin $proofPath $PackageSha
    $m=JSONFile $proofPath 32768
    Need ($m.schema -ceq 'chatcoder-gray-review-pack-v1' -and $m.scope -ceq 'synthetic' -and $m.noInstallation -eq $true -and
        $m.appExe -ieq $guiImage -and $m.appExecutable.sha256 -ceq $GuiSha -and $m.engine.sha256 -ceq $EngineSha -and
        $m.hosts.'native-gray-review.cjs' -ceq $HostSha -and $m.hosts.'native-gray-review-preload.cjs' -ceq $PreloadSha -and
        $m.capsuleManifestSha256 -ceq $CapsuleSha -and $m.assets.count -eq 601 -and
        $m.assets.source -ceq $SourceSha -and $m.assets.tree -ceq $TreeSha)
    $capsule=JSONFile $contained 4096
    Need ($capsule.schema -ceq 'chatcoder-gray-review-capsule-v1' -and $capsule.source_kind -ceq 'synthetic' -and
        $capsule.project_id -eq 11 -and $capsule.sqlite_sha256 -ceq $SqliteSha -and
        $capsule.sqlite_bytes -eq (Get-Item -LiteralPath $db).Length)
    $config=JSONFile (Join-Path $appDir 'package.json') 8192
    $meta=$config.chatcoderGrayReview
    Need ($config.name -ceq 'chatcoder-gray-review' -and $config.main -ceq 'native-gray-review.cjs' -and
        $meta.schema -ceq 'chatcoder-gray-review-host-v1' -and $meta.scope -ceq 'synthetic' -and
        $meta.fixtureId -ceq 'dec22-gray-review-fixture-v1' -and $meta.engineSha256 -ceq $EngineSha -and
        $meta.capsuleManifestSha256 -ceq $CapsuleSha -and $meta.sqliteSha256 -ceq $SqliteSha -and
        $meta.frontendSourceSha256 -ceq $SourceSha -and $meta.assetTreeSha256 -ceq $TreeSha)
    RuntimeTree $unpacked 0
    $ordered=[Text.StringBuilder]::new()
    foreach ($pair in $Stock.GetEnumerator()) { [void]$ordered.Append($pair.Key).Append([char]0).Append($pair.Value).Append([char]10) }
    Need ($Stock.Count -eq 72 -and (HashBytes ($Utf8.GetBytes($ordered.ToString()))) -ceq $RuntimeSha)

    $stage='rust_start_and_owned_loopback'
    $rand=[Security.Cryptography.RandomNumberGenerator]::Create()
    $entropy=[byte[]]::new(32)
    try { $rand.GetBytes($entropy); $token=[BitConverter]::ToString($entropy).Replace('-','').ToLowerInvariant() }
    finally { [Array]::Clear($entropy,0,$entropy.Length); $rand.Dispose() }
    $rust=StartOwned $rustImage '--chatcoder-gray-review-v1' $engineDir $true
    $rustStderr=$rust.StandardError.ReadToEndAsync()
    $r=Record (ReadLine ($rust.StandardOutput.ReadLineAsync()) 12000)
    $enginePid=$rust.Id
    Need ($r.event -ceq 'ready' -and $r.engine -ceq 'gray-review' -and $r.scope -ceq 'synthetic' -and
        $r.read_only -eq $true -and $r.pid -eq $enginePid -and $r.port -is [ValueType] -and
        [int]$r.port -eq $r.port -and $r.port -ge 1 -and $r.port -le 65535)
    $port=[int]$r.port
    CheckOpened $rust $rustImage
    RequireOwnedPort $enginePid $port

    $stage='lease_create_new'
    PrivateAcl $root $true
    $issued=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $leaseText=[ordered]@{
        schema=$LeaseSchema; root_nonce=$nonce; capsule_manifest_sha256=$CapsuleSha; sqlite_sha256=$SqliteSha;
        engine_sha256=$EngineSha; engine_ready_pid=$enginePid; engine_loopback_port=$port; engine_token=$token;
        issued_unix_ms=$issued; expires_unix_ms=($issued+19000)
    } | Microsoft.PowerShell.Utility\ConvertTo-Json -Compress
    $leaseBytes=$Utf8.GetBytes($leaseText)
    $leaseDigest=HashBytes $leaseBytes
    $f=[IO.File]::Open($lease,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    $wroteLease=$true
    try { $f.Write($leaseBytes,0,$leaseBytes.Length); $f.Flush($true) }
    finally { $f.Dispose(); [Array]::Clear($leaseBytes,0,$leaseBytes.Length); $leaseText=$null; $token=$null }
    Ordinary $lease $false
    PrivateAcl $lease $false

    $stage='visible_gui_ready'
    $gui=StartOwned $guiImage '--chatcoder-gray-review-synthetic-supervised-v1' $unpacked $false
    $guiStderr=$gui.StandardError.ReadToEndAsync()
    $ui=Record (ReadLine ($gui.StandardOutput.ReadLineAsync()) 30000)
    CheckOpened $gui $guiImage
    CheckOpened $rust $rustImage
    Need ($ui.event -ceq 'gray-review-ready' -and $ui.source -ceq 'synthetic' -and $ui.readOnly -eq $true -and
        $ui.supervision -ceq 'external_synthetic' -and $ui.hidden -eq $false -and $ui.externalEnginePid -eq $enginePid -and
        $null -eq $ui.childPid -and $ui.engineSha256 -ceq $EngineSha -and $ui.frontendSourceSha256 -ceq $SourceSha -and
        $ui.ws -eq $false -and $ui.ui.url -ceq 'chatcoder-ui://workspace/index.html' -and $ui.ui.coldVue -eq $true -and
        ((@($ui.ui.projectIds) -join ',') -ceq '11') -and ((@($ui.ui.sessionIds | Sort-Object) -join ',') -ceq '31,32'))
    ClearLease
    $wroteLease=$false
    Write-Host 'Synthetic read-only review is ready. Close its window to stop the local review engine.'

    $stage='wait_for_user_to_close'
    $ending=$gui.StandardOutput.ReadLineAsync()
    while (!$ending.Wait(800)) { Need (!$gui.HasExited -and !$rust.HasExited) }
    $g=Record (ReadLine $ending 1)
    Need ($g.event -ceq 'gray-review-exit' -and $g.code -eq 0 -and $g.reason -ceq 'synthetic_supervised_visible_closed' -and
        $g.supervision -ceq 'external_synthetic' -and $g.externalEnginePid -eq $enginePid -and $null -eq $g.childPid)
    Need ($gui.WaitForExit(6000) -and $gui.ExitCode -eq 0)

    $stage='rust_same_process_shutdown'
    CheckOpened $rust $rustImage
    Need ($rust.Id -eq $enginePid)
    $stop=$Ascii.GetBytes("shutdown"+[char]10)
    $rust.StandardInput.BaseStream.Write($stop,0,$stop.Length)
    $rust.StandardInput.BaseStream.Flush()
    $rust.StandardInput.Close()
    $done=Record (ReadLine ($rust.StandardOutput.ReadLineAsync()) 8000)
    Need ($done.event -ceq 'stopped' -and $done.read_only -eq $true)
    Need ($rust.WaitForExit(4500) -and $rust.ExitCode -eq 0 -and (PortClosed $port))
    Write-Output ([ordered]@{result='synthetic_visible_closed';scope='synthetic';vueMounted=$true;
        guiPid=$gui.Id;enginePid=$enginePid;engineExit=0;loopbackPortClosed=$true;osEgressVerified=$false;
        realDataOpened=$false;historyUiAutomated=$false;modelEnabled=$false;toolsEnabled=$false} |
        Microsoft.PowerShell.Utility\ConvertTo-Json -Compress)
} catch {
    $problem=$stage
} finally {
    try { ClearLease } catch { $removalHealthy=$false }
    StopOwned $gui
    if ($null -ne $rust) {
        try { if (!$rust.HasExited) { $rust.StandardInput.Close(); [void]$rust.WaitForExit(2500) } } catch {}
    }
    StopOwned $rust
    if ($null -ne $gui) { $gui.Dispose() }
    if ($null -ne $rust) { $rust.Dispose() }
    foreach ($f in $Pinned) { $f.Dispose() }
}
if ($problem -or !$removalHealthy) {
    if (!$removalHealthy) { $problem='lease_cleanup' }
    [Console]::Error.WriteLine('Gray Review stopped without a pass at: '+$problem+'. Only synthetic review was authorized.')
    exit 1
}

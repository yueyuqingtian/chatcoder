# Fixed synthetic or expressly confirmed legacy cold-window backup. No path arguments.
param([switch]$Synthetic,[switch]$ProductionConfirmedColdWal)
$ErrorActionPreference='Stop'
if ($Synthetic.IsPresent -eq $ProductionConfirmedColdWal.IsPresent -or $args.Count) { throw 'Specify one exact arm; no source input' }
$repo='D:\myProject\chatcoder'
if ($PSScriptRoot -ne "$repo\tools") { throw 'Wrong exact supervisor root' }
$run=if($Synthetic){"$repo\.pack-chatcoder-gray-snapshot-synthetic-01"}else{'C:\Users\yueyuqingtian\AppData\Local\ChatCoder-Private-Gray-Snapshot-20261222-01'}
$py='D:\application\anaconda3\python.exe'
$code="$repo\tools\gray-review-snapshot.py"
$d=[IO.DriveInfo]::new('D')
if ($d.DriveType -ne [IO.DriveType]::Fixed -or $d.DriveFormat -ne 'NTFS') { throw 'Need local NTFS D:' }
foreach ($f in @($py,"$repo\tools",$repo,$code)) {
  $i=Get-Item -LiteralPath $f
  if ($i.Attributes -band [IO.FileAttributes]'ReparsePoint, Offline') { throw 'No redirected inputs' }
}
$anchors=@{}
$expect=[ordered]@{
  $py='F77193CF0405AB440C39324BDB2F8864596321C1DF888ADBBE357F3D760F4716'
  'D:\application\anaconda3\python313.dll'='1F93D5101C446FC5D4C4BBD90E602A6BC14F6843999EE946BAE3FAD3521BCC5D'
  'D:\application\anaconda3\DLLs\_sqlite3.pyd'='BDA97127C2735F6C9BA1519E0F4DB5F461AB12F37A73DE673450AC7FC3CB829F'
  'D:\application\anaconda3\Library\bin\sqlite3.dll'='5A909A46A5065EB0D3E88F038A3048BF63EE2815679E78B3461ECB67427F32B3'
  $code='60C3BD95D039213A02513D89C1EE164AD4360A6071303A60CEAF64E9242F111F'
}
try {
  foreach($f in $expect.Keys) {
    $i=Get-Item -LiteralPath $f
    if ($i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]'ReparsePoint, Offline')) { throw 'No redirected fixture tool inputs' }
    for ($dir=$i.Directory; $dir; $dir=$dir.Parent) {
      if ($dir.Attributes -band [IO.FileAttributes]'ReparsePoint, Offline') { throw 'No redirected fixture tool ancestors' }
    }
    $h=[IO.File]::Open($f,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $anchors.Add($f,$h)
    $hash=(Get-FileHash -InputStream $h -Algorithm SHA256).Hash
    if ($hash -ne $expect[$f]) { throw 'Unexpected synthetic tool bytes' }
    'pinned_synthetic_sha256='+$hash+' '+$i.Name
  }
  if($ProductionConfirmedColdWal) {
    $verifiedProfileDir=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile,[Environment+SpecialFolderOption]::DoNotVerify)
    $c=[IO.DriveInfo]::new('C')
    if ($verifiedProfileDir -ne 'C:\Users\yueyuqingtian' -or $c.DriveType -ne [IO.DriveType]::Fixed -or $c.DriveFormat -ne 'NTFS' -or $c.AvailableFreeSpace -lt 4000000000) { throw 'Wrong canonical account/volume or insufficient free space' }
    for ($dir=[IO.DirectoryInfo]::new((Split-Path -Parent $run)); $dir; $dir=$dir.Parent) {
      if (!$dir.Exists -or ($dir.Attributes -band [IO.FileAttributes]'ReparsePoint, Offline')) { throw 'Target ancestor not a local ordinary directory' }
    }
  }
  if (Test-Path -LiteralPath $run) { throw 'Target directory already exists; no reuse' }
  $user=[Security.Principal.WindowsIdentity]::GetCurrent().User
  $sys=[Security.Principal.SecurityIdentifier]::new([Security.Principal.WellKnownSidType]::LocalSystemSid,$null)
  $acl=[Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true,$false)
  $inherit=[Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  foreach ($sid in @($user,$sys)) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow))
  }
  [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($run),$acl)
  $got=Get-Acl -LiteralPath $run
  $r=$got.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  if (!$got.AreAccessRulesProtected -or !$got.GetOwner([Security.Principal.SecurityIdentifier]).Equals($user) -or $r.Count -ne 2 -or
      @($r|Where-Object {$_.IdentityReference.Equals($user)}).Count -ne 1 -or
      @($r|Where-Object {$_.IdentityReference.Equals($sys)}).Count -ne 1 -or
      @($r|Where-Object {$_.IsInherited -or $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl'}).Count) { throw 'Wrong synthetic ACL' }
  if ($Synthetic) {
    & $py -I -S -B $code --synthetic
    $rc=$LASTEXITCODE
  } else {
    $si=[Diagnostics.ProcessStartInfo]::new($py)
    $si.UseShellExecute=$false
    $si.CreateNoWindow=$true
    $si.RedirectStandardOutput=$true
    $si.RedirectStandardError=$true
    $si.WorkingDirectory=$run
    foreach($arg in @('-I','-S','-B',$code,'--production-confirmed-cold-wal')) { $si.ArgumentList.Add($arg) }
    $si.Environment.Clear()
    $si.Environment['SystemRoot']='C:\Windows'
    $si.Environment['WINDIR']='C:\Windows'
    $si.Environment['PATH']='D:\application\anaconda3\Library\bin;C:\Windows\System32;C:\Windows'
    $si.Environment['TEMP']=$run
    $si.Environment['TMP']=$run
    $child=[Diagnostics.Process]::Start($si)
    try {
      $clock=[Diagnostics.Stopwatch]::StartNew()
      $stderr=$child.StandardError.ReadToEndAsync()
      $stdout=$child.StandardOutput.ReadLineAsync()
      while($clock.ElapsedMilliseconds -lt 180000) {
        if (!$stdout.Wait(80)) {continue}
        $line=$stdout.GetAwaiter().GetResult()
        if($null -eq $line){break}
        Write-Output $line
        $stdout=$child.StandardOutput.ReadLineAsync()
      }
      $left=[Math]::Max(0,180000-[int]$clock.ElapsedMilliseconds)
      if(!$child.WaitForExit($left)) {
        $child.Kill($true)
        if(!$child.WaitForExit(5000)){throw 'Owned backup helper exit not confirmed'}
        'SOURCE_LEASE_RELEASED status=owned-child-terminated'
        $rc=124
      } else {
        $rc=$child.ExitCode
        if($rc){'SOURCE_LEASE_RELEASED status=owned-child-exited'}
        if ($stderr.Wait(1000)) {
          foreach($line in ($stderr.GetAwaiter().GetResult() -split '\r?\n')) {
            if($line -match '^HOLD cold snapshot: [A-Za-z0-9 _=-]{1,120}$'){Write-Output $line}
          }
        }
      }
    } finally {$child.Dispose()}
  }
} finally {
  foreach($h in $anchors.Values) { $h.Dispose() }
}
exit $rc

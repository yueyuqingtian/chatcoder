<#
.SYNOPSIS
Prepare one isolated SQLite Backup from an already trusted standalone snapshot.
This is not a live production copier, an App launcher, or a gray-test receipt.

The current production database is only DECLARED by exact conventional path.
No file/metadata call uses that declaration. There is no live-copy switch:
the candidate's read-only SQLite open does not prove that it leaves source SHM
untouched; synchronous Windows file I/O cannot prove a <= 1s production-share
fence even with Stopwatch checks. An unavailable trusted copy yields HOLD.

Future use, separately approved: PowerShell 7.4+ on Windows, frozen candidate
root and independently captured manifest + release-engine SHA-256, and a known
prior official Backup / its receipt / SHA supplied by the operator. The
receipt's hash validates the named backup, not its production lineage; that
lineage is a separate explicit operator attestation.

Trusted backup: direct child of a current-user/SYSTEM-only, protected folder
under LocalAppData named ChatCoder-Native-Backups or ChatCoder-Native-Gray-*.
Backup filename *.sqlite3; beside it an official public backup receipt JSON.
New output: direct, nonexistent LocalAppData child ChatCoder-Native-Gray-*.
The new root gets a restrictive inheritable DACL at creation. Never changes
an existing directory's ACL and never starts or stops production.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$CandidateRoot,
  [Parameter(Mandatory)][string]$ExpectedRustSha256,
  [Parameter(Mandatory)][string]$ExpectedManifestSha256,
  [Parameter(Mandatory)][string]$SourceDatabase,
  [Parameter(Mandatory)][string]$PrivateOutputRoot,
  [string]$TrustedSnapshot,
  [string]$TrustedReceipt,
  [string]$ExpectedTrustedSha256,
  [switch]$CandidateFrozen,
  [switch]$AttestTrustedSnapshotForDeclaredSource,
  [switch]$PrepareTrustedSnapshot
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'

function Hold([string]$Code) { throw [InvalidOperationException]::new("GRAYHOLD:$Code") }

function LocalExact([string]$Value) {
  if($Value -notmatch '^[A-Za-z]:\\[^\\]' -or $Value.Substring(2) -match '[<>:"/|?*\x00-\x1f]' -or $Value.EndsWith('\')) {
    Hold 'absolute_local_path_required'
  }
  $full=[IO.Path]::GetFullPath($Value)
  if($full -ine $Value){Hold 'noncanonical_path_syntax'}
  foreach($part in $Value.Substring(3).Split('\')){
    if(!$part -or $part.EndsWith('.') -or $part.EndsWith(' ') -or
       $part -match '^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)'){
      Hold 'unsafe_path_component'
    }
  }
  if(([IO.DriveInfo]::new($full.Substring(0,3))).DriveType -ne [IO.DriveType]::Fixed){Hold 'fixed_local_disk_required'}
  return $full
}

# The declaration deliberately has no DriveInfo/path-metadata call.
function SourceDeclaration([string]$Value,[string]$Roaming) {
  if($Roaming -notmatch '^C:\\Users\\[^\\]+\\AppData\\Roaming$'){Hold 'unknown_production_profile_convention'}
  $expected=[IO.Path]::Combine($Roaming,'ChatCoder Native','engine','rust-profile','chatcoder.sqlite3')
  if($Value -cne $expected){Hold 'production_source_declaration_mismatch'}
}

function Missing([string]$Path) {
  try { $null=[IO.File]::GetAttributes($Path); return $false }
  catch {
    $cause=$_.Exception
    while($null -ne $cause.InnerException){$cause=$cause.InnerException}
    if($cause -is [IO.FileNotFoundException] -or $cause -is [IO.DirectoryNotFoundException]){return $true}
    throw
  }
}

function OrdinaryDirs([string]$Path) {
  $pathNow=$Path
  while($pathNow){
    $flag=[IO.File]::GetAttributes($pathNow)
    if(($flag -band [IO.FileAttributes]::ReparsePoint) -or -not ($flag -band [IO.FileAttributes]::Directory)){
      Hold 'ordinary_directories_required'
    }
    $pathNow=[IO.Path]::GetDirectoryName($pathNow)
  }
}

function PrivateDir([string]$Path,[string]$Sid) {
  OrdinaryDirs $Path
  $acl=Get-Acl -LiteralPath $Path
  if(!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $Sid) {
    Hold 'private_directory_acl_required'
  }
  $allow=$false
  foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
    if($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow){
      if($rule.IdentityReference.Value -notin @($Sid,'S-1-5-18')){Hold 'private_directory_acl_too_wide'}
      if($rule.IdentityReference.Value -eq $Sid){$allow=$true}
    }
  }
  if(!$allow){Hold 'private_directory_owner_access_missing'}
}

function NoSidecars([string]$Path) {
  foreach($suffix in '-wal','-shm','-journal'){
    if(!(Missing ($Path+$suffix))){Hold 'standalone_backup_required'}
  }
}

function Digest([IO.Stream]$Stream) {
  $Stream.Position=0
  $sha=[Security.Cryptography.SHA256]::Create()
  try{return [Convert]::ToHexString($sha.ComputeHash($Stream)).ToLowerInvariant()}
  finally{$sha.Dispose();$Stream.Position=0}
}

function ReadPublicJson([IO.FileStream]$Stream,[long]$Max) {
  if($Stream.Length -lt 1 -or $Stream.Length -gt $Max){Hold 'invalid_public_receipt_size'}
  $Stream.Position=0
  $utf8=[Text.UTF8Encoding]::new($false,$true)
  $reader=[IO.StreamReader]::new($Stream,$utf8,$true,4096,$true)
  try { return ConvertFrom-Json -InputObject ($reader.ReadToEnd()) -AsHashtable }
  finally { $reader.Dispose() }
}

function FreezeCopy([IO.FileStream]$Source,[string]$Target,[string]$Expected) {
  $Source.Position=0
  $out=[IO.FileStream]::new($Target,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try{$Source.CopyTo($out,131072);$out.Flush($true)}
  finally{$out.Dispose()}
  $copy=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($Target)
  try {
    if((Digest $copy) -cne $Expected){Hold 'private_copy_digest_mismatch'}
  } finally { $copy.Dispose() }
}

function AcceptReceipt($Value,[string]$Expected) {
  if($Value -isnot [Collections.IDictionary] -or $Value['ok'] -isnot [bool] -or !$Value['ok'] -or
     $Value['operation'] -cne 'backup' -or $Value['published'] -isnot [bool] -or !$Value['published'] -or
     $Value['source_opened_for_write'] -isnot [bool] -or $Value['source_opened_for_write'] -or
     $Value['file_sha256'] -isnot [string] -or $Value['file_sha256'] -cne $Expected){
    Hold 'official_backup_receipt_mismatch'
  }
}

function RemoveOwnLeaf([string]$Path,[string]$Root) {
  if([IO.Path]::GetDirectoryName($Path) -ine $Root -or (Missing $Path)){return}
  $stream=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($Path)
  $stream.Dispose()
  [IO.File]::Delete($Path)
}

try {
  if($PSVersionTable.PSEdition -ne 'Core' -or $PSVersionTable.PSVersion -lt [version]'7.4' -or
     ![OperatingSystem]::IsWindows()){Hold 'windows_powershell_7_4_required'}
  if(!$PrepareTrustedSnapshot -or !$CandidateFrozen){Hold 'explicit_frozen_candidate_preparation_required'}
  if(!$TrustedSnapshot -or !$TrustedReceipt -or !$AttestTrustedSnapshotForDeclaredSource){
    Hold 'trusted_standalone_snapshot_required_no_live_source_read'
  }
  foreach($hash in $ExpectedRustSha256,$ExpectedManifestSha256,$ExpectedTrustedSha256) {
    if($hash -cnotmatch '^[0-9a-f]{64}$'){Hold 'explicit_lowercase_frozen_sha256_required'}
  }
  $where=[Environment+SpecialFolderOption]::DoNotVerify
  $roaming=[Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData,$where)
  SourceDeclaration $SourceDatabase $roaming
  $local=LocalExact ([Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData,$where))
  if($local -notmatch '^C:\\Users\\[^\\]+\\AppData\\Local$' -or
     [IO.Path]::GetDirectoryName($local) -ine [IO.Path]::GetDirectoryName($roaming)){
    Hold 'unknown_private_user_root'
  }
  $candidate=LocalExact $CandidateRoot
  $outRoot=LocalExact $PrivateOutputRoot
  $backup=LocalExact $TrustedSnapshot
  $priorReceipt=LocalExact $TrustedReceipt
  $backupRoot=[IO.Path]::GetDirectoryName($backup)
  if([IO.Path]::GetDirectoryName($outRoot) -ine $local -or
     [IO.Path]::GetFileName($outRoot) -notmatch '^ChatCoder-Native-Gray-[a-z0-9][a-z0-9-]{3,62}$' -or
     [IO.Path]::GetDirectoryName($backupRoot) -ine $local -or
     [IO.Path]::GetFileName($backupRoot) -notmatch '^ChatCoder-Native-(?:Backups|Gray-[a-z0-9][a-z0-9-]{3,62})$' -or
     [IO.Path]::GetDirectoryName($priorReceipt) -ine $backupRoot -or
     [IO.Path]::GetFileName($priorReceipt) -ine 'receipt.json' -or
     [IO.Path]::GetFileName($backup) -notmatch '^[a-z0-9][a-z0-9_.-]{0,80}\.sqlite3$'){
    Hold 'invalid_private_backup_or_output_location'
  }

  $workspace=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
  $candidateParent=[IO.Path]::GetDirectoryName($candidate)
  $dist=[IO.Path]::GetFileName($candidate)
  if([IO.Path]::GetDirectoryName($candidateParent) -ine $workspace -or
     [IO.Path]::GetFileName($candidateParent) -notmatch '^\.pack-chatcoder-[a-z0-9][a-z0-9.-]{2,75}$' -or
     $dist -notmatch '^native-dist-[a-z0-9][a-z0-9._-]{2,48}$'){Hold 'exact_packaged_candidate_root_required'}
  $tag=$dist.Substring('native-dist-'.Length)
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  OrdinaryDirs $candidate
  OrdinaryDirs $local
  PrivateDir $backupRoot $sid
  if(!(Missing $outRoot)){Hold 'new_private_output_root_required'}
  NoSidecars $backup

  if(-not ('ChatCoder.Dec22GraySnapshot' -as [type])){
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace ChatCoder {
  public static class Dec22GraySnapshot {
    [StructLayout(LayoutKind.Sequential)]
    private struct Info {
      public uint Attributes,A0,A1,B0,B1,C0,C1,Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Security {
      public int Length;
      public IntPtr Descriptor;
      public int Inherit;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern bool CreateDirectory(string path, ref Security options);

    public static FileStream OpenOrdinary(string path) {
      // GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING, OPEN_REPARSE_POINT.
      // Only used for a trusted standalone backup, package artifacts and new
      // private outputs. Never called with the declaration of a production DB.
      var h = CreateFile(path, 0x80000000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
      try {
        if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!GetFileInformationByHandle(h, out var info) ||
            (info.Attributes & 0x450) != 0 || info.Links != 1) throw new IOException("nonordinary file");
        var actual = new StringBuilder(32768);
        var size = GetFinalPathNameByHandle(h, actual, (uint)actual.Capacity, 0);
        if (size == 0 || size >= actual.Capacity ||
            !string.Equals(actual.ToString(), @"\\?\" + path, StringComparison.OrdinalIgnoreCase))
          throw new IOException("noncanonical file");
        return new FileStream(h, FileAccess.Read, 131072, false);
      } catch { h.Dispose(); throw; }
    }

    public static void NewPrivate(string path, string sid) {
      var acl = new RawSecurityDescriptor("O:" + sid + "D:P(A;OICI;FA;;;" + sid + ")(A;OICI;FA;;;SY)");
      var bytes = new byte[acl.BinaryLength];
      acl.GetBinaryForm(bytes, 0);
      var mem = Marshal.AllocHGlobal(bytes.Length);
      try {
        Marshal.Copy(bytes, 0, mem, bytes.Length);
        var security = new Security { Length=Marshal.SizeOf<Security>(), Descriptor=mem, Inherit=0 };
        if (!CreateDirectory(path, ref security)) throw new Win32Exception(Marshal.GetLastWin32Error());
      } finally { Marshal.FreeHGlobal(mem); }
    }
  }
}
'@
  }

  $manifestPath=Join-Path $candidate 'NATIVE-PACKAGE-MANIFEST.json'
  $manifestHandle=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($manifestPath)
  try {
    if($manifestHandle.Length -gt 65536 -or (Digest $manifestHandle) -cne $ExpectedManifestSha256){
      Hold 'candidate_manifest_digest_mismatch'
    }
    $manifest=ReadPublicJson $manifestHandle 65536
    $release=Join-Path $candidate 'release'
    $unpacked=Join-Path $release 'win-unpacked'
    if($manifest -isnot [Collections.IDictionary] -or $manifest['kind'] -cne 'pure-vue-rust-isolated' -or
       $manifest['tag'] -cne $tag -or $manifest['exeSha256'] -cne $ExpectedRustSha256 -or
       $manifest['python'] -isnot [bool] -or $manifest['python'] -or
       $manifest['react'] -isnot [bool] -or $manifest['react'] -or
       $manifest['dirOnly'] -isnot [bool] -or $manifest['dirOnly'] -or
       $manifest['outputDir'] -ine $release -or $manifest['unpacked'] -ine $unpacked){
      Hold 'candidate_manifest_identity_mismatch'
    }
  } finally { $manifestHandle.Dispose() }
  $engine=Join-Path $unpacked 'resources\server\chatcoder-native\chatcoder-server-rs.exe'
  OrdinaryDirs ([IO.Path]::GetDirectoryName($engine))
  $engineHandle=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($engine)
  try {
    if($engineHandle.Length -lt 4096 -or $engineHandle.Length -gt 268435456 -or
       (Digest $engineHandle) -cne $ExpectedRustSha256){Hold 'candidate_engine_digest_mismatch'}
    $prior=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($priorReceipt)
    try { AcceptReceipt (ReadPublicJson $prior 16384) $ExpectedTrustedSha256 }
    finally { $prior.Dispose() }
    $trustedHandle=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($backup)
    try {
      if($trustedHandle.Length -lt 512 -or $trustedHandle.Length -gt 17179869184 -or
         (Digest $trustedHandle) -cne $ExpectedTrustedSha256){Hold 'trusted_snapshot_digest_mismatch'}
      NoSidecars $backup
      [ChatCoder.Dec22GraySnapshot]::NewPrivate($outRoot,$sid)
      PrivateDir $outRoot $sid
      $raw=Join-Path $outRoot '.private-input.sqlite3'
      $localEngine=Join-Path $outRoot '.private-frozen-engine.exe'
      $snapshot=Join-Path $outRoot 'snapshot.sqlite3'
      FreezeCopy $trustedHandle $raw $ExpectedTrustedSha256
      NoSidecars $backup
      FreezeCopy $engineHandle $localEngine $ExpectedRustSha256
    } finally { $trustedHandle.Dispose() }
  } finally { $engineHandle.Dispose() }

  # Both selected handles are closed. The official SQLite Backup CLI sees
  # only files in the new, private root. It is not given any original path.
  PrivateDir $outRoot $sid
  NoSidecars $raw
  if(!(Missing $snapshot)){Hold 'unexpected_target_exists'}
  $guard=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($localEngine)
  try {
    if((Digest $guard) -cne $ExpectedRustSha256){Hold 'private_engine_digest_mismatch'}
    $si=[Diagnostics.ProcessStartInfo]::new()
    $si.FileName=$localEngine
    $si.WorkingDirectory=$outRoot
    $si.ArgumentList.Add('--backup-db')
    $si.UseShellExecute=$false
    $si.CreateNoWindow=$true
    $si.RedirectStandardOutput=$true
    $si.RedirectStandardError=$true
    $si.Environment.Clear()
    $windows=[Environment]::GetFolderPath([Environment+SpecialFolder]::Windows,$where)
    $si.Environment['SystemRoot']=$windows
    $si.Environment['WINDIR']=$windows
    $si.Environment['PATH']=[IO.Path]::Combine($windows,'System32')
    foreach($var in 'TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA'){$si.Environment[$var]=$outRoot}
    $si.Environment['CHATCODER_SQLITE']=$raw
    $si.Environment['CHATCODER_SQLITE_RECOVERY_TARGET']=$snapshot
    $child=[Diagnostics.Process]::Start($si)
    if($null -eq $child){Hold 'offline_backup_process_not_started'}
    try {
      $stdout=$child.StandardOutput.ReadToEndAsync()
      $stderr=$child.StandardError.ReadToEndAsync()
      if(!$child.WaitForExit(360000)){
        try{$child.Kill();$null=$child.WaitForExit(5000)}catch{}
        Hold 'offline_backup_timed_out'
      }
      if(!$stdout.Wait(5000) -or !$stderr.Wait(5000) -or $child.ExitCode -ne 0 -or
         $stdout.Result.Length -gt 16384 -or $stderr.Result.Length -ne 0){Hold 'offline_backup_receipt_missing'}
      $received=ConvertFrom-Json -InputObject $stdout.Result -AsHashtable
    } finally { $child.Dispose() }
  } finally { $guard.Dispose() }

  PrivateDir $outRoot $sid
  NoSidecars $snapshot
  $final=[ChatCoder.Dec22GraySnapshot]::OpenOrdinary($snapshot)
  try {
    if($final.Length -lt 512 -or $final.Length -gt 17179869184){Hold 'snapshot_size_out_of_bounds'}
    $finalSha=Digest $final
    AcceptReceipt $received $finalSha
  } finally { $final.Dispose() }

  foreach($leaf in $raw,($raw+'-wal'),($raw+'-shm'),($raw+'-journal'),$localEngine){
    RemoveOwnLeaf $leaf $outRoot
  }
  $receipt=[ordered]@{
    ok=$true; operation='backup'; published=$true; file_sha256=$finalSha; source_opened_for_write=$false
    method='sqlite_backup_of_private_verified_copy'; trusted_input_sha256=$ExpectedTrustedSha256
    candidate_rust_sha256=$ExpectedRustSha256; candidate_manifest_sha256=$ExpectedManifestSha256
    production_database_opened=$false; production_lineage_operator_attested=$true; gray_ready=$false
  }
  $outReceipt=Join-Path $outRoot 'receipt.json'
  $receiptFile=[IO.FileStream]::new($outReceipt,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try{
    $public=[Text.UTF8Encoding]::new($false).GetBytes((ConvertTo-Json -InputObject $receipt -Compress)+"`n")
    $receiptFile.Write($public,0,$public.Length);$receiptFile.Flush($true)
  } finally { $receiptFile.Dispose() }
  $receipt | ConvertTo-Json -Compress
} catch {
  $reason='local_validation_failed_private_partial_artifacts_may_remain'
  if($_.Exception.Message -cmatch '^GRAYHOLD:([a-z0-9_]+)$'){$reason=$Matches[1]}
  @{ok=$false;status='HOLD';issue=$reason;production_database_opened=$false;gray_ready=$false} | ConvertTo-Json -Compress
  exit 2
}

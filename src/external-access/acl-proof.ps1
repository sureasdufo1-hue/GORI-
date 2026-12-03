$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest

function Stop-Proof([string]$reason) {
  throw [InvalidOperationException]::new('ACL_PROOF: ' + $reason)
}

try {
  Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
  $localAccountsRoot=Join-Path $PSHOME 'Modules\Microsoft.PowerShell.LocalAccounts'
  $localAccounts=Get-Module -ListAvailable 'Microsoft.PowerShell.LocalAccounts' |
    Where-Object { $_.ModuleBase.Equals($localAccountsRoot,[StringComparison]::OrdinalIgnoreCase) -or
      $_.ModuleBase.StartsWith($localAccountsRoot+'\',[StringComparison]::OrdinalIgnoreCase) } |
    Sort-Object Version -Descending | Select-Object -First 1
  if (!$localAccounts) { Stop-Proof 'The trusted local account module is unavailable' }
  Import-Module $localAccounts.Path -ErrorAction Stop
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class HookAIReadOnlyGroups {
    [DllImport("Netapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int NetUserGetLocalGroups(string server, string user, int level,
        int flags, out IntPtr buffer, int preferred, out int read, out int total);
    [DllImport("Netapi32.dll")]
    private static extern int NetApiBufferFree(IntPtr buffer);

    public static string[] Get(string user) {
        IntPtr buffer = IntPtr.Zero;
        try {
            int read, total;
            int status = NetUserGetLocalGroups(null, user, 0, 1, out buffer, -1, out read, out total);
            if (status != 0 || read != total || read < 0 || read > 65536)
                throw new InvalidOperationException("Incomplete local group membership");
            if (read != 0 && buffer == IntPtr.Zero)
                throw new InvalidOperationException("Missing local group membership");
            var names = new List<string>();
            for (int index = 0; index < read; index++) {
                string name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, checked(index * IntPtr.Size)));
                if (String.IsNullOrEmpty(name)) throw new InvalidOperationException("Invalid local group membership");
                names.Add(name);
            }
            return names.ToArray();
        } finally {
            if (buffer != IntPtr.Zero) NetApiBufferFree(buffer);
        }
    }
}
'@ -ErrorAction Stop

  $manager=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $offline=Get-LocalUser -Name 'CodexSandboxOffline' -ErrorAction Stop
  $online=Get-LocalUser -Name 'CodexSandboxOnline' -ErrorAction Stop
  if (!$offline.SID -or !$online.SID -or !$manager -or
      $offline.SID.Value -eq $online.SID.Value -or $manager -in @($offline.SID.Value,$online.SID.Value)) {
    Stop-Proof 'Management and execution accounts must be distinct'
  }
  $groups=[Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($group in @(Get-LocalGroup -ErrorAction Stop)) { $groups.Add($group.Name,$group.SID.Value) }
  foreach ($account in @($offline,$online)) {
    foreach ($name in @([HookAIReadOnlyGroups]::Get($account.Name))) {
      if (!$groups.ContainsKey($name)) { Stop-Proof 'Execution account membership could not be resolved' }
      if ($groups[$name] -in @('S-1-5-32-544','S-1-5-32-551')) {
        Stop-Proof 'Execution accounts must not have administrator or backup operator membership'
      }
    }
  }

  $trusted=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($sid in @($manager,'S-1-5-18','S-1-5-32-544',
      'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')) { [void]$trusted.Add($sid) }
  $utf8=[Text.UTF8Encoding]::new($false,$true)
  $reader=[IO.StreamReader]::new([Console]::OpenStandardInput(),$utf8,$false,4096,$true)
  $hasher=[Security.Cryptography.SHA256]::Create()
  function Add-ProofBytes([byte[]]$bytes) {
    $length=[BitConverter]::GetBytes([int]$bytes.Length)
    [void]$hasher.TransformBlock($length,0,$length.Length,$length,0)
    if ($bytes.Length) { [void]$hasher.TransformBlock($bytes,0,$bytes.Length,$bytes,0) }
  }
  Add-ProofBytes ($utf8.GetBytes('HookAI external ACL proof/1'))
  foreach ($sid in @($manager,$offline.SID.Value,$online.SID.Value)) { Add-ProofBytes ($utf8.GetBytes($sid)) }
  $checked=0
  $dangerous=0xD0156L
  $knownAccess=0xF01F01FFL
  try {
    while ($null -ne ($line=$reader.ReadLine())) {
      if (++$checked -gt 16384 -or $line.Length -gt 65536 -or $line -notmatch '^([0-9A-Fa-f]{1,8})\t([A-Za-z0-9+/]+={0,2})$') {
        Stop-Proof 'Invalid or excessive ACL proof input'
      }
      $mask=[Convert]::ToInt64($Matches[1],16)
      $encoded=$Matches[2]
      if ($mask -eq 0 -or ($mask -band (0xFFFFFFFFL -bxor $dangerous)) -ne 0) {
        Stop-Proof 'Unsupported ACL access mask'
      }
      $pathBytes=[Convert]::FromBase64String($encoded)
      if ([Convert]::ToBase64String($pathBytes) -cne $encoded) { Stop-Proof 'Invalid encoded ACL path' }
      $location=$utf8.GetString($pathBytes)
      if ($location -notmatch '^[A-Za-z]:\\' -or $location -match '[\x00-\x1f\x7f]' -or
          [IO.Path]::GetFullPath($location) -cne $location) { Stop-Proof 'A canonical absolute local path is required' }
      $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($location))
      if (!$drive.IsReady -or $drive.DriveType -ne [IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS') {
        Stop-Proof 'A fixed local NTFS volume is required'
      }
      $item=Get-Item -LiteralPath $location -Force -ErrorAction Stop
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Proof 'Reparse points are not supported' }
      $acl=Get-Acl -LiteralPath $location -ErrorAction Stop
      $descriptor=$acl.GetSecurityDescriptorBinaryForm()
      $raw=[Security.AccessControl.RawSecurityDescriptor]::new($descriptor,0)
      if (!$raw.Owner -or !$raw.Group -or !$trusted.Contains($raw.Owner.Value)) { Stop-Proof 'An approved trusted owner is required' }
      if (!($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -or
          $null -eq $raw.DiscretionaryAcl) { Stop-Proof 'An explicit non-null DACL is required' }
      foreach ($ace in $raw.DiscretionaryAcl) {
        if (([int]$ace.AceFlags -band 0xE0) -ne 0 -or
            $ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or
            $ace.AceType -notin @([Security.AccessControl.AceType]::AccessAllowed,[Security.AccessControl.AceType]::AccessDenied)) {
          Stop-Proof 'Unsupported ACL entry type or flags'
        }
        $rights=([long]$ace.AccessMask -band 0xFFFFFFFFL)
        if (($rights -band (0xFFFFFFFFL -bxor $knownAccess)) -ne 0) { Stop-Proof 'Unsupported ACL access flags' }
        if (($rights -band 0x10000000L) -ne 0) { $rights=$rights -bor 0x1F01FFL }
        if (($rights -band 0x40000000L) -ne 0) { $rights=$rights -bor 0x120116L }
        if (($rights -band 0x80000000L) -ne 0) { $rights=$rights -bor 0x120089L }
        if (($rights -band 0x20000000L) -ne 0) { $rights=$rights -bor 0x1200A0L }
        if (([int]$ace.AceFlags -band 8) -ne 0) { continue }
        if ($ace.AceType -eq [Security.AccessControl.AceType]::AccessAllowed -and ($rights -band $mask) -ne 0 -and
            !$trusted.Contains($ace.SecurityIdentifier.Value)) { Stop-Proof 'An untrusted identity has mutation access' }
      }
      Add-ProofBytes ($utf8.GetBytes($mask.ToString('x')))
      Add-ProofBytes $pathBytes
      Add-ProofBytes $descriptor
    }
    if ($checked -eq 0) { Stop-Proof 'At least one ACL path is required' }
    [void]$hasher.TransformFinalBlock([byte[]]@(),0,0)
    $fingerprint=([BitConverter]::ToString($hasher.Hash)).Replace('-','').ToLowerInvariant()
  } finally { $reader.Dispose();$hasher.Dispose() }
  [Console]::Out.WriteLine(([ordered]@{accounts=[ordered]@{offline=$offline.SID.Value;online=$online.SID.Value};
    fingerprint=$fingerprint;checked=$checked} | ConvertTo-Json -Compress))
} catch {
  $message='Read-only external ACL proof failed'
  if ($_.Exception.Message.StartsWith('ACL_PROOF: ',[StringComparison]::Ordinal)) { $message=$_.Exception.Message.Substring(11) }
  [Console]::Error.WriteLine((@{error=$message;code='EXTERNAL_ACL_UNPROVEN'} | ConvertTo-Json -Compress))
  exit 1
}

param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$SessionDir, [switch]$ExternalSource)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
$base = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'HookAI'))
$manager = [Security.Principal.WindowsIdentity]::GetCurrent().User
$offline = (Get-LocalUser -Name CodexSandboxOffline).SID
$online = (Get-LocalUser -Name CodexSandboxOnline).SID
if ($manager -in @($offline,$online)) { throw 'Manager identity is a sandbox user' }
$projects = Join-Path $base 'projects'
[IO.Directory]::CreateDirectory($projects) | Out-Null
$workspace = Join-Path $SessionDir 'workspace'
$protectedRoots = @($SessionDir,$projects)
if (!$ExternalSource) { $protectedRoots = @($Source) + $protectedRoots }
$publishedProtected = @($SessionDir)
if (!$ExternalSource) { $publishedProtected = @($Source) + $publishedProtected }
$flags = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$deny = [Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
function Rule($sid,$rights,$inherit,$type) {
  [Security.AccessControl.FileSystemAccessRule]::new($sid,$rights,$inherit,'None',$type)
}
function Has-Rights($acl,$sid,$mask,$type,$requiredInheritance=0) {
  $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  $bits=0
  foreach ($rule in $rules) {
    if ($requiredInheritance -and
        (([int]$rule.InheritanceFlags -band [int]$requiredInheritance) -ne [int]$requiredInheritance -or
         $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None)) { continue }
    if ($rule.IdentityReference -eq $sid -and $rule.AccessControlType -eq $type -and !($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) {
      $bits=$bits -bor [int]$rule.FileSystemRights
    }
  }
  return (($bits -band [int]$mask) -eq [int]$mask)
}
# Limit DACL changes to application-owned trees. Reject reparse points on the path.
foreach ($item in ($protectedRoots + @($workspace))) {
  $current = Get-Item -LiteralPath $item
  if (!$current.FullName.StartsWith($base + '\',[StringComparison]::OrdinalIgnoreCase)) {throw 'Isolated execution requires application-owned source and storage under HookAI'}
  while ($current -and $current.FullName -ne $base) {
    if ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsupported reparse point' }
    $current = $current.Parent
  }
}
if ((Get-Item -LiteralPath $base).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Unsupported data root'}
# Preserve manager permissions, isolate workspace inheritance before setting parent deny rules.
$acl=Get-Acl -LiteralPath $workspace
if (!$acl.AreAccessRulesProtected -or !(Has-Rights $acl $offline ([Security.AccessControl.FileSystemRights]'FullControl') 'Allow' $flags)) {
  $acl.SetAccessRuleProtection($true,$true)
  $acl.AddAccessRule((Rule $offline 'FullControl' $flags 'Allow'))
  Set-Acl -LiteralPath $workspace -AclObject $acl
}
foreach ($protected in $protectedRoots) {
  $acl=Get-Acl -LiteralPath $protected
  $changed=$false
  foreach ($sid in @($offline,$online)) {
    if (!(Has-Rights $acl $sid $deny 'Deny' $flags)) {
      $acl.AddAccessRule((Rule $sid $deny $flags 'Deny'))
      $changed=$true
    }
  }
  if ($changed) { Set-Acl -LiteralPath $protected -AclObject $acl }
  $parent=(Get-Item -LiteralPath $protected).Parent
  while ($parent -and ($parent.FullName -eq $base -or $parent.FullName.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase))) {
    $acl=Get-Acl -LiteralPath $parent.FullName
    $changed=$false
    foreach ($sid in @($offline,$online)) {
      if (!(Has-Rights $acl $sid ([Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles') 'Deny')) {
        $acl.AddAccessRule((Rule $sid 'Delete,DeleteSubdirectoriesAndFiles' 'None' 'Deny'))
        $changed=$true
      }
    }
    if ($changed) { Set-Acl -LiteralPath $parent.FullName -AclObject $acl }
    $parent=$parent.Parent
  }
}
# Verify both NTFS deletion gates after writing ACLs. Include non-inheriting source children.
function Assert-Deny($item,$sid,$mask) {
  if (!(Has-Rights (Get-Acl -LiteralPath $item) $sid $mask 'Deny')) {
    throw "Protected ACL missing on $item"
  }
}
$parents=@()
foreach ($protected in $protectedRoots) {
  $parent=(Get-Item -LiteralPath $protected).Parent
  while ($parent -and ($parent.FullName -eq $base -or $parent.FullName.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase))) {
    $parents+=$parent.FullName
    $parent=$parent.Parent
  }
}
$parents=@($parents | Select-Object -Unique)
$parentRights=[Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles'
foreach ($sid in @($offline,$online)) {
  foreach ($parent in $parents) {Assert-Deny $parent $sid $parentRights}
  foreach ($item in ($protectedRoots + @((Join-Path $SessionDir 'audit.jsonl'),(Join-Path $SessionDir 'baseline.json')))) {
    Assert-Deny $item $sid $deny
  }
  if (!$ExternalSource) {
    foreach ($child in (Get-ChildItem -LiteralPath $Source -Recurse -Force)) {Assert-Deny $child.FullName $sid $deny}
  }
}
[ordered]@{verifiedParents=$parents;manager=$manager.Value;executor=$offline.Value;protected=$publishedProtected;workspace=$workspace} | ConvertTo-Json -Compress



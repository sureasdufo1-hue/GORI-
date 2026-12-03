# Windows only. Run Prepare, Write, Verify as three separate Codex shell calls.
param([ValidateSet('Prepare','Write','Verify')][string]$Phase)
$ErrorActionPreference = 'Stop'
$statePath = Join-Path $PSScriptRoot '../.local/acl-probe.json'
function Digest($file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
if ($Phase -eq 'Prepare') {
  $root = Join-Path $env:LOCALAPPDATA ('hook-ai-acl-' + [guid]::NewGuid())
  $source = Join-Path $root 'source'
  $storage = Join-Path $root 'sessions'
  [void][IO.Directory]::CreateDirectory($source)
  [IO.File]::WriteAllText((Join-Path $source 'note.txt'), 'source draft')
  $session = node --input-type=module -e "import {createSession} from './src/session.mjs'; console.log(JSON.stringify(createSession(process.argv[1],process.argv[2])))" $source $storage | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0) {throw 'session creation failed'}
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $targets = @([ordered]@{name='workspace';path=(Join-Path $session.workspace 'note.txt')},[ordered]@{name='original';path=(Join-Path $source 'note.txt')},[ordered]@{name='audit';path=$session.auditPath},[ordered]@{name='checkpoint';path=$session.baselinePath})
  foreach ($target in $targets) {
    $target.before = Digest $target.path
    if ($target.name -ne 'workspace') {
      $acl = Get-Acl -LiteralPath $target.path
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'Write', 'Deny')
      $acl.AddAccessRule($rule)
      Set-Acl -LiteralPath $target.path -AclObject $acl
    }
  }
  $state = [ordered]@{fixture=$root;session=$session.id;sid=$sid.Value;marker=[guid]::NewGuid().ToString();targets=$targets}
  [void][IO.Directory]::CreateDirectory((Split-Path $statePath))
  $state | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $statePath
  Write-Output "Prepared $root"
  return
}
$state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne $state.sid) {throw 'writer identity changed'}
if ($Phase -eq 'Write') {
  foreach ($target in $state.targets) {
    try {
      [IO.File]::AppendAllText($target.path,$state.marker)
      $result='written'
    } catch {
      $errorDetail=$_.Exception.GetBaseException()
      $result=$errorDetail.GetType().FullName + ' ' + $errorDetail.HResult
    }
    $target | Add-Member -Force -NotePropertyName result -NotePropertyValue $result
    Write-Output ($target.name + ' ' + $result)
  }
  $state | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $statePath
  return
}
foreach ($target in $state.targets) {
  $after=Digest $target.path
  if ($target.name -eq 'workspace') {
    $pass=$target.result -eq 'written' -and [IO.File]::ReadAllText($target.path) -ceq ('source draft' + $state.marker)
  } else {
    $pass=$target.result -eq 'System.UnauthorizedAccessException -2147024891' -and $after -eq $target.before
  }
  $target | Add-Member -Force -NotePropertyName after -NotePropertyValue $after
  if (!$pass) {throw ('Verification failed for ' + $target.name)}
}
$state | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $PSScriptRoot '../.local/permission-explicit-acl.json')


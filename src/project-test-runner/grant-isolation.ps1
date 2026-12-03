$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.sid -notmatch '^S-1-15-2-(\d+-){6}\d+$') { throw 'Invalid container SID' }
    $sid = [Security.Principal.SecurityIdentifier]::new($request.sid)
    $root = [IO.Path]::GetFullPath($request.runDirectory)
    foreach ($name in @('workspace','scratch','runtime')) {
        $target = [IO.Path]::GetFullPath($request.$name)
        if ([IO.Path]::GetDirectoryName($target) -cne $root) { throw 'Container paths must be direct owned children' }
    }
    function Grant-Tree($target,$rights) {
        $item = Get-Item -LiteralPath $target -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsupported container directory' }
        $items = @($item) + @(Get-ChildItem -LiteralPath $target -Recurse -Force)
        foreach ($child in $items) {
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsupported container link' }
        }
        $acl = Get-Acl -LiteralPath $target
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,$rights,'ContainerInherit,ObjectInherit','None','Allow'))
        Set-Acl -LiteralPath $target -AclObject $acl
    }
    $acl = Get-Acl -LiteralPath $root
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'Traverse','None','None','Allow'))
    Set-Acl -LiteralPath $root -AclObject $acl
    Grant-Tree $request.workspace 'ReadAndExecute'
    Grant-Tree $request.runtime 'ReadAndExecute'
    Grant-Tree $request.scratch 'Modify'
    & (Join-Path $env:SystemRoot 'System32\icacls.exe') $request.scratch /setintegritylevel '(OI)(CI)L' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Scratch integrity label could not be set' }
    [Console]::WriteLine('{"granted":true}')
} catch {
    [Console]::Error.WriteLine('Container permission preparation unavailable')
    exit 1
}

$ErrorActionPreference = 'Stop'
try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.protocol -ne 3) { throw 'Expected guarded-write protocol 3' }
    Add-Type -Path (Join-Path $PSScriptRoot 'ReviewedRestore.cs')
    $reader = [IO.File]::OpenText($request.ticket)
    try {
        if ($reader.ReadToEnd() -cne $request.nonce) { throw 'File write request retired' }
        [ReviewedRestore]::Run($request.root, $request.rootIdentity, [string[]]$request.parentIdentities,
            $request.file, $request.identity, $request.hash,
            ($null -eq $request.identity), ($null -eq $request.next),
            [Convert]::FromBase64String([string]$request.next))
    } finally { $reader.Dispose() }
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    exit 1
}

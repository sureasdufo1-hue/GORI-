$ErrorActionPreference = 'Stop'
try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.protocol -ne 5) { throw 'Expected guarded-directory protocol 5' }
    if ([string]::IsNullOrEmpty($request.ticket) -or [string]::IsNullOrEmpty($request.nonce)) {
        throw 'Missing guarded-directory ticket'
    }
    Add-Type -Path (Join-Path $PSScriptRoot 'ReviewedRestore.cs')
    $reader = [IO.File]::OpenText($request.ticket)
    try {
        if ($reader.ReadToEnd() -cne $request.nonce) { throw 'Directory write request retired' }
        [ReviewedRestore]::Run($request.root, $request.rootIdentity, [string[]]$request.parentIdentities,
            $request.file, $request.identity, ($null -eq $request.identity))
    } finally { $reader.Dispose() }
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    exit 1
}

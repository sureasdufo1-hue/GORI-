$ErrorActionPreference = 'Stop'
try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.protocol -ne 4) { throw 'Expected guarded-rename protocol 4' }
    if ([string]::IsNullOrEmpty($request.ticket) -or [string]::IsNullOrEmpty($request.nonce)) {
        throw 'Missing guarded-rename ticket'
    }
    Add-Type -Path (Join-Path $PSScriptRoot 'ReviewedRestore.cs')
    $reader = [IO.File]::OpenText($request.ticket)
    try {
        if ($reader.ReadToEnd() -cne $request.nonce) { throw 'File rename request retired' }
        [ReviewedRestore]::Run($request.root, $request.rootIdentity, [string[]]$request.parentIdentities,
            $request.file, $request.identity, $request.hash, $request.destination,
            [string[]]$request.destinationParentIdentities)
    } finally { $reader.Dispose() }
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    exit 1
}

@echo off
setlocal DisableDelayedExpansion
set "HOOKAI_SETUP_SOURCE=%~dp0"
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -Command ^
  "Add-Type -AssemblyName System.Windows.Forms;" ^
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" ^
  "try {" ^
  "  $node=Get-Command node.exe -ErrorAction SilentlyContinue;" ^
  "  if (-not $node) { throw 'Install Node.js 22.13 or later, then open HookAI Setup again.' };" ^
  "  $version=& $node.Source --version;" ^
  "  if ($version -notmatch '^v(\d+)\.(\d+)' -or [int]$Matches[1] -lt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 13)) { throw 'Update Node.js to 22.13 or later, then open HookAI Setup again.' };" ^
  "  $installer=Join-Path $env:HOOKAI_SETUP_SOURCE 'scripts\install.mjs';" ^
  "  $receipt=& $node.Source $installer --desktop 2>&1;" ^
  "  if ($LASTEXITCODE -ne 0) { throw ($receipt -join [Environment]::NewLine) };" ^
  "  $launcher=Join-Path $env:LOCALAPPDATA 'Programs\HookAI\launch-installed.mjs';" ^
  "  $result=& $node.Source $launcher --open 2>&1;" ^
  "  if ($LASTEXITCODE -ne 0) { throw ($result -join [Environment]::NewLine) };" ^
  "} catch { [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'HookAI Setup', 'OK', 'Error') }"
endlocal

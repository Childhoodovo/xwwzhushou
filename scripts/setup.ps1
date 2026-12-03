# Xiaowawa Assistant - setup launcher
# 1) find Node.js (auto-download a portable copy if missing)
# 2) run scripts/setup.js (interactive wizard)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot

try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }

function Resolve-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $portable = Join-Path $env:LOCALAPPDATA 'xiaowawa-node\node.exe'
  if (Test-Path $portable) { return $portable }

  Write-Host ''
  Write-Host '  Node.js not found. Downloading a portable copy (about 30 MB) ...'
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'ensure-node.ps1')
  if (-not (Test-Path $portable)) {
    Write-Host ''
    Write-Host '  [ERROR] Node.js auto-download failed.'
    Write-Host '  Please install it manually: https://nodejs.org/zh-cn/download'
    return $null
  }
  return $portable
}

$node = Resolve-Node
if (-not $node) {
  Write-Host ''
  Write-Host '  Press Enter to close.'
  [void](Read-Host)
  exit 1
}

$nodeDir = Split-Path -Parent $node
$env:PATH = "$nodeDir;$env:PATH"

& $node (Join-Path $PSScriptRoot 'setup.js')
$code = $LASTEXITCODE

Write-Host ''
if ($code -ne 0) {
  Write-Host '  [ERROR] setup did not finish, see the messages above.'
} else {
  Write-Host '  Done. The console should be open in your browser.'
}
Write-Host '  Press Enter to close.'
[void](Read-Host)
exit $code

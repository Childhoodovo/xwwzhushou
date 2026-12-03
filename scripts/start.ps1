# Xiaowawa Assistant - server launcher
# Finds Node.js, installs dependencies on first run, then starts the server.
$ErrorActionPreference = 'Continue'
$serverDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'server'

try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }

if (-not (Test-Path (Join-Path $serverDir '.env'))) {
  Write-Host ''
  Write-Host '  [ERROR] server\.env not found. Run setup.bat in the folder above first.'
  Write-Host '  Press Enter to close.'
  [void](Read-Host)
  exit 1
}

function Resolve-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $portable = Join-Path $env:LOCALAPPDATA 'xiaowawa-node\node.exe'
  if (Test-Path $portable) { return $portable }
  return $null
}

$node = Resolve-Node
if (-not $node) {
  Write-Host '  [ERROR] Node.js not found. Run setup.bat first.'
  Write-Host '  Press Enter to close.'
  [void](Read-Host)
  exit 1
}

$nodeDir = Split-Path -Parent $node
$env:PATH = "$nodeDir;$env:PATH"

# 服务可能已经被 setup.bat 在后台拉起来了：这时别再开一个抢端口，直接把页面打开
$port = '3000'
$envFile = Join-Path $serverDir '.env'
if (Test-Path $envFile) {
  $hit = Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
  if ($hit) { $port = $hit.Matches[0].Groups[1].Value }
}
$busy = $false
try {
  $client = New-Object Net.Sockets.TcpClient
  $client.Connect('127.0.0.1', [int]$port)
  $busy = $client.Connected
  $client.Close()
} catch { $busy = $false }

if ($busy) {
  Write-Host ''
  Write-Host "  Server is already running: http://localhost:$port"
  Write-Host '  Opening the console in your browser...'
  Start-Process "http://localhost:$port" | Out-Null
  Start-Sleep -Seconds 2
  exit 0
}

Set-Location $serverDir

if (-not (Test-Path (Join-Path $serverDir 'node_modules'))) {
  Write-Host '  Installing dependencies, please wait...'
  & npm.cmd install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) {
    Write-Host '  [ERROR] npm install failed, check your network.'
    Write-Host '  Press Enter to close.'
    [void](Read-Host)
    exit 1
  }
}

& $node (Join-Path $serverDir 'src\server.js')
Write-Host ''
Write-Host '  Server stopped. Press Enter to close.'
[void](Read-Host)
exit 0

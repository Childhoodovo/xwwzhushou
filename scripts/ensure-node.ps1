# Download a portable Node.js (LTS, win-x64) into %LOCALAPPDATA%\xiaowawa-node
# No admin rights required. Called by setup.bat / start.bat when node is missing.
$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:LOCALAPPDATA 'xiaowawa-node'
$exe = Join-Path $dir 'node.exe'
if (Test-Path $exe) {
  Write-Host "  Node.js already available: $exe"
  exit 0
}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Write-Host '  Fetching Node.js version list...'
$index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 60
$item = $index | Where-Object { $_.lts -and ($_.files -contains 'win-x64-zip') } | Select-Object -First 1
if (-not $item) { throw 'Cannot find a Node.js LTS win-x64 build' }

$version = $item.version
$url = "https://nodejs.org/dist/$version/node-$version-win-x64.zip"
$tmp = Join-Path $env:TEMP "xiaowawa-node-$version.zip"

Write-Host "  Downloading Node.js $version ..."
Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing -TimeoutSec 900

New-Item -ItemType Directory -Force -Path $dir | Out-Null
Write-Host '  Extracting...'
Expand-Archive -Path $tmp -DestinationPath $dir -Force

$inner = Join-Path $dir "node-$version-win-x64"
if (Test-Path $inner) {
  Copy-Item (Join-Path $inner '*') $dir -Recurse -Force
  Remove-Item $inner -Recurse -Force
}
Remove-Item $tmp -Force -ErrorAction SilentlyContinue

if (-not (Test-Path $exe)) { throw 'Node.js extraction failed' }
& $exe --version
exit 0

# Xiaowawa Assistant - uninstall
# 1) stop the server and the local agent
# 2) remove autostart (scheduled task / registry Run)
# 3) optionally delete agent config and server data
#
# 用法：
#   uninstall.bat            交互，默认保留配置和数据
#   uninstall.bat -Purge     连配置和数据一起删，不再询问
#   uninstall.bat -DryRun    只显示会做什么，不实际执行
param(
  [switch]$Purge,
  [switch]$DryRun
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$serverDir = Join-Path $root 'server'
$envFile = Join-Path $serverDir '.env'

try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }

function Section($text) {
  Write-Host ''
  Write-Host "  $text" -ForegroundColor Cyan
}

function Done($text) {
  Write-Host "    [OK] $text" -ForegroundColor Green
}

function Skip($text) {
  Write-Host "    [--] $text" -ForegroundColor DarkGray
}

function Warn($text) {
  Write-Host "    [!!] $text" -ForegroundColor Yellow
}

function Read-EnvValue($name, $default) {
  if (-not (Test-Path $envFile)) { return $default }
  $hit = Select-String -Path $envFile -Pattern "^\s*$name\s*=\s*(.*)$" | Select-Object -First 1
  if ($hit) {
    $value = $hit.Matches[0].Groups[1].Value.Trim()
    if ($value) { return $value }
  }
  return $default
}

function Confirm($question, $defaultYes = $false) {
  # 预演时也要走一遍“如果删会怎样”，但不能停在那里等输入
  if ($Purge -or $DryRun) { return $true }
  $suffix = if ($defaultYes) { '[Y/n]' } else { '[y/N]' }
  $answer = (Read-Host "    $question $suffix").Trim().ToLower()
  if (-not $answer) { return $defaultYes }
  return $answer -eq 'y' -or $answer -eq 'yes'
}

function Remove-PathSafely($path) {
  if (-not $path -or -not (Test-Path $path)) { return $false }
  if ($DryRun) {
    Done "（预演）会删除 $path"
    return $true
  }
  try {
    Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
    Done "已删除 $path"
    return $true
  } catch {
    Warn "删除失败：$path（$($_.Exception.Message)）"
    return $false
  }
}

Write-Host ''
Write-Host '  小蛙蛙助手 · 卸载' -ForegroundColor White
Write-Host '  ----------------------------------------' -ForegroundColor DarkGray
if ($DryRun) { Warn '预演模式：只显示动作，不会真的停止或删除' }

# ---------- 1. 停服务 ----------
Section '1/4  停止服务'
$port = Read-EnvValue 'PORT' '3000'
$stoppedPids = @()
$serverProcs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -match 'server[\\/]src[\\/]server\.js' })

if ($serverProcs.Count -gt 0) {
  foreach ($proc in $serverProcs) {
    if ($DryRun) {
      $stoppedPids += $proc.ProcessId
      Done "（预演）会停止服务进程 PID $($proc.ProcessId)"
    }
    else {
      try {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
        $stoppedPids += $proc.ProcessId
        Done "已停止服务进程 PID $($proc.ProcessId)"
      } catch {
        Warn "停止 PID $($proc.ProcessId) 失败：$($_.Exception.Message)"
      }
    }
  }
} else {
  Skip '没有发现正在运行的服务进程'
}

# 兜底：端口还被占着（比如被 pm2/nssm 拉起），按端口找进程
Start-Sleep -Milliseconds 500
$listener = Get-NetTCPConnection -LocalPort ([int]$port) -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener -and ($stoppedPids -contains $listener.OwningProcess)) {
  Skip "端口 $port 由上面那个进程占用，不重复处理"
} elseif ($listener) {
  if ($DryRun) {
    Done "（预演）会停止占用端口 $port 的进程 PID $($listener.OwningProcess)"
  } else {
    try {
      Stop-Process -Id $listener.OwningProcess -Force -ErrorAction Stop
      Done "已停止占用端口 $port 的进程 PID $($listener.OwningProcess)"
    } catch {
      Warn "端口 $port 仍被占用，进程 $($listener.OwningProcess) 停不掉，请手动处理"
    }
  }
}

# ---------- 2. 停助手 + 删自启 ----------
Section '2/4  停止本机助手 / 删除开机自启'
$agentProcs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -match 'xwwzhushou-agent\.js.*run' })

if ($agentProcs.Count -gt 0) {
  foreach ($proc in $agentProcs) {
    if ($DryRun) { Done "（预演）会停止助手进程 PID $($proc.ProcessId)" }
    else {
      try {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
        Done "已停止助手进程 PID $($proc.ProcessId)"
      } catch {
        Warn "停止助手 PID $($proc.ProcessId) 失败：$($_.Exception.Message)"
      }
    }
  }
} else {
  Skip '没有发现正在运行的助手进程'
}

& schtasks.exe /Query /TN 'XwwzhushouAgent' 2>$null | Out-Null
$taskExists = ($LASTEXITCODE -eq 0)
if ($taskExists) {
  if ($DryRun) { Done '（预演）会删除计划任务 XwwzhushouAgent' }
  else {
    & schtasks.exe /Delete /TN 'XwwzhushouAgent' /F 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { Done '已删除计划任务 XwwzhushouAgent' } else { Warn '计划任务 XwwzhushouAgent 删除失败' }
  }
} else {
  Skip '没有计划任务 XwwzhushouAgent'
}

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runEntry = Get-ItemProperty -Path $runKey -Name 'XwwzhushouAgent' -ErrorAction SilentlyContinue
if ($runEntry) {
  if ($DryRun) { Done '（预演）会删除启动项 HKCU\...\Run\XwwzhushouAgent' }
  else {
    Remove-ItemProperty -Path $runKey -Name 'XwwzhushouAgent' -ErrorAction SilentlyContinue
    Done '已删除启动项 HKCU\...\Run\XwwzhushouAgent'
  }
} else {
  Skip '没有注册表启动项 XwwzhushouAgent'
}

# ---------- 3. 助手配置 ----------
Section '3/4  助手配置（可选）'
$agentDirs = @()
if ($env:XWWZHUSHOU_AGENT_HOME) { $agentDirs += $env:XWWZHUSHOU_AGENT_HOME }
if ($env:ProgramData) { $agentDirs += (Join-Path $env:ProgramData 'xwwzhushou-agent') }
if ($env:USERPROFILE) { $agentDirs += (Join-Path $env:USERPROFILE '.xwwzhushou-agent') }
$agentDirs = $agentDirs | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

if (-not $agentDirs) {
  Skip '没有找到助手配置目录'
} else {
  Write-Host "    助手配置目录：" -ForegroundColor DarkGray
  foreach ($dir in $agentDirs) { Write-Host "      $dir" -ForegroundColor DarkGray }
  Warn '里面有已配对的 token，删掉后这台电脑需要重新配对'
  if (Confirm '删除这些助手配置？') {
    foreach ($dir in $agentDirs) { Remove-PathSafely $dir | Out-Null }
  } else {
    Skip '已保留助手配置'
  }
}

# ---------- 4. 服务端数据 ----------
Section '4/4  服务端配置与数据（可选）'
$dataDir = Read-EnvValue 'LOCAL_DATA_DIR' (Join-Path $serverDir 'data')
if ($dataDir -and -not [System.IO.Path]::IsPathRooted($dataDir)) {
  $dataDir = Join-Path $serverDir $dataDir
}

$serverTargets = @()
if (Test-Path $envFile) { $serverTargets += $envFile }
if ($dataDir -and (Test-Path $dataDir)) { $serverTargets += $dataDir }
$logDir = Join-Path $serverDir 'logs'
if (Test-Path $logDir) { $serverTargets += $logDir }

if (-not $serverTargets) {
  Skip '没有找到 .env / 数据目录 / 日志'
} else {
  Write-Host "    将处理：" -ForegroundColor DarkGray
  foreach ($item in $serverTargets) { Write-Host "      $item" -ForegroundColor DarkGray }
  Warn 'data.enc 和 .key 删了就找不回来了（用户、绑定、记录都在里面），需要备份请先拷走'
  if (Confirm '删除服务端配置和数据？') {
    foreach ($item in $serverTargets) { Remove-PathSafely $item | Out-Null }
  } else {
    Skip '已保留服务端配置和数据'
  }
}

Write-Host ''
Write-Host '  ----------------------------------------' -ForegroundColor DarkGray
if ($DryRun) {
  Write-Host '  预演结束，什么都没有改动。' -ForegroundColor White
} else {
  Write-Host '  卸载完成。' -ForegroundColor White
  Write-Host '  程序文件（server / agent / web / scripts）没有动，需要的话直接删整个文件夹。' -ForegroundColor DarkGray
  Write-Host '  想重新安装：双击 setup.bat' -ForegroundColor DarkGray
}
Write-Host ''

# 双击运行时窗口会立刻关掉，停一下让人看到结果；带参数跑（-Purge）就不停
if (-not $DryRun -and -not $Purge) {
  Write-Host '  按回车关闭窗口。' -ForegroundColor DarkGray
  [void](Read-Host)
}

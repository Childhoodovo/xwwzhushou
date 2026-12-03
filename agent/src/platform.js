const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

/**
 * 系统探测与 PowerShell 调用。
 *
 * 所有脚本统一走 -EncodedCommand（UTF-16LE base64）：
 * Win10 / Win11、中英文系统下引号和中文都不会被 shell 改写，是最稳的调用方式。
 * 脚本开头强制 UTF-8 输出，避免 GBK 乱码。
 */

const PS_HEADER = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8'
].join('\n');

function runPowerShell(script, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('当前不是 Windows 系统'));
      return;
    }
    const encoded = Buffer.from(`${PS_HEADER}\n${script}`, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch (error) { /* ignore */ }
      reject(new Error(`PowerShell 执行超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `PowerShell 退出码 ${code}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

/** 系统信息 + 会话号 + PowerShell 版本 + 机器唯一标识，一次拿到 */
async function detect() {
  const release = os.release();
  const build = Number(release.split('.')[2] || 0);
  const base = {
    os: `${os.type()} ${release}`,
    osName: build >= 22000 ? 'Win11' : 'Win10',
    build: String(build || ''),
    arch: process.arch,
    hostname: os.hostname(),
    username: process.env.USERNAME || '',
    sessionId: -1,
    powershell: '',
    caption: '',
    machineGuid: ''
  };

  if (process.platform !== 'win32') return { ...base, capabilities: [] };

  try {
    const script = [
      '$os = Get-CimInstance Win32_OperatingSystem',
      "$sid = (Get-Process -Id $PID).SessionId",
      '$ps = $PSVersionTable.PSVersion.ToString()',
      "$guid = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid -ErrorAction SilentlyContinue).MachineGuid",
      "@{ caption=$os.Caption; build=[string]$os.BuildNumber; sessionId=[int]$sid; ps=$ps; guid=[string]$guid } | ConvertTo-Json -Compress"
    ].join('\n');
    const raw = await runPowerShell(script, { timeoutMs: 15000 });
    const parsed = JSON.parse(raw);
    base.sessionId = Number(parsed.sessionId);
    base.powershell = String(parsed.ps || '');
    base.caption = String(parsed.caption || '');
    base.machineGuid = String(parsed.guid || '');
    if (parsed.build) base.build = String(parsed.build);
  } catch (error) {
    base.detectError = error.message;
  }

  const gui = base.sessionId !== 0;
  base.capabilities = [
    'sys.info',
    'dir.list',
    'file.read',
    ...(gui ? ['app.open', 'file.open', 'screenshot'] : []),
    ...(process.env.XWWZHUSHOU_AGENT_ALLOW_SHELL === '1' ? ['shell.run'] : [])
  ];
  return base;
}

/** 机器指纹：主机名 + MachineGuid，重装系统后也不会和别的机器混 */
function machineFingerprint(info) {
  const raw = `${info.hostname || os.hostname()}|${info.machineGuid || ''}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

module.exports = {
  runPowerShell,
  detect,
  machineFingerprint
};

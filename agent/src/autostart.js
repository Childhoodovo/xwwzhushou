const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { dataDir } = require('./config');
const { runPowerShell } = require('./platform');

/**
 * 开机自启。
 *
 * 首选：计划任务「登录时运行 + 最高权限」，配一个 vbs 启动器把黑框藏起来。
 * 但建「登录时运行」的任务本身要管理员权限（非管理员会报"拒绝访问"），
 * 所以按三级降级：
 *   1. 计划任务 + 最高权限（管理员）
 *   2. 计划任务 + 普通权限（管理员，但不需要提权运行）
 *   3. 当前用户的注册表 Run 启动项（普通账号也能写，重启后仍会拉起）
 *
 * 为什么不用 Windows 服务：服务跑在 Session 0，打不开 GUI 软件、截不了屏。
 */

const TASK_NAME = 'XwwzhushouAgent';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

function entryPath() {
  return path.join(__dirname, '..', 'bin', 'xwwzhushou-agent.js');
}

function vbsPath() {
  return path.join(dataDir(), 'start-agent.vbs');
}

function writeLauncher() {
  const nodeExe = process.execPath;
  const entry = entryPath();
  const content = [
    "' 由 xwwzhushou-agent 生成：静默启动本地助手",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run """${nodeExe}"" ""${entry}"" run", 0, False`
  ].join('\r\n');
  fs.writeFileSync(vbsPath(), content, 'utf8');
  return vbsPath();
}

function runCmd(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || stdout.trim() || `${bin} 退出码 ${code}`));
    });
  });
}

async function installViaTask(launcher, elevated) {
  const args = [
    '/Create',
    '/TN', TASK_NAME,
    '/TR', `wscript.exe "${launcher}"`,
    '/SC', 'ONLOGON',
    '/F'
  ];
  if (elevated) args.push('/RL', 'HIGHEST');
  await runCmd('schtasks.exe', args);
}

async function installViaRegistry(launcher) {
  await runCmd('reg.exe', [
    'add', RUN_KEY,
    '/v', TASK_NAME,
    '/t', 'REG_SZ',
    '/d', `wscript.exe "${launcher}"`,
    '/f'
  ]);
}

async function install() {
  const launcher = writeLauncher();

  try {
    await installViaTask(launcher, true);
    return { taskName: TASK_NAME, launcher, mode: 'task', elevated: true };
  } catch (highestError) {
    try {
      await installViaTask(launcher, false);
      return { taskName: TASK_NAME, launcher, mode: 'task', elevated: false, warning: highestError.message };
    } catch (taskError) {
      // 非管理员建不了登录任务：退到当前用户的启动项，重启后照样拉起
      await installViaRegistry(launcher);
      return { taskName: TASK_NAME, launcher, mode: 'registry', elevated: false, warning: taskError.message };
    }
  }
}

/**
 * 有没有一个 `xwwzhushou-agent.js run` 的 node 进程在跑。
 *
 * 启动器是隐藏的，光看"命令执行成功"不代表助手真的起来了，
 * 所以启动后要看进程，这才是"常驻"的硬证据。
 */
async function isRunning() {
  try {
    const out = await runPowerShell(
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
      "Where-Object { $_.CommandLine -like '*xwwzhushou-agent.js*run*' } | " +
      'Select-Object -First 1 -ExpandProperty ProcessId'
    );
    return Boolean(String(out || '').trim());
  } catch (error) {
    return false;
  }
}

/**
 * 结束正在跑的助手进程。
 *
 * 重新配对后旧 token 已经失效，但旧进程可能还没收到 401，
 * 这时 start() 会以为"已经在跑"而不拉新的，最后变成谁都不跑。
 * 升级时也一样：先停掉旧的，才能让新代码生效。
 */
async function stop() {
  try {
    await runPowerShell(
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
      "Where-Object { $_.CommandLine -like '*xwwzhushou-agent.js*run*' } | " +
      'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'
    );
  } catch (error) {
    // 停不掉就算了，后面 start() 还有一次判断
  }
  try {
    await runCmd('schtasks.exe', ['/End', '/TN', TASK_NAME]);
  } catch (error) {
    // 没有计划任务很正常
  }
  return true;
}

async function waitForRunning(attempts = 6) {
  for (let index = 0; index < attempts; index += 1) {
    if (await isRunning()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function start() {
  // 已经在跑就别再拉一个，两个进程会抢同一批命令
  if (await isRunning()) return true;

  try {
    await runCmd('schtasks.exe', ['/Run', '/TN', TASK_NAME]);
    if (await waitForRunning(3)) return true;
  } catch (error) {
    // 没有计划任务（注册表模式），继续走下面的启动器
  }

  try {
    const child = spawn('wscript.exe', [vbsPath()], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch (spawnError) {
    return false;
  }

  return waitForRunning();
}

async function status() {
  try {
    const out = await runCmd('schtasks.exe', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST']);
    return { installed: true, mode: 'task', detail: out };
  } catch (error) {
    try {
      const out = await runCmd('reg.exe', ['query', RUN_KEY, '/v', TASK_NAME]);
      return { installed: true, mode: 'registry', detail: out };
    } catch (regError) {
      return { installed: false, detail: error.message };
    }
  }
}

async function remove() {
  let removed = false;
  try {
    await runCmd('schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F']);
    removed = true;
  } catch (error) {
    // 没建过就算了
  }
  try {
    await runCmd('reg.exe', ['delete', RUN_KEY, '/v', TASK_NAME, '/f']);
    removed = true;
  } catch (error) {
    // 同上
  }
  return removed;
}

module.exports = { TASK_NAME, install, start, stop, status, remove, isRunning, vbsPath };

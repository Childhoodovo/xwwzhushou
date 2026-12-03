const { runPowerShell } = require('./platform');
const logger = require('./logger');

/**
 * 桌面 UI 操作（鼠标 / 键盘 / 窗口）。
 *
 * 微信这类客户端没有可调用的接口，只能像人一样：把窗口摆到固定位置，
 * 点搜索框、粘贴名字、回车进会话、粘贴内容、回车发送。
 *
 * 注意：这里刻意不加载 System.Windows.Forms，也不和抓屏写在同一段脚本里——
 * 「Forms + CopyFromScreen」会被杀软当成截屏木马直接拦掉（实测过）。
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const WIN32 = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class XwwzhushouWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flag, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
}
"@
[XwwzhushouWin]::SetProcessDPIAware() | Out-Null
`;

/**
 * 用户最后一次输入（鼠标/键盘）距今多少毫秒。
 *
 * 用来判断"人是不是正在用电脑"：正在打字的时候把键盘焦点抢走，
 * 用户打一半的字就会落到微信搜索框里，比发错人还难解释。
 */
async function userIdleMs() {
  const script = [
    WIN32,
    '$li = New-Object XwwzhushouWin+LASTINPUTINFO',
    '$li.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($li)',
    '[XwwzhushouWin]::GetLastInputInfo([ref]$li) | Out-Null',
    'Write-Output ([int64]([XwwzhushouWin]::GetTickCount()) - [int64]$li.dwTime)'
  ].join('\n');
  try {
    const out = String(await runPowerShell(script, { timeoutMs: 15000 })).trim();
    const value = Number(out);
    return Number.isFinite(value) ? value : 0;
  } catch (error) {
    return 0;
  }
}

function psString(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
}

async function sendKeys(keys) {
  await runPowerShell([
    "$shell = New-Object -ComObject WScript.Shell",
    `$shell.SendKeys(${psString(keys)})`
  ].join('\n'), { timeoutMs: 15000 });
}

async function pasteText(text) {
  await runPowerShell([
    `Set-Clipboard -Value ${psString(text)}`,
    '$shell = New-Object -ComObject WScript.Shell',
    "Start-Sleep -Milliseconds 120",
    "$shell.SendKeys('^v')"
  ].join('\n'), { timeoutMs: 15000 });
}

async function clickAt(x, y) {
  await runPowerShell([
    WIN32,
    `[XwwzhushouWin]::SetCursorPos(${Number(x)}, ${Number(y)}) | Out-Null`,
    'Start-Sleep -Milliseconds 120',
    '[XwwzhushouWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)',
    'Start-Sleep -Milliseconds 60',
    '[XwwzhushouWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)',
    'Write-Output ok'
  ].join('\n'), { timeoutMs: 15000 });
}

/** 微信主窗口句柄；窗口收在托盘里时先用全局热键唤出来 */
async function findWechatWindow() {
  // 微信 3.x 进程名是 WeChat，4.x 是 Weixin，两个都认
  const query = [
    "$p = Get-Process | Where-Object { $_.ProcessName -match '^(WeChat|Weixin)$' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
    'if ($p) { Write-Output $p.MainWindowHandle } else { Write-Output 0 }'
  ].join('\n');

  let handle = String(await runPowerShell(query, { timeoutMs: 15000 })).trim();
  if (handle && handle !== '0') return Number(handle);

  // 收在托盘时，Ctrl+Alt+W 是微信默认的「打开微信」热键
  logger.info('微信窗口不在前台，尝试用全局热键唤出');
  await sendKeys('^%w');
  await sleep(2500);

  handle = String(await runPowerShell(query, { timeoutMs: 15000 })).trim();
  return handle && handle !== '0' ? Number(handle) : 0;
}

async function placeWechatWindow(handle, width = 1200, height = 800) {
  await runPowerShell([
    WIN32,
    `[XwwzhushouWin]::ShowWindow([IntPtr]${handle}, 9) | Out-Null`,
    `[XwwzhushouWin]::SetWindowPos([IntPtr]${handle}, [IntPtr]::Zero, 0, 0, ${width}, ${height}, 0x0040) | Out-Null`,
    `[XwwzhushouWin]::SetForegroundWindow([IntPtr]${handle}) | Out-Null`,
    'Write-Output ok'
  ].join('\n'), { timeoutMs: 15000 });
  await sleep(600);
}

/**
 * 只把微信唤到前台，不搬窗口、不动鼠标。
 *
 * 老流程会把窗口摆到 (0,0) 拉到 1200x800 再按固定坐标点搜索框，
 * 用户的布局每次被打乱、鼠标还会被抢走。现在改成 Ctrl+F 走键盘，
 * 既不需要坐标，也不需要碰鼠标指针。
 */
async function focusWechatWindow(handle) {
  await runPowerShell([
    WIN32,
    `[XwwzhushouWin]::ShowWindow([IntPtr]${handle}, 9) | Out-Null`,
    `[XwwzhushouWin]::SetForegroundWindow([IntPtr]${handle}) | Out-Null`,
    'Write-Output ok'
  ].join('\n'), { timeoutMs: 15000 });
  await sleep(500);
}

/** 读剪贴板纯文本（非文本内容返回空串，调用方据此决定要不要恢复） */
async function readClipboardText() {
  try {
    return String(await runPowerShell('Get-Clipboard -Raw', { timeoutMs: 10000 }));
  } catch (error) {
    return '';
  }
}

async function writeClipboardText(text) {
  try {
    await runPowerShell(`Set-Clipboard -Value ${psString(text)}`, { timeoutMs: 10000 });
    return true;
  } catch (error) {
    return false;
  }
}

// 用户最近 1.2 秒内动过键盘/鼠标就先别抢焦点：正打字时被夺走焦点最招人烦
const MIN_IDLE_MS = 1200;

/**
 * 给微信某个联系人发一条消息。
 *
 * 全程不用鼠标：Ctrl+F 聚焦搜索框（微信 PC 端通用快捷键），
 * 不移动窗口、不改窗口大小、不移动鼠标指针，只在发送的那一两秒占用前台焦点。
 *
 * 注意：不能靠回车选中搜索结果——搜不到时会落到当前会话，把消息发错人
 * （实测踩过一次：消息发进了群）。所以进会话后要校验一遍，不通过就中止。
 */
async function sendWechatMessage(contact, message, { dryRun = false } = {}) {
  const who = String(contact || '').trim();
  const text = String(message || '').trim();
  if (!who) throw new Error('没说要发给谁');
  if (!text && !dryRun) throw new Error('没说发什么');

  const idle = await userIdleMs();
  if (idle < MIN_IDLE_MS) {
    throw new Error(`你正在用电脑（${Math.round(idle)}ms 前还有输入），等手停下来再让我发，免得抢走你的键鼠`);
  }

  const handle = await findWechatWindow();
  if (!handle) {
    throw new Error('微信没在运行，先让我打开微信（app.open 微信）再发消息');
  }

  // 粘贴发消息会占用剪贴板，先备份，结束后还给用户
  const clipboardBackup = await readClipboardText();

  try {
    await focusWechatWindow(handle);

    // 1) 键盘唤出搜索框（不点鼠标），搜联系人
    await sendKeys('^f');
    await sleep(500);
    await sendKeys('^a');
    await pasteText(who);
    await sleep(1500);

    // 2) 回车打开第一个搜索结果
    await sendKeys('{ENTER}');
    await sleep(1300);

    // 3) 关键校验：确认真的进了这个会话，否则绝不发送。
    //    进会话后搜索框会被清空、焦点落到输入框；没进的话焦点还在搜索框里，
    //    「全选 + 复制」就能把联系人名复制回剪贴板。
    const MARKER = '__XWWZHUSHOU_CLIP_EMPTY__';
    await runPowerShell(`Set-Clipboard -Value '${MARKER}'`);
    await sendKeys('^a');
    await sleep(120);
    await sendKeys('^c');
    await sleep(300);
    const leftover = String(await runPowerShell('Get-Clipboard')).trim();
    if (leftover === who) {
      await sendKeys('{ESC}');
      throw new Error(`微信里没找到联系人「${who}」，已停止发送，避免发错人`);
    }

    if (dryRun) {
      return `已进入「${who}」的会话（试运行，未发送）`;
    }

    // 4) 进会话后焦点就在输入框，不用再点：全选覆盖可能残留的草稿，再回车发送
    await sendKeys('^a');
    await sleep(150);
    await pasteText(text);
    await sleep(400);
    await sendKeys('{ENTER}');
    await sleep(500);
  } finally {
    if (clipboardBackup) await writeClipboardText(clipboardBackup);
  }

  logger.info(`微信消息已发送：${who}`);
  return `已在微信给「${who}」发送：「${text}」`;
}

/**
 * 微信进程 + 主窗口快照。微信 3.x 进程名是 WeChat，4.x 是 Weixin，两个都得认。
 */
async function wechatSnapshot() {
  const script = [
    "$list = Get-Process | Where-Object { $_.ProcessName -match '^(WeChat|Weixin)$' } | ForEach-Object {",
    '  [pscustomobject]@{ pid = $_.Id; hwnd = [int64]$_.MainWindowHandle; title = [string]$_.MainWindowTitle; path = [string]$_.Path }',
    '}',
    '$list | ConvertTo-Json -Compress'
  ].join('\n');
  try {
    const raw = String(await runPowerShell(script, { timeoutMs: 15000 })).trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return (Array.isArray(parsed) ? parsed : [parsed])
      .filter(Boolean)
      .map((item) => ({
        pid: Number(item.pid) || 0,
        hwnd: Number(item.hwnd) || 0,
        title: String(item.title || ''),
        path: String(item.path || '')
      }));
  } catch (error) {
    logger.warn(`查询微信进程失败：${error.message}`);
    return [];
  }
}

/** 找微信可执行文件：优先用正在运行的进程路径，其次读注册表安装目录 */
async function findWechatExe(hintPath) {
  if (hintPath && /\.exe$/i.test(hintPath)) return hintPath;
  const script = [
    '$cands = @()',
    "$keys = @('HKCU:\\Software\\Tencent\\WeChat','HKLM:\\SOFTWARE\\WOW6432Node\\Tencent\\WeChat','HKLM:\\SOFTWARE\\Tencent\\WeChat',",
    "  'HKCU:\\Software\\Tencent\\Weixin','HKLM:\\SOFTWARE\\WOW6432Node\\Tencent\\Weixin','HKLM:\\SOFTWARE\\Tencent\\Weixin')",
    'foreach ($k in $keys) {',
    '  $v = Get-ItemProperty $k -ErrorAction SilentlyContinue',
    '  if (-not $v) { continue }',
    '  foreach ($dir in @($v.InstallPath, $v.InstallDir, $v.Install)) {',
    '    if (-not $dir) { continue }',
    '    $cands += (Join-Path $dir "WeChat.exe")',
    '    $cands += (Join-Path $dir "Weixin.exe")',
    '  }',
    '}',
    '$hit = $cands | Where-Object { Test-Path $_ } | Select-Object -First 1',
    'if ($hit) { Write-Output $hit } else { Write-Output "" }'
  ].join('\n');
  try {
    const raw = String(await runPowerShell(script, { timeoutMs: 20000 })).trim();
    return raw || '';
  } catch (error) {
    logger.warn(`查找微信安装路径失败：${error.message}`);
    return '';
  }
}

/**
 * 新开一个微信登录窗口，而不是把已登录的微信切到前台。
 *
 * 为什么要分情况：直接 Start-Process 时，微信若已在运行，
 * 大多数版本只会把现有窗口提到前台（这正是用户抱怨的行为）。
 * 所以这里拿前后两次的窗口句柄做差集，只有真的多出一个窗口才算成功，
 * 否则如实报「这个版本开不了第二个登录窗口」，绝不假装开好了。
 */
async function openWechatLogin() {
  const before = await wechatSnapshot();
  const beforeHandles = new Set(before.filter((item) => item.hwnd).map((item) => item.hwnd));
  const runningExe = (before.find((item) => /\.exe$/i.test(item.path)) || {}).path || '';
  const exe = await findWechatExe(runningExe);
  if (!exe) throw new Error('这台电脑上没找到微信，先装好微信或者告诉我它的安装路径');

  await runPowerShell(`Start-Process -FilePath ${psString(exe)}`, { timeoutMs: 20000 });
  await sleep(4000);

  const after = await wechatSnapshot();
  const fresh = after.filter((item) => item.hwnd && !beforeHandles.has(item.hwnd));
  if (fresh.length) {
    logger.info(`微信新开窗口：${fresh.map((item) => item.title || item.pid).join(' / ')}`);
    return `已新开一个微信登录窗口（${fresh[0].title || '微信'}），用手机扫码登录，不会影响你原来的微信`;
  }
  if (!before.length) return '已打开微信，用手机扫码登录';
  throw new Error('微信已经在运行，这个版本没能开出第二个登录窗口；要登录另一个账号，先在当前微信里「退出登录」或让我先关掉微信');
}

module.exports = {
  sendWechatMessage,
  sendKeys,
  pasteText,
  clickAt,
  findWechatWindow,
  placeWechatWindow,
  focusWechatWindow,
  userIdleMs,
  openWechatLogin
};

const fs = require('fs');
const path = require('path');
const { dataDir } = require('./config');
const { runPowerShell } = require('./platform');

/**
 * 按窗口截图 / 窗口内定位 / 点击。
 *
 * 为什么不用全屏截图：用户要的是"只看向日葵这个页面"，
 * 全屏 CopyFromScreen 拿到的是屏幕像素，窗口被挡住、最小化、或者只露出半截就截不全。
 *
 * 底层做法和 OBS 的「窗口捕获」同源：
 *   PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT=2)
 * 由 DWM 把窗口内容单独渲染一遍，**窗口在前台、被遮挡、在后台都能拿到完整画面**。
 * 实测向日葵（AweSun）窗口在后台被遮挡时依然能截出完整界面。
 *
 * Windows.Graphics.Capture 效果更接近 OBS，但要在 PowerShell 里搬 WinRT 的异步接口，
 * 收益不明显，先不引入。
 */

const WIN32_CAP = `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class XwwzhushouWinCap {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flag, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool alt);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
"@
[XwwzhushouWinCap]::SetProcessDPIAware() | Out-Null
`;

function psString(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
}

/** 选窗口：进程名或窗口标题包含关键字即可（不区分大小写） */
function windowPicker(keyword) {
  return [
    `$kw = ${psString(keyword)}`,
    '$hit = Get-Process | Where-Object {',
    '  $_.MainWindowHandle -ne 0 -and (',
    "    ($_.ProcessName -like ('*' + $kw + '*')) -or ($_.MainWindowTitle -like ('*' + $kw + '*'))",
    '  )',
    '} | Sort-Object { $_.MainWindowTitle.Length } -Descending | Select-Object -First 1',
    "if (-not $hit) { Write-Output 'NOT_FOUND'; exit 0 }",
    '$h = $hit.MainWindowHandle',
    '$rect = New-Object XwwzhushouWinCap+RECT',
    '[XwwzhushouWinCap]::GetWindowRect($h, [ref]$rect) | Out-Null',
    '$w = $rect.Right - $rect.Left',
    '$ht = $rect.Bottom - $rect.Top',
    "if ($w -le 0 -or $ht -le 0) { Write-Output 'BAD_RECT'; exit 0 }"
  ].join('\n');
}

function shotDir() {
  const dir = path.join(dataDir(), 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 截一个窗口。
 * @returns {Promise<{file:string, title:string, width:number, height:number, bytes:number}>}
 */
async function captureWindow(keyword, { maxWidth = 1600, quality = 78, png = false } = {}) {
  const file = path.join(shotDir(), `win-${Date.now()}${png ? '.png' : '.jpg'}`);
  const target = file.replace(/'/g, "''");
  const outWidth = Math.max(1, Math.min(Number(maxWidth) || 1600, 4000));

  const script = [
    WIN32_CAP,
    windowPicker(keyword),
    '$bmp = New-Object System.Drawing.Bitmap $w, $ht',
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    '$g.Clear([System.Drawing.Color]::Black)',
    '$hdc = $g.GetHdc()',
    '$ok = [XwwzhushouWinCap]::PrintWindow($h, $hdc, 2)',
    '$g.ReleaseHdc($hdc)',
    '$g.Dispose()',
    `$outW = [Math]::Min($w, ${outWidth})`,
    '$outH = [Math]::Max(1, [int]($ht * $outW / $w))',
    '$out = $bmp',
    'if ($outW -ne $w) {',
    '  $out = New-Object System.Drawing.Bitmap $outW, $outH',
    '  $og = [System.Drawing.Graphics]::FromImage($out)',
    '  $og.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '  $og.DrawImage($bmp, 0, 0, $outW, $outH)',
    '  $og.Dispose()',
    '}',
    png
      ? `$out.Save('${target}', [System.Drawing.Imaging.ImageFormat]::Png)`
      : [
        '$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" }',
        '$ps = New-Object System.Drawing.Imaging.EncoderParameters 1',
        `$ps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, ${Number(quality) || 78})`,
        `$out.Save('${target}', $codec, $ps)`
      ].join('\n'),
    '$bmp.Dispose(); if ($out -ne $bmp) { $out.Dispose() }',
    `$len = (Get-Item '${target}').Length`,
    '$info = "OK|" + $h + "|" + $hit.ProcessName + "|" + $hit.MainWindowTitle + "|" + $rect.Left + "|" + $rect.Top + "|" + $w + "|" + $ht + "|" + $outW + "|" + $outH + "|" + $len',
    'Write-Output $info'
  ].join('\n');

  const raw = String(await runPowerShell(script, { timeoutMs: 30000 })).trim();
  if (raw === 'NOT_FOUND') throw new Error(`没找到标题或进程名包含「${keyword}」的窗口，先把它打开再试`);
  if (raw === 'BAD_RECT') throw new Error(`窗口「${keyword}」现在是最小化状态，先恢复窗口再截`);
  if (!raw.startsWith('OK|')) throw new Error(`窗口截图失败：${raw.slice(0, 200)}`);

  const [, hwnd, processName, title, left, top, width, height, outW, outH, bytes] = raw.split('|');
  return {
    file,
    hwnd: Number(hwnd),
    process: processName,
    title,
    left: Number(left),
    top: Number(top),
    width: Number(width),
    height: Number(height),
    outWidth: Number(outW),
    outHeight: Number(outH),
    bytes: Number(bytes)
  };
}

// 注意：这里必须用数组拼接而不是模板字符串——PowerShell 的制表符是 "`t"，
// 那个反引号会把 JS 模板字符串提前截断（之前就栽在这）。
const OCR_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
  '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]',
  '$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]',
  '',
  // 结果类型必须显式传入：WinRT 对象的 GetType().GenericTypeArguments 在 .NET Framework 下是空的，
  // 从对象上推断泛型参数会直接抛 "值不能为 null"（踩过）。
  'function Await($operation, $resultType) {',
  '  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {',
  "    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1",
  '  } | Select-Object -First 1',
  '  $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))',
  '  $task.Wait(-1) | Out-Null',
  '  return $task.Result',
  '}',
  '',
  '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  "if (-not $engine) { Write-Output 'NO_OCR_ENGINE'; exit 0 }",
  '$sf = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync(FILE_PATH)) ([Windows.Storage.StorageFile])',
  '$stream = Await ($sf.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  '$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  '',
  'foreach ($line in $result.Lines) {',
  '  $x = [int]::MaxValue; $y = [int]::MaxValue; $r = 0; $b = 0',
  '  foreach ($word in $line.Words) {',
  '    $br = $word.BoundingRect',
  '    if ($br.X -lt $x) { $x = [int]$br.X }',
  '    if ($br.Y -lt $y) { $y = [int]$br.Y }',
  '    if (($br.X + $br.Width) -gt $r) { $r = [int]($br.X + $br.Width) }',
  '    if (($br.Y + $br.Height) -gt $b) { $b = [int]($br.Y + $br.Height) }',
  '  }',
  '  if ($x -eq [int]::MaxValue) { continue }',
  '  Write-Output ((@("LINE", $line.Text, $x, $y, ($r - $x), ($b - $y))) -join "`t")',
  '}',
  'Write-Output ((@("SIZE", $bitmap.PixelWidth, $bitmap.PixelHeight)) -join "`t")'
].join('\n');

/** 对一张已经落盘的图片做 OCR，返回带屏幕坐标的行 */
async function ocrFile(file, { origin = { left: 0, top: 0 }, scale = 1, limit = 60 } = {}) {
  const script = OCR_SCRIPT.replace('FILE_PATH', psString(file));
  const raw = String(await runPowerShell(script, { timeoutMs: 60000 }));
  if (raw.includes('NO_OCR_ENGINE')) throw new Error('这台电脑没装系统 OCR 语言包，认不出屏幕文字');

  // 图片可能被缩过（窗口很宽时），OCR 拿到的是图片坐标，要按比例还原成窗口像素
  const toWindowPx = (value) => Math.round(value / scale);

  let imageSize = null;
  const lines = [];
  raw.split(/\r?\n/).forEach((row) => {
    const parts = row.split('\t');
    if (parts[0] === 'SIZE' && parts.length >= 3) {
      imageSize = { width: Number(parts[1]), height: Number(parts[2]) };
      return;
    }
    if (parts[0] === 'LINE' && parts.length >= 6) {
      const text = String(parts[1] || '').trim();
      if (!text) return;
      lines.push({
        text,
        left: origin.left + toWindowPx(Number(parts[2] || 0)),
        top: origin.top + toWindowPx(Number(parts[3] || 0)),
        width: toWindowPx(Number(parts[4] || 0)),
        height: toWindowPx(Number(parts[5] || 0))
      });
    }
  });

  return { lines: lines.slice(0, Math.max(10, Math.min(Number(limit) || 60, 200))), imageSize };
}

/**
 * 截图并从图里认出文字，返回带**屏幕绝对坐标**的行。
 *
 * 模型看不到图片，只能靠这份文字 + 坐标去决定点哪里，
 * 所以这里直接把窗口左上角坐标加进去，省掉模型自己换算。
 */
async function ocrWindow(keyword, { limit = 60 } = {}) {
  const shot = await captureWindow(keyword, { maxWidth: 4000, png: true });
  const scale = shot.outWidth && shot.width ? shot.outWidth / shot.width : 1;
  const parsed = await ocrFile(shot.file, {
    origin: { left: shot.left, top: shot.top },
    scale,
    limit
  });

  return {
    window: shot.title,
    process: shot.process,
    file: shot.file,
    hwnd: shot.hwnd,
    imageSize: parsed.imageSize,
    windowSize: { width: shot.width, height: shot.height },
    origin: { left: shot.left, top: shot.top },
    lines: parsed.lines
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 在窗口里按文字定位后点击（可以带偏移，比如点文字右边那个图标）。
 *
 * 默认以文字框**左上角**为基准：模型只会说"右边一点点偏下"，
 * 用中心点当基准会平白多出半个字宽的误差（线上就是这么点偏的）。
 *
 * 点完会再 OCR 一次做对比，把"窗口里多了/少了哪些字"带回去。
 * 没有这个反馈，模型点歪了完全不自知，只会一遍遍说"已经点好了"。
 */
async function clickByText(keyword, text, {
  dx = 0,
  dy = 0,
  rx = null,
  ry = null,
  where = 'left',
  verify = true
} = {}) {
  const wanted = String(text || '').trim();
  if (!wanted) throw new Error('没说要找哪段文字');

  const scan = await ocrWindow(keyword, { limit: 200 });
  const hit = scan.lines.find((line) => line.text.replace(/\s+/g, '').includes(wanted.replace(/\s+/g, '')));
  if (!hit) {
    const sample = scan.lines.slice(0, 12).map((line) => line.text).join(' / ');
    throw new Error(`窗口「${scan.window}」里没认出「${wanted}」，当前能看到的文字有：${sample || '(空)'}`);
  }

  const anchors = {
    left: { x: hit.left, y: hit.top },
    right: { x: hit.left + hit.width, y: hit.top },
    center: { x: hit.left + hit.width / 2, y: hit.top + hit.height / 2 },
    bottom: { x: hit.left + hit.width / 2, y: hit.top + hit.height }
  };
  const anchor = anchors[where] || anchors.left;

  // 优先用"文字宽高的倍数"而不是固定像素：
  // 每台机器分辨率、系统缩放都不一样，窗口里字有多大眼睛就有多远，
  // 写死 172px 在 100% 缩放上准，到 150% 就点飞了。
  const offsetX = Number.isFinite(Number(rx)) && rx !== null
    ? Number(rx) * hit.width
    : Number(dx || 0);
  const offsetY = Number.isFinite(Number(ry)) && ry !== null
    ? Number(ry) * hit.height
    : Number(dy || 0);

  const x = Math.round(anchor.x + offsetX);
  const y = Math.round(anchor.y + offsetY);

  const moved = await clickScreen(x, y, { hwnd: scan.hwnd });

  // 点完立刻连拍几张：密码框那只眼睛是"点一下显示、约 1 秒后自动藏回去"，
  // 只抓一个时间点经常抓空（实测 220ms 时有时无），连拍三张再统一识别最稳。
  let changed = null;
  if (verify) {
    try {
      const before = new Set(scan.lines.map((line) => line.text));
      const shots = [];
      const startedAt = Date.now();
      for (const at of [200, 420, 650]) {
        const wait = at - (Date.now() - startedAt);
        if (wait > 0) await sleep(wait);
        shots.push(await captureWindow(keyword, { maxWidth: 4000, png: true }));
      }

      const appeared = new Set();
      let disappeared = [];
      for (let index = 0; index < shots.length; index += 1) {
        const shot = shots[index];
        const scale = shot.outWidth && shot.width ? shot.outWidth / shot.width : 1;
        const parsed = await ocrFile(shot.file, {
          origin: { left: shot.left, top: shot.top },
          scale,
          limit: 200
        });
        const now = parsed.lines.map((line) => line.text);
        now.forEach((text) => {
          if (!before.has(text)) appeared.add(text);
        });
        if (index === 0) {
          const nowSet = new Set(now);
          disappeared = [...before].filter((text) => !nowSet.has(text));
        }
      }

      changed = {
        appeared: [...appeared].slice(0, 8),
        disappeared: disappeared.slice(0, 8),
        file: shots[0].file
      };
    } catch (error) {
      changed = { appeared: [], disappeared: [], error: error.message };
    }
  }

  return {
    text: hit.text,
    x,
    y,
    offset: { x: Math.round(offsetX), y: Math.round(offsetY) },
    cursorBefore: moved.cursorBefore,
    cursorAfter: moved.cursorAfter,
    anchor: { left: hit.left, top: hit.top, width: hit.width, height: hit.height },
    changed
  };
}

/**
 * 把目标窗口强行激活并置到最前。
 *
 * 光调 SetForegroundWindow 常常没用（后台进程受前台锁定限制），
 * 而窗口没激活时，第一次点击会被系统拿去"激活窗口"，根本传不到按钮上——
 * 表现就是"点了没反应、偶尔又灵一下"。AttachThreadInput 是绕开这个限制的标准做法。
 */
function activateLines(hwnd) {
  return [
    `$h = [IntPtr]${Number(hwnd)}`,
    '$fg = [XwwzhushouWinCap]::GetForegroundWindow()',
    '$fgPid = 0',
    '$fgThread = [XwwzhushouWinCap]::GetWindowThreadProcessId($fg, [ref]$fgPid)',
    '$myThread = [XwwzhushouWinCap]::GetCurrentThreadId()',
    '[XwwzhushouWinCap]::AttachThreadInput($myThread, $fgThread, $true) | Out-Null',
    '[XwwzhushouWinCap]::ShowWindow($h, 9) | Out-Null',
    '[XwwzhushouWinCap]::SwitchToThisWindow($h, $true)',
    '[XwwzhushouWinCap]::SetForegroundWindow($h) | Out-Null',
    // 短暂置顶再取消，确保不会被别的窗口盖住，也不会留成永久置顶
    '[XwwzhushouWinCap]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x0043) | Out-Null',
    'Start-Sleep -Milliseconds 180',
    '[XwwzhushouWinCap]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x0043) | Out-Null',
    '[XwwzhushouWinCap]::AttachThreadInput($myThread, $fgThread, $false) | Out-Null',
    'Start-Sleep -Milliseconds 280'
  ];
}

/**
 * 屏幕绝对坐标点击（物理像素，脚本内已做 DPI 感知）。
 *
 * 传了 hwnd 就先把这个窗口激活并置到最前再点：
 * 截图走 PrintWindow，窗口被挡住也能截，但鼠标事件是打到**屏幕最上层**的，
 * 窗口在别的程序下面时，点过去只会点到遮挡物（线上就栽在这里）。
 */
async function clickScreen(x, y, { hwnd = 0 } = {}) {
  const cx = Math.round(Number(x));
  const cy = Math.round(Number(y));
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) throw new Error('点击坐标不合法');

  const lines = [WIN32_CAP];
  if (hwnd) {
    lines.push(...activateLines(hwnd));
    lines.push(
      '$pt = New-Object XwwzhushouWinCap+POINT',
      `$pt.X = ${cx}; $pt.Y = ${cy}`,
      '$under = [XwwzhushouWinCap]::WindowFromPoint($pt)',
      '$root = [XwwzhushouWinCap]::GetAncestor($under, 2)',
      'if ($root -ne $h) { Write-Output ("BLOCKED|" + $root); exit 0 }'
    );
  }
  // 记住用户鼠标现在停在哪：点完立刻还回去，只留一次不到 200ms 的闪烁。
  // 想彻底不动鼠标只能靠窗口消息，但向日葵这类自绘窗口会直接丢弃 PostMessage，走不通。
  lines.push(
    '$before = New-Object XwwzhushouWinCap+POINT',
    '[XwwzhushouWinCap]::GetCursorPos([ref]$before) | Out-Null',
    `[XwwzhushouWinCap]::SetCursorPos(${cx}, ${cy}) | Out-Null`,
    'Start-Sleep -Milliseconds 120',
    '[XwwzhushouWinCap]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)',
    'Start-Sleep -Milliseconds 60',
    '[XwwzhushouWinCap]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)',
    'Start-Sleep -Milliseconds 40',
    '[XwwzhushouWinCap]::SetCursorPos($before.X, $before.Y) | Out-Null',
    'Start-Sleep -Milliseconds 30',
    '$after = New-Object XwwzhushouWinCap+POINT',
    '[XwwzhushouWinCap]::GetCursorPos([ref]$after) | Out-Null',
    'Write-Output ("ok " + $before.X + "," + $before.Y + "|" + $after.X + "," + $after.Y)'
  );

  const raw = String(await runPowerShell(lines.join('\n'), { timeoutMs: 20000 })).trim();
  if (raw.startsWith('BLOCKED')) {
    throw new Error('目标窗口被其他窗口挡住且没能置前，先把它的窗口露出来再让我点');
  }

  const [, cursorParts] = raw.split(' ');
  const [beforePart, afterPart] = String(cursorParts || '').split('|');
  const [beforeX, beforeY] = String(beforePart || '').split(',').map(Number);
  const [afterX, afterY] = String(afterPart || '').split(',').map(Number);

  return {
    x: cx,
    y: cy,
    cursorBefore: { x: beforeX, y: beforeY },
    cursorAfter: { x: afterX, y: afterY }
  };
}

/**
 * 按住不放（配合 releaseScreen）。
 *
 * 密码框旁边那只眼睛多半是"按住才显示、松手就藏"，
 * 所以要点住它、趁机识别，再松手，才拿得到明文。
 */
async function pressScreen(x, y, { hwnd = 0 } = {}) {
  const cx = Math.round(Number(x));
  const cy = Math.round(Number(y));
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) throw new Error('按压坐标不合法');

  const lines = [WIN32_CAP];
  if (hwnd) {
    lines.push(...activateLines(hwnd));
    lines.push(
      '$pt = New-Object XwwzhushouWinCap+POINT',
      `$pt.X = ${cx}; $pt.Y = ${cy}`,
      '$under = [XwwzhushouWinCap]::WindowFromPoint($pt)',
      '$root = [XwwzhushouWinCap]::GetAncestor($under, 2)',
      'if ($root -ne $h) { Write-Output ("BLOCKED|" + $root); exit 0 }'
    );
  }
  lines.push(
    `[XwwzhushouWinCap]::SetCursorPos(${cx}, ${cy}) | Out-Null`,
    'Start-Sleep -Milliseconds 120',
    '[XwwzhushouWinCap]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)',
    'Write-Output ok'
  );

  const raw = String(await runPowerShell(lines.join('\n'), { timeoutMs: 20000 })).trim();
  if (raw.startsWith('BLOCKED')) {
    throw new Error('目标窗口被其他窗口挡住且没能置前，先把它的窗口露出来再让我点');
  }
  return { x: cx, y: cy };
}

/** 松开鼠标左键 */
async function releaseScreen() {
  await runPowerShell([
    WIN32_CAP,
    '[XwwzhushouWinCap]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)',
    'Write-Output ok'
  ].join('\n'), { timeoutMs: 10000 });
  return true;
}

/**
 * 把窗口切到前台（键盘输入前必须先做，否则 SendKeys 会打到别的窗口）。
 * 走的是和 clickScreen 同一套激活逻辑：AttachThreadInput 绕开前台锁定。
 */
/**
 * 从窗口文字里抠出「识别码 / 密码」。
 *
 * 为什么要用代码抠：这类值必须逐位正确，让模型看 OCR 文本再复述，
 * 抄错一位用户就得重来一遍。这里正则抠出来直接原样交给调用方。
 */
function pickCredentials(lines = []) {
  const texts = (Array.isArray(lines) ? lines : [])
    .map((item) => String((item && item.text) || '').replace(/\u3000/g, ' ').trim())
    .filter(Boolean);
  // 全角数字/字母转半角：OCR 偶尔会把数字认成全角
  const flat = texts.join('\n')
    .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));

  // 标签和值不一定在同一行：向日葵/ToDesk 的码往往是大字号单独一行，
  // 所以中间允许隔几个非字母数字字符（含一两个换行），跨度限制在 6 个字符内
  const after = (labels, pattern) => {
    for (const label of labels) {
      const hit = flat.match(new RegExp(`${label}[^0-9A-Za-z]{0,6}(${pattern})`));
      if (hit) return hit[1].replace(/[\s-]/g, '');
    }
    return '';
  };

  // 识别码：向日葵叫「识别码」，ToDesk 叫「设备代码」，都常按 3-3-3 分组显示
  let code = after(
    ['识别码', '本机识别码', '设备识别码', '设备代码', '设备ID', '设备 ID'],
    '[0-9][0-9\\- ]{5,13}'
  );
  if (!/^\d{6,12}$/.test(code)) {
    // 标签被 OCR 认歪时的兜底：整屏找 3-3-3 的九位数字
    const loose = flat.match(/(?:^|\D)(\d{3})\s*(\d{3})\s*(\d{3})(?!\d)/);
    code = loose ? `${loose[1]}${loose[2]}${loose[3]}` : '';
  }

  // 密码：向日葵是「本机验证码」、ToDesk 是「临时密码」，默认可能是圆点
  const password = after(
    ['临时密码', '本机验证码', '安全密码', '验证码', '密码'],
    '[A-Za-z0-9]{4,12}'
  );
  // 认到密码标签、后面却是圆点：说明被隐藏了，得先点「眼睛」
  const passwordHidden = !password && /[•●·*]{4,}/.test(flat);

  return { code, password, passwordHidden, text: flat };
}

async function focusWindow(keyword) {
  const shot = await captureWindow(keyword, { maxWidth: 320 });
  await runPowerShell([WIN32_CAP, ...activateLines(shot.hwnd)].join('\n'), { timeoutMs: 20000 });
  return { title: shot.title, hwnd: shot.hwnd, process: shot.process };
}

module.exports = {
  captureWindow,
  ocrWindow,
  clickByText,
  clickScreen,
  pressScreen,
  releaseScreen,
  focusWindow,
  pickCredentials
};

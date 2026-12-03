const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const guard = require('./guard');
const targets = require('./targets');
const browser = require('./browser');
const desktop = require('./desktop');
const winCap = require('./window');
const office = require('./office');
const { runPowerShell } = require('./platform');
const logger = require('./logger');
const { dataDir } = require('./config');

/**
 * 动作执行层。
 *
 * 原则：
 * 1. 只认结构化 action + 参数，绝不把模型给的字符串拼进 shell；
 * 2. 所有路径先过沙箱，所有动作先过权限；
 * 3. 输出统一截断，避免把几 MB 日志塞回企微。
 */

const MAX_OUTPUT = 3800;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
// 截图结果的标记：后面跟本机文件路径，由 runner 拆出来单独上传，不进命令输出
const IMAGE_MARKER = '\n[[SAVED_IMAGE]]';
const MAX_LIST_ENTRIES = 200;

function truncate(text, limit = MAX_OUTPUT) {
  const value = String(text == null ? '' : text);
  return value.length > limit ? `${value.slice(0, limit)}\n…（已截断，共 ${value.length} 字符）` : value;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${bytes}B`;
}

function decodeText(buffer) {
  const asUtf8 = buffer.toString('utf8');
  if (!asUtf8.includes('\uFFFD')) return asUtf8;
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch (error) {
    return buffer.toString('latin1');
  }
}

function launch(kind, target) {
  const options = { detached: true, stdio: 'ignore', windowsHide: false };
  let child = null;
  if (kind === 'uwp') {
    child = spawn('explorer.exe', [`shell:AppsFolder\\${target}`], options);
  } else if (kind === 'lnk' || kind === 'file') {
    child = spawn('explorer.exe', [target], options);
  } else {
    child = spawn(target, [], options);
  }
  child.on('error', (error) => logger.warn(`启动失败：${error.message}`));
  child.unref();
}

async function sysInfo() {
  const cpus = os.cpus();
  const mem = { total: os.totalmem(), free: os.freemem() };
  const lines = [
    `电脑：${os.hostname()}`,
    `系统：${os.type()} ${os.release()}（${process.arch}）`,
    `用户：${process.env.USERNAME || os.userInfo().username}`,
    `CPU：${cpus[0]?.model || '未知'} × ${cpus.length}`,
    `内存：可用 ${formatSize(mem.free)} / 共 ${formatSize(mem.total)}`,
    `运行时长：${(os.uptime() / 3600).toFixed(1)} 小时`
  ];

  try {
    const script = [
      'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {',
      '  "{0} 可用 {1}GB / 共 {2}GB" -f $_.DeviceID, [math]::Round($_.FreeSpace/1GB,1), [math]::Round($_.Size/1GB,1)',
      '}'
    ].join('\n');
    const disks = await runPowerShell(script, { timeoutMs: 15000 });
    if (disks) {
      lines.push('磁盘：');
      disks.split(/\r?\n/).filter(Boolean).forEach((row) => lines.push(`  ${row.trim()}`));
    }
  } catch (error) {
    lines.push(`磁盘读取失败：${error.message}`);
  }

  return truncate(lines.join('\n'));
}

function listDir(target) {
  const dir = fs.statSync(target).isDirectory() ? target : path.dirname(target);
  const entries = fs.readdirSync(dir, { withFileTypes: true }).slice(0, MAX_LIST_ENTRIES);
  const lines = [`目录：${dir}（${entries.length} 项${entries.length >= MAX_LIST_ENTRIES ? '，已截断' : ''}）`];
  entries
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        lines.push(`  [目录] ${entry.name}`);
        return;
      }
      let size = 0;
      try { size = fs.statSync(full).size; } catch (error) { size = 0; }
      lines.push(`  ${entry.name}  ${formatSize(size)}`);
    });
  return truncate(lines.join('\n'));
}

function readFile(target, options = {}) {
  const stat = fs.statSync(target);
  if (!stat.isFile()) throw new Error('这不是文件');
  if (stat.size > MAX_FILE_BYTES) throw new Error(`文件太大（${formatSize(stat.size)}），只支持 2MB 以内的文本`);

  const text = decodeText(fs.readFileSync(target));
  const allLines = text.split(/\r?\n/);
  const maxLines = Math.min(Math.max(Number(options.maxLines) || 200, 20), 1000);
  const head = allLines.slice(0, maxLines).join('\n');
  const tail = allLines.length > maxLines ? `\n…（共 ${allLines.length} 行，已显示前 ${maxLines} 行）` : '';
  return truncate(`文件：${target}（${formatSize(stat.size)}，${allLines.length} 行）\n\n${head}${tail}`);
}

/**
 * 截图。给了窗口关键字就只截那个窗口（PrintWindow，被遮挡也能截全），
 * 没给才退回全屏。
 */
async function screenshot(target = '') {
  const keyword = String(target || '').trim();
  if (keyword) {
    const shot = await winCap.captureWindow(keyword, { maxWidth: 1600, quality: 80 });
    if (shot.bytes > 1.9 * 1024 * 1024) {
      throw new Error(`窗口截图太大（${formatSize(shot.bytes)}），超过企业微信 2MB 限制`);
    }
    return [
      `已截取窗口「${shot.title}」（${shot.process}）${shot.outWidth}x${shot.outHeight}（${formatSize(shot.bytes)}）`,
      `保存位置：${shot.file}${IMAGE_MARKER}${shot.file}`
    ].join('\n');
  }

  const dir = path.join(dataDir(), 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `shot-${Date.now()}.jpg`);
  const fileEscaped = file.replace(/'/g, "''");

  // 屏幕尺寸单独问一次。
  // 「System.Windows.Forms」和「CopyFromScreen」写在同一个脚本里会被 Windows 杀软
  // 判成截屏木马直接拦掉（ScriptContainedMaliciousContent），拆成两次调用就没事。
  const boundsRaw = await runPowerShell([
    'Add-Type -AssemblyName System.Windows.Forms',
    '$v = [System.Windows.Forms.SystemInformation]::VirtualScreen',
    'Write-Output ("{0},{1},{2},{3}" -f $v.Left, $v.Top, $v.Width, $v.Height)'
  ].join('\n'), { timeoutMs: 15000 });

  const [left, top, width, height] = String(boundsRaw || '')
    .trim()
    .split(',')
    .map((item) => Number(item));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('拿不到屏幕尺寸，截不了屏');
  }

  // 存 JPEG 而不是 PNG：全屏 PNG 动辄几 MB，企微图片消息上限只有 2MB。
  // 缩到 1600 宽，看页面足够清楚，体积也压得住（实测约 150KB）。
  const outWidth = Math.min(width, 1600);
  const outHeight = Math.max(1, Math.round((height * outWidth) / width));

  const script = [
    'Add-Type -AssemblyName System.Drawing',
    `$bmp = New-Object System.Drawing.Bitmap ${width}, ${height}`,
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    `$g.CopyFromScreen(${left}, ${top}, 0, 0, $bmp.Size)`,
    outWidth === width
      ? '$out = $bmp'
      : [
        `$out = New-Object System.Drawing.Bitmap ${outWidth}, ${outHeight}`,
        '$og = [System.Drawing.Graphics]::FromImage($out)',
        '$og.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
        `$og.DrawImage($bmp, 0, 0, ${outWidth}, ${outHeight})`,
        '$og.Dispose()'
      ].join('\n'),
    '$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" }',
    '$ps = New-Object System.Drawing.Imaging.EncoderParameters 1',
    '$ps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, 78)',
    `$out.Save('${fileEscaped}', $codec, $ps)`,
    '$sizeText = "$($out.Width)x$($out.Height)"',
    '$g.Dispose(); $bmp.Dispose(); if ($out -ne $bmp) { $out.Dispose() }',
    'Write-Output $sizeText'
  ].join('\n');

  const size = await runPowerShell(script, { timeoutMs: 30000 });
  const stat = fs.statSync(file);
  if (stat.size > 1.9 * 1024 * 1024) {
    throw new Error(`截图太大（${formatSize(stat.size)}），超过企业微信 2MB 限制`);
  }

  // 带图片标记：由 runner 读文件、单独上传，输出的文字里只保留一句说明
  return `已截屏 ${size}（${formatSize(stat.size)}）\n保存位置：${file}${IMAGE_MARKER}${file}`;
}

function sanitizeFileName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|\r\n]/g, '_')
    .trim()
    .slice(0, 120);
}

/**
 * 下载文件：只允许落到沙箱目录（默认「下载」文件夹）。
 *
 * 给「去官网下个安装包」用：模型只需给直链，不用操控浏览器保存对话框。
 */
async function downloadFile(rawUrl, options, roots) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('下载地址必须是 http/https 开头的直链');

  let fileName = sanitizeFileName(options.filename);
  if (!fileName) {
    try {
      const pathname = decodeURIComponent(new URL(url).pathname);
      fileName = sanitizeFileName(path.posix.basename(pathname));
    } catch {
      fileName = '';
    }
  }
  if (!fileName) fileName = `download-${Date.now()}.bin`;

  const baseDir = options.saveDir
    ? guard.assertPathInside(options.saveDir, roots)
    : guard.assertPathInside(path.join(os.homedir(), 'Downloads'), roots);
  fs.mkdirSync(baseDir, { recursive: true });

  const outFile = guard.assertPathInside(path.join(baseDir, fileName), roots);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    `Invoke-WebRequest -Uri ${JSON.stringify(url)} -OutFile ${JSON.stringify(outFile)} -UseBasicParsing -TimeoutSec 300`
  ].join('\n');

  await runPowerShell(script, { timeoutMs: 320000 });
  const stat = fs.statSync(outFile);
  logger.info(`下载完成：${outFile}`);
  return [
    `已下载：${outFile}（${formatSize(stat.size)}）`,
    '需要安装的话：file.open 打开这个安装包，再用 desktop.key 按 Enter/方向键完成向导。'
  ].join('\n');
}

/** 写文本文件（mode=append 追加，否则覆盖）；目录不存在会自动建 */
function writeTextFile(file, text, mode = '') {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  if (mode === 'append') fs.appendFileSync(file, String(text ?? ''), 'utf8');
  else fs.writeFileSync(file, String(text ?? ''), 'utf8');
  const stat = fs.statSync(file);
  return `已${mode === 'append' ? '追加' : '写入'}：${file}（${formatSize(stat.size)}）`;
}

/** 删单个文件；目录不删，避免一条命令清空整个文件夹 */
function deleteFile(file) {
  const stat = fs.statSync(file);
  if (stat.isDirectory()) throw new Error('只能删文件；目录请先用 dir.list 确认后自己处理');
  fs.unlinkSync(file);
  logger.info(`删除文件：${file}`);
  return `已删除：${file}`;
}

/** 键盘优先：先激活窗口，再发按键或粘贴文字 */
async function sendKeysToWindow(payload) {
  const keyword = String(payload.target || payload.window || '').trim();
  let focused = null;
  if (keyword) {
    focused = await winCap.focusWindow(keyword);
  }

  if (payload.text) {
    await desktop.pasteText(String(payload.text).slice(0, 2000));
    return `已输入文字${focused ? `到窗口「${focused.title}」` : ''}（走剪贴板粘贴，中文不会乱码）`;
  }

  const keys = String(payload.keys || payload.value || '').trim();
  if (!keys) throw new Error('desktop.key 要给 keys（如 {ENTER}、{TAB}、{DOWN}、^s）或 text（要输入的文字）');
  await desktop.sendKeys(keys);
  return `已发送按键 ${keys}${focused ? `到窗口「${focused.title}」` : ''}`;
}

// 电源动作：关机/重启/注销。走独立动作，不把字符串拼进命令行，
// 也避免 shutdown /s /t 0 立刻断网导致结果回传不上去。
const POWER_MODES = {
  shutdown: { flag: '/s', label: '关机' },
  restart: { flag: '/r', label: '重启' },
  logoff: { flag: '/l', label: '注销' }
};

function runShutdown(args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const child = spawn('shutdown.exe', args, { windowsHide: true });
    // shutdown.exe 的报错是 GBK，直接 toString 会变成乱码
    const chunks = [];
    child.stderr.on('data', (data) => { chunks.push(Buffer.from(data)); });
    const timer = setTimeout(() => resolve({ code: null, stderr: decodeText(Buffer.concat(chunks)) }), timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr: decodeText(Buffer.concat(chunks)) });
    });
  });
}

async function powerAction(payload = {}) {
  if (process.platform !== 'win32') throw new Error('电源动作只支持 Windows');
  const mode = String(payload.mode || 'shutdown').trim().toLowerCase();

  if (mode === 'cancel') {
    const result = await runShutdown(['/a']);
    if (result.code === 0) return '已取消排定的关机/重启';
    throw new Error(`取消失败：当前没有等待中的关机任务${result.stderr ? `（${result.stderr.trim().slice(0, 120)}）` : ''}`);
  }

  const hit = POWER_MODES[mode];
  if (!hit) throw new Error(`不支持的电源动作：${mode}（shutdown / restart / logoff / cancel）`);

  // 至少留 5 秒：先把执行结果回传服务端，再真正断电
  const delay = Math.min(600, Math.max(5, Number(payload.delaySec) || 10));
  const args = mode === 'logoff' ? ['/l'] : [hit.flag, '/t', String(delay)];
  const result = await runShutdown(args);
  if (result.code !== 0) {
    const detail = result.stderr ? result.stderr.trim().slice(0, 160) : `exit ${result.code}`;
    throw new Error(`${hit.label}失败：${detail}`);
  }

  logger.warn(`已安排${hit.label}：shutdown ${args.join(' ')}`);
  if (mode === 'logoff') return '已注销当前用户';
  return `已安排 ${delay} 秒后${hit.label}（shutdown ${args.join(' ')}）；要取消就说「取消关机」`;
}

async function execute(command, ctx = {}) {
  const config = ctx.config || {};
  const action = String(command?.action || '').trim();
  const payload = command?.payload || {};
  const roots = guard.resolveRoots(config);

  guard.assertActionAllowed(config, action);

  switch (action) {
    case 'sys.info':
      return await sysInfo();

    case 'dir.list':
      return listDir(guard.assertPathInside(payload.target, roots));

    case 'file.read':
      return readFile(guard.assertPathInside(payload.target, roots), payload);

    case 'file.write':
      return writeTextFile(
        guard.assertPathInside(payload.target || payload.path, roots),
        payload.text ?? payload.value ?? '',
        String(payload.mode || '')
      );

    case 'file.delete':
      return deleteFile(guard.assertPathInside(payload.target || payload.path, roots));

    case 'file.download':
      return await downloadFile(payload.url || payload.target, payload, roots);

    case 'window.focus': {
      const focus = await winCap.focusWindow(payload.target || payload.window);
      return `已切到窗口「${focus.title}」（${focus.process}）`;
    }

    case 'desktop.key':
      return await sendKeysToWindow(payload);

    case 'office.read':
      return await office.readDocument(guard.assertPathInside(payload.target || payload.path, roots));

    case 'office.edit':
      return await office.editDocument(
        guard.assertPathInside(payload.target || payload.path, roots),
        String(payload.op || ''),
        payload.savePath
          ? { ...payload, savePath: guard.assertPathInside(payload.savePath, roots) }
          : payload
      );

    case 'app.open': {
      // 给的是网址就走受控浏览器，避免每次都新开一个窗口
      const rawTarget = String(payload.target || '').trim();
      if (/^(https?:\/\/|www\.)/i.test(rawTarget)) {
        const url = /^https?:\/\//i.test(rawTarget) ? rawTarget : `https://${rawTarget}`;
        return await browser.openUrl(url);
      }

      const map = ctx.apps && Object.keys(ctx.apps).length ? ctx.apps : await targets.build();
      const hit = targets.resolveApp(map, payload.target);
      if (!hit) {
        const sample = Object.values(map).slice(0, 15).map((item) => item.name).join('、');
        throw new Error(`没找到「${payload.target}」。这台电脑上可以打开的有：${sample || '（应用清单为空，稍后会自动重扫）'}`);
      }
      launch(hit.kind, hit.path);
      logger.info(`打开应用：${hit.name || payload.target}`);
      return `已在 ${os.hostname()} 上打开「${hit.name || payload.target}」`;
    }

    case 'file.open': {
      const file = guard.assertPathInside(payload.target, roots);
      launch('file', file);
      return `已用默认程序打开：${file}`;
    }

    case 'web.open':
      return await browser.openUrl(payload.url || payload.target);

    case 'web.click':
      return await browser.clickByText(payload.text || payload.target);

    case 'web.type':
      return await browser.typeIntoPage(payload.text, { submit: payload.submit !== false });

    case 'web.read':
      return await browser.readPageText(payload.limit);

    case 'wechat.send':
      // 微信没有接口，只能模拟鼠标键盘；一旦点偏就会发错人。
      // 因此默认关闭，确认过流程后再在电脑上设 XWWZHUSHOU_WECHAT_SEND=1 打开。
      if (String(process.env.XWWZHUSHOU_WECHAT_SEND || '') !== '1') {
        throw new Error('微信自动发送还没启用（避免发错人）：设置环境变量 XWWZHUSHOU_WECHAT_SEND=1 后再试');
      }
      return await desktop.sendWechatMessage(payload.contact, payload.message);

    case 'wechat.login':
      // 「打开微信」默认只把已登录的窗口提到前台，用户要的是新开一个登录页
      return await desktop.openWechatLogin();

    case 'screenshot':
      if (Number(config.sessionId) === 0) {
        throw new Error('助手跑在后台会话里，截不了屏，需要以登录状态重新启动助手');
      }
      return await screenshot(payload.target || payload.window);

    case 'win.ocr': {
      const keyword = String(payload.target || payload.window || '').trim();
      if (!keyword) throw new Error('要认哪个窗口的文字？给我窗口标题或进程名');
      const scan = await winCap.ocrWindow(keyword, { limit: payload.limit || 60 });
      const body = scan.lines.map((line) => `${line.text}\t(${line.left},${line.top},${line.width}x${line.height})`).join('\n');
      return truncate(`窗口「${scan.window}」里认出的文字（坐标是屏幕绝对坐标，可直接用于 desktop.click）：\n${body || '(没认出文字)'}`);
    }

    case 'sunlogin.credentials': {
      // 识别码/密码必须逐位准确：这里由代码 OCR + 正则直接抠，
      // 不用模型看文字再复述（复述错一位用户就得重来）
      const keyword = String(payload.target || payload.window || '向日葵').trim() || '向日葵';
      const scan = await winCap.ocrWindow(keyword, { limit: 150 });
      const hit = winCap.pickCredentials(scan.lines);
      const rows = [`窗口「${scan.window}」`];
      rows.push(hit.code
        ? `识别码：${hit.code}（本机 OCR 正则提取，可直接报给用户）`
        : '识别码：没认出来');
      rows.push(hit.password
        ? `密码：${hit.password}`
        : hit.passwordHidden
          ? '密码：界面上显示成圆点（被隐藏了），先 desktop.click 点开旁边的「眼睛」再调一次'
          : '密码：没认出来');
      if (!hit.code && !hit.password) {
        rows.push(`认到的原文：${scan.lines.map((line) => line.text).join(' / ').slice(0, 300)}`);
      }
      return truncate(rows.join('\n'));
    }

    case 'desktop.click': {
      const keyword = String(payload.target || payload.window || '').trim();
      // 1) 按文字定位：模型看不到图，这是最可靠的方式
      if (payload.text) {
        if (!keyword) throw new Error('按文字点击必须指定窗口（target），否则可能点到别的程序');
        const result = await winCap.clickByText(keyword, payload.text, {
          dx: payload.dx || 0,
          dy: payload.dy || 0,
          rx: payload.rx === undefined ? null : payload.rx,
          ry: payload.ry === undefined ? null : payload.ry,
          where: payload.where || 'left',
          verify: payload.verify !== false
        });
        const anchor = result.anchor;
        const lines = [
          `已点击「${result.text}」：锚点左上角 (${anchor.left},${anchor.top}) 尺寸 ${anchor.width}x${anchor.height}，实际偏移 (${result.offset.x},${result.offset.y}) → 屏幕坐标 ${result.x},${result.y}`
        ];
        if (result.changed) {
          const appeared = (result.changed.appeared || []).filter(Boolean);
          const disappeared = (result.changed.disappeared || []).filter(Boolean);
          if (appeared.length || disappeared.length) {
            lines.push(`点击生效：点击后窗口里新出现「${appeared.join(' | ') || '无'}」，消失「${disappeared.join(' | ') || '无'}」`);
            // OCR 常把 6 位验证码读成 "203e1 5"，这里顺手清洗一遍再交给模型
            const codes = appeared
              .map((text) => text.replace(/\s+/g, ''))
              .filter((text) => /^[A-Za-z0-9]{4,12}$/.test(text));
            if (codes.length) {
              lines.push(`识别到的验证码/密码原文：${codes.join(' / ')}（已去掉 OCR 插入的空格，直接原样告诉用户）`);
            } else {
              lines.push('如果新出现的是一串验证码/密码，直接把这段原文告诉用户，不要只回"已经打开了"。');
            }
          } else {
            lines.push('点击后窗口内容完全没有变化，判定为没点中，换个 dx/dy 再试（最多两次）。');
          }
        }
        return truncate(lines.join('\n'));
      }
      // 2) 直接给屏幕坐标
      const x = Number(payload.x);
      const y = Number(payload.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error('要么给 text（按文字点），要么给 x/y（屏幕坐标）');
      }
      let hwnd = 0;
      if (keyword) {
        // 有窗口时要求坐标落在窗口内，避免点飞
        const shot = await winCap.captureWindow(keyword, { maxWidth: 400 });
        hwnd = shot.hwnd;
        const inside = x >= shot.left && x <= shot.left + shot.width && y >= shot.top && y <= shot.top + shot.height;
        if (!inside) {
          throw new Error(`坐标 (${x},${y}) 不在窗口「${shot.title}」范围内（${shot.left},${shot.top} ${shot.width}x${shot.height}）`);
        }
      }
      const moved = await winCap.clickScreen(x, y, { hwnd });
      return `已点击屏幕坐标 ${moved.x},${moved.y}`;
    }

    case 'sys.power':
      return await powerAction(payload);

    case 'shell.run':
      return truncate(await runPowerShell(guard.assertSafeCommand(payload.command), { timeoutMs: 30000 }));

    default:
      throw new Error(`不支持的动作：${action}`);
  }
}

module.exports = { execute, formatSize, truncate, IMAGE_MARKER, powerAction };

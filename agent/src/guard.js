const os = require('os');
const path = require('path');

/**
 * 本地安全闸门：权限、路径沙箱、危险命令拦截。
 *
 * 顺序很重要：这里判完之后才允许真正执行；
 * 服务端和模型都不应该成为最终防线——它们可能被诱导，本地这几条是硬的。
 */

const SCOPE_RANK = { readonly: 1, control: 2, full: 3 };
const ACTION_SCOPE = {
  'sys.info': 'readonly',
  'dir.list': 'readonly',
  'file.read': 'readonly',
  'app.open': 'control',
  'file.open': 'control',
  'screenshot': 'control',
  // 网页交互（受控浏览器，同一个标签页里继续操作）
  'web.open': 'control',
  'web.click': 'control',
  'web.type': 'control',
  'web.read': 'control',
  // 桌面窗口：认字、点击（点错会点飞，所以按 control 走）
  'win.ocr': 'control',
  'desktop.click': 'control',
  // 键盘输入：安装向导、对话框优先走键盘，比坐标点击稳
  'desktop.key': 'control',
  'window.focus': 'control',
  // 下载文件（只落到下载目录里）
  'file.download': 'control',
  // WPS/Office 文档：读是 control，改/删是 full
  'office.read': 'control',
  'office.edit': 'full',
  'file.write': 'full',
  'file.delete': 'full',
  // 桌面输入：给微信发消息 / 新开一个微信登录窗口
  'wechat.send': 'control',
  'wechat.login': 'control',
  // 向日葵识别码/密码：只读窗口文字再提取，按 control 走
  'sunlogin.credentials': 'control',
  'shell.run': 'full',
  // 电源：关机/重启/注销，只在高危下放行
  'sys.power': 'full'
};

// 即使给了 full 权限，这些也不能跑
const DANGEROUS = [
  /rm\s+-rf/i,
  /del\s+\/[sq]/i,
  /rd\s+\/s/i,
  /rmdir\s+\/s/i,
  /format\s+[a-z]:/i,
  /diskpart/i,
  /cipher\s+\/w/i,
  /net\s+user/i,
  /reg\s+delete/i,
  /bcdedit/i,
  /vssadmin/i,
  /Remove-Item[^\n]*-Recurse/i,
  /Invoke-Expression|iex\s/i,
  /DownloadString|DownloadFile/i
];

function defaultRoots() {
  return [
    os.homedir(),
    path.join(os.homedir(), 'Desktop'),
    path.join(os.homedir(), 'Documents'),
    path.join(os.homedir(), 'Downloads')
  ];
}

function resolveRoots(config) {
  const roots = Array.isArray(config?.allowRoots) && config.allowRoots.length
    ? config.allowRoots
    : defaultRoots();
  return roots.map((item) => path.resolve(String(item))).filter(Boolean);
}

/** 路径必须在沙箱目录里，且不能是系统目录 */
function assertPathInside(target, roots) {
  const raw = String(target || '').trim();
  if (!raw) {
    const error = new Error('没给路径');
    error.code = 'NO_PATH';
    throw error;
  }
  const resolved = path.resolve(raw);
  const blocked = ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', path.parse(resolved).root];
  if (blocked.some((item) => item && path.resolve(item) === resolved)) {
    throw new Error(`不允许访问系统目录：${resolved}`);
  }
  const allowed = roots.some((root) => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`));
  if (!allowed) {
    throw new Error(`路径不在允许范围：${resolved}\n允许目录：${roots.join('、')}`);
  }
  return resolved;
}

function scopeAllows(config, action) {
  const need = ACTION_SCOPE[action] || 'full';
  return (SCOPE_RANK[config?.scope] || 0) >= (SCOPE_RANK[need] || 3);
}

function assertActionAllowed(config, action) {
  if (!ACTION_SCOPE[action]) throw new Error(`不支持的动作：${action}`);
  if (!scopeAllows(config, action)) {
    throw new Error(`当前权限是「${config?.scope || 'readonly'}」，不允许执行 ${action}`);
  }
  if (action === 'shell.run' && !config?.allowShell) {
    throw new Error('命令行执行未开启（需要在 config.json 里设 allowShell=true）');
  }
}

function assertSafeCommand(command) {
  const text = String(command || '');
  if (!text.trim()) throw new Error('命令为空');
  if (text.length > 1000) throw new Error('命令太长（最多 1000 字符）');
  if (DANGEROUS.some((pattern) => pattern.test(text))) {
    throw new Error('这条命令被安全策略拒绝');
  }
  return text;
}

module.exports = {
  ACTION_SCOPE,
  defaultRoots,
  resolveRoots,
  assertPathInside,
  scopeAllows,
  assertActionAllowed,
  assertSafeCommand,
  DANGEROUS
};

const fs = require('fs');
const path = require('path');
const { runPowerShell } = require('./platform');
const { targetsPath } = require('./config');
const logger = require('./logger');

/**
 * 应用清单：把「打开微信」这句话变成真正能启动的路径。
 *
 * 三路来源，覆盖 Win10 / Win11 的桌面版和商店版：
 * 1. 开始菜单 .lnk（用户 + 全局）
 * 2. 注册表 App Paths（能拿到真实 exe，比 lnk 稳）
 * 3. Get-StartApps（商店应用，启动方式不是 exe 而是 AppsFolder\<AUMID>）
 *
 * 只暴露「名字 → id」，模型只说名字，路径解析留在本地，模型编不出路径。
 */

const CACHE_TTL_MS = 24 * 3600 * 1000;
const MAX_DEPTH = 4;

function walkLnk(dir, depth, out) {
  if (depth > MAX_DEPTH) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkLnk(full, depth + 1, out);
    } else if (entry.name.toLowerCase().endsWith('.lnk')) {
      out.push({ name: path.basename(entry.name, '.lnk'), path: full, kind: 'lnk' });
    }
  }
}

async function scanStartMenu() {
  const roots = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft\\Windows\\Start Menu\\Programs'),
    path.join(process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData\\Roaming'), 'Microsoft\\Windows\\Start Menu\\Programs')
  ];
  const out = [];
  roots.forEach((root) => walkLnk(root, 0, out));
  return out;
}

async function scanAppPaths() {
  const script = [
    "$keys = @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*')",
    '$result = @()',
    'foreach ($k in $keys) {',
    '  Get-ItemProperty $k -ErrorAction SilentlyContinue | ForEach-Object {',
    "    $exe = $_.'(default)'",
    '    if ($exe) { $result += @{ name = (Split-Path -Leaf $exe); path = $exe } }',
    '  }',
    '}',
    '$result | ConvertTo-Json -Compress'
  ].join('\n');
  try {
    const raw = await runPowerShell(script, { timeoutMs: 20000 });
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((item) => item && item.path && item.name)
      .map((item) => ({
        name: String(item.name).replace(/\.exe$/i, ''),
        path: String(item.path),
        kind: 'exe'
      }));
  } catch (error) {
    logger.warn(`扫描 App Paths 失败：${error.message}`);
    return [];
  }
}

async function scanStartApps() {
  try {
    const raw = await runPowerShell('Get-StartApps | ConvertTo-Json -Compress', { timeoutMs: 20000 });
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((item) => item && item.Name && item.AppID)
      .map((item) => ({ name: String(item.Name), path: String(item.AppID), kind: 'uwp' }));
  } catch (error) {
    logger.warn(`扫描商店应用失败：${error.message}`);
    return [];
  }
}

function normalize(name) {
  return String(name || '').toLowerCase().replace(/[\s._-]/g, '');
}

function toMap(items) {
  const map = {};
  items.forEach((item) => {
    const key = normalize(item.name);
    if (!key) return;
    // 优先级：exe > lnk > uwp（exe 最可靠，uwp 兜底）
    const current = map[key];
    if (current && current.kind === 'exe') return;
    if (current && current.kind === 'lnk' && item.kind === 'uwp') return;
    map[key] = { name: item.name, path: item.path, kind: item.kind };
  });
  return map;
}

function loadCache() {
  try {
    const stat = fs.statSync(targetsPath());
    if (Date.now() - stat.mtimeMs > CACHE_TTL_MS) return null;
    return JSON.parse(fs.readFileSync(targetsPath(), 'utf8'));
  } catch (error) {
    return null;
  }
}

function saveCache(map) {
  try {
    fs.writeFileSync(targetsPath(), JSON.stringify(map, null, 2), 'utf8');
  } catch (error) {
    logger.warn(`写应用清单缓存失败：${error.message}`);
  }
}

/** 扫描并缓存；force=true 时忽略缓存 */
async function build(force = false) {
  if (!force) {
    const cached = loadCache();
    if (cached && Object.keys(cached).length) return cached;
  }
  logger.info('正在扫描本机应用（首次会慢几秒）…');
  const [lnk, exePaths, uwp] = await Promise.all([scanStartMenu(), scanAppPaths(), scanStartApps()]);
  const map = toMap([...uwp, ...lnk, ...exePaths]);
  saveCache(map);
  logger.info(`应用扫描完成：${Object.keys(map).length} 个`);
  return map;
}

/** 按名字解析启动方式，找不到返回 null */
function resolveApp(map, name) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const key = normalize(raw);
  if (map[key]) return map[key];

  const keys = Object.keys(map);
  const hit = keys.find((item) => item.includes(key) || key.includes(item));
  if (hit) return map[hit];

  // 用户直接给了完整路径
  if (/^[a-z]:\\/i.test(raw) || raw.startsWith('\\\\')) {
    return { name: path.basename(raw), path: raw, kind: 'exe' };
  }
  return null;
}

/**
 * 上报给服务端的精简清单：只要「名字 → 名字/类型」。
 * 本机路径不上报——模型只需要知道这台电脑能打开什么，
 * 真正的启动方式留在本地，服务端也就不用存一堆 C:\... 路径。
 */
function toSummary(map) {
  const out = {};
  Object.entries(map || {}).forEach(([key, item]) => {
    if (!item || !item.name) return;
    out[key] = { name: item.name, kind: item.kind || '' };
  });
  return out;
}

module.exports = {
  build,
  resolveApp,
  normalize,
  toSummary,
  CACHE_TTL_MS
};

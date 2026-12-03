const fs = require('fs');
const os = require('os');
const path = require('path');
const { runPowerShell } = require('./platform');

/**
 * 配置与本地文件。
 *
 * 目录：C:\ProgramData\xwwzhushou-agent（不可写时退回用户目录）
 *   config.json   配对信息 + 权限（token 存 DPAPI 加密后的密文，不存明文）
 *   targets.json  应用清单缓存（启动时扫描，1 天过期）
 *   agent.log     运行日志
 */

// 默认连本机服务端；装到别的机器上时，向导里填服务端的局域网/公网地址
const DEFAULT_SERVER = 'http://localhost:3000';

function dataDir() {
  const fromEnv = String(process.env.XWWZHUSHOU_AGENT_HOME || '').trim();
  if (fromEnv) return fromEnv;
  const programData = process.env.ProgramData || 'C:\\ProgramData';
  const preferred = path.join(programData, 'xwwzhushou-agent');
  try {
    fs.mkdirSync(preferred, { recursive: true });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch (error) {
    const fallback = path.join(os.homedir(), '.xwwzhushou-agent');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

function configPath() {
  return path.join(dataDir(), 'config.json');
}

function targetsPath() {
  return path.join(dataDir(), 'targets.json');
}

function logPath() {
  return path.join(dataDir(), 'agent.log');
}

function readConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

function writeConfig(config) {
  const file = configPath();
  // XWWZHUSHOU_AGENT_HOME 指向的目录可能还不存在，先建出来，否则首次配对直接 ENOENT
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
  return file;
}

function defaultConfig() {
  return {
    server: DEFAULT_SERVER,
    agentId: '',
    agentName: os.hostname(),
    scope: 'control',
    tokenEnc: '',
    allowRoots: [],
    allowShell: false,
    pollWaitMs: 20000,
    pairedAt: '',
    version: require('../package.json').version
  };
}

/**
 * token 用 Windows DPAPI 加密后落盘：换用户/换机器就解不开，
 * 万一 config.json 被拷走也没法重放到服务端。
 */
async function encryptToken(plain) {
  if (process.platform !== 'win32') return `plain:${plain}`;
  try {
    const script = [
      '$ErrorActionPreference = "Stop"',
      `$plain = ${JSON.stringify(String(plain))}`,
      '$sec = ConvertTo-SecureString -String $plain -AsPlainText -Force',
      'ConvertFrom-SecureString $sec'
    ].join('\n');
    const encrypted = await runPowerShell(script);
    return String(encrypted || '').trim();
  } catch (error) {
    return `plain:${plain}`;
  }
}

async function decryptToken(enc) {
  const safe = String(enc || '').trim();
  if (!safe) return '';
  if (safe.startsWith('plain:')) return safe.slice(6);
  if (process.platform !== 'win32') return safe;
  try {
    const script = [
      '$ErrorActionPreference = "Stop"',
      `$enc = ${JSON.stringify(safe)}`,
      '$sec = ConvertTo-SecureString -String $enc',
      '$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)',
      '[Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)'
    ].join('\n');
    const plain = await runPowerShell(script);
    return String(plain || '').trim();
  } catch (error) {
    return '';
  }
}

module.exports = {
  DEFAULT_SERVER,
  dataDir,
  configPath,
  targetsPath,
  logPath,
  readConfig,
  writeConfig,
  defaultConfig,
  encryptToken,
  decryptToken
};

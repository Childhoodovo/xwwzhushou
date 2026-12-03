const fs = require('fs');
const path = require('path');
const { logPath } = require('./config');

/**
 * 简单日志：控制台带颜色 + 文件按 5MB 滚动。
 * 细节（谁在什么时候让电脑做了什么）是排查和审计的唯一凭据，别省。
 */

const COLORS = {
  info: '\u001b[36m',
  ok: '\u001b[32m',
  warn: '\u001b[33m',
  error: '\u001b[31m',
  dim: '\u001b[90m',
  reset: '\u001b[0m'
};

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function rotateIfNeeded(file) {
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_LOG_BYTES) {
      fs.renameSync(file, `${file}.1`);
    }
  } catch (error) {
    // 文件不存在就跳过
  }
}

function write(level, message) {
  const time = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const color = COLORS[level] || '';
  const line = `${time} [${level}] ${message}`;
  if (process.stdout.isTTY) {
    console.log(`${color}${line}${COLORS.reset}`);
  } else {
    console.log(line);
  }
  try {
    const file = logPath();
    rotateIfNeeded(file);
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch (error) {
    console.error('写日志失败:', error.message);
  }
}

module.exports = {
  info: (message) => write('info', message),
  ok: (message) => write('ok', message),
  warn: (message) => write('warn', message),
  error: (message) => write('error', message),
  dim: (message) => {
    if (process.stdout.isTTY) {
      console.log(`${COLORS.dim}${message}${COLORS.reset}`);
    } else {
      console.log(message);
    }
  },
  logPath
};

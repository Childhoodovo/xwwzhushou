// src/utils/timezone.js
// 中国时区 (UTC+8) 时间工具函数

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000; // UTC+8 毫秒偏移

/**
 * 获取中国时区的 ISO 格式时间字符串（带 +08:00 偏移）
 */
function chinaISOString() {
  return formatChinaTime(new Date());
}

/**
 * 获取中国时区的日志时间戳（YYYY-MM-DD HH:mm:ss）
 * 显式使用 UTC+8 偏移，不依赖 process.env.TZ
 */
function chinaLogTimestamp() {
  const d = new Date(Date.now() + CHINA_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * 格式化日期为中国时区 ISO 字符串
 */
function formatChinaTime(date) {
  const offset = 8 * 60; // UTC+8 in minutes
  const localTime = new Date(date.getTime() + offset * 60 * 1000);
  return localTime.toISOString().replace('Z', '+08:00');
}

/**
 * 获取中国时区的日期字符串（YYYYMMDD），用于编号、文件名等
 * 显式使用 UTC+8 偏移，不依赖 toISOString()（后者返回 UTC 日期）
 */
function chinaDateString() {
  const d = new Date(Date.now() + CHINA_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}

/**
 * 获取中国时区的短日期字符串（YYYY-MM-DD），用于文件名等
 */
function chinaDateStringHyphen() {
  const d = new Date(Date.now() + CHINA_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * 将 Date 对象格式化为中国时区可读字符串（YYYY-MM-DD HH:mm:ss）
 * 等价于 toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })，但无 locale 依赖
 */
function formatChinaDateTime(date) {
  if (!date) return '';
  const d = new Date(date.getTime() + CHINA_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

module.exports = {
  CHINA_OFFSET_MS,
  chinaISOString,
  chinaLogTimestamp,
  formatChinaTime,
  chinaDateString,
  chinaDateStringHyphen,
  formatChinaDateTime
};

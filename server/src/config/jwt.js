// JWT 配置工具

const crypto = require('crypto');

function getJwtSecret() {
  if (!process.env.JWT_SECRET) {
    throw new Error('FATAL: JWT_SECRET 环境变量未设置，服务拒绝启动。请设置至少32位随机字符串。');
  }
  if (process.env.JWT_SECRET === 'pc-builder-default-secret' || process.env.JWT_SECRET.length < 32) {
    throw new Error('FATAL: JWT_SECRET 不安全（长度不足32位或使用了默认值），请更换为至少32字符的随机字符串。');
  }
  return process.env.JWT_SECRET;
}

module.exports = {
  getJwtSecret
};

// 统一数据层入口：
//   STORE_DRIVER=local（默认）→ 本地加密文件，不需要装数据库
//   STORE_DRIVER=mongo         → 用 MongoDB
const mode = String(process.env.STORE_DRIVER || 'local').toLowerCase();

module.exports = mode === 'mongo'
  ? require('mongoose')
  : require('./localEngine');

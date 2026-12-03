// 简化版鉴权：只做「登录态校验 + 超管判断」，不绑定原项目的权限体系
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { getJwtSecret } = require('../config/jwt');

async function verifyToken(req, res, next) {
  try {
    const header = String(req.headers.authorization || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      return res.status(401).json({ success: false, error: '请先登录' });
    }

    const payload = jwt.verify(token, getJwtSecret());
    const userId = payload.userId || payload.id || payload._id;
    const user = await User.findById(userId).select('_id username role wecomUserId').lean();
    if (!user) {
      return res.status(401).json({ success: false, error: '账号不存在或已被删除' });
    }

    req.user = user;
    return next();
  } catch (error) {
    return res.status(401).json({ success: false, error: '登录已失效，请重新登录' });
  }
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'super_admin') {
    return res.status(403).json({ success: false, error: '只有管理员能做这个操作' });
  }
  return next();
}

module.exports = {
  verifyToken,
  requireSuperAdmin
};

const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const User = require('../models/User');
const { getJwtSecret } = require('../config/jwt');
const auth = require('../middleware/auth');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: '尝试太频繁了，10 分钟后再试' }
});

/** 登录：用户名 + 密码 → token */
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!username || !password) {
      return res.status(400).json({ success: false, error: '请填用户名和密码' });
    }

    // password 在模型里是 select:false，这里要显式取出来才能比对
    const user = await User.findOne({ username }).select('+password');
    if (!user) {
      return res.status(401).json({ success: false, error: '用户名或密码不对' });
    }

    const ok = await user.comparePassword(password);
    if (!ok) {
      return res.status(401).json({ success: false, error: '用户名或密码不对' });
    }

    const token = jwt.sign(
      { userId: String(user._id), role: user.role },
      getJwtSecret(),
      { expiresIn: '7d' }
    );

    return res.json({
      success: true,
      data: {
        token,
        user: {
          _id: String(user._id),
          username: user.username,
          role: user.role
        }
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/** 当前登录人 */
router.get('/me', auth.verifyToken, (req, res) => {
  return res.json({
    success: true,
    data: {
      user: {
        _id: String(req.user._id),
        username: req.user.username,
        role: req.user.role
      }
    }
  });
});

module.exports = router;

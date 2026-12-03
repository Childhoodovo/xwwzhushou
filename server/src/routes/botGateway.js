const express = require('express');
const crypto = require('crypto');
const User = require('../models/User');
const logger = require('../utils/logger');
const { answerWithLocalComputer } = require('../services/WecomAibotService');
const XwwzhushouAgentService = require('../services/XwwzhushouAgentService');

/**
 * 通用聊天入口（给「非企微」的聊天软件用）。
 *
 * 企微智能机器人走长连接，自己就能收消息；QQ / 微信 / Telegram / 飞书 / 钉钉
 * 这类需要各自适配器的，统一转发到这里，用同一套 AI + 电脑操作内核：
 *
 *   POST /api/bot/inbound
 *   header: x-bot-token: <BOT_GATEWAY_TOKEN>
 *   body:   { channel: "telegram", externalId: "123456", userId?: "<后台用户_id>", text: "打开浏览器" }
 *   resp:   { success: true, data: { reply: "...", images: [{ mime, data(base64) }] } }
 *
 * 适配器只负责「收消息 → 调这个接口 → 把回复发回去」，不碰权限和电脑。
 */

const router = express.Router();

// 每个聊天窗口保留最近几轮，让「图呢」「刚才那个」这类追问能接上
const MAX_HISTORY = 8;
const sessions = new Map();

function historyKey(channel, externalId) {
  return `${channel}:${externalId}`;
}

function getHistory(key) {
  return sessions.get(key) || [];
}

function pushHistory(key, question, answer) {
  const list = getHistory(key);
  list.push({ role: 'user', content: String(question || '') });
  list.push({ role: 'assistant', content: String(answer || '') });
  if (list.length > MAX_HISTORY) list.splice(0, list.length - MAX_HISTORY);
  sessions.set(key, list);
}

function gatewayToken() {
  return String(process.env.BOT_GATEWAY_TOKEN || '').trim();
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

router.post('/inbound', async (req, res) => {
  const expected = gatewayToken();
  if (!expected) {
    return res.status(503).json({ success: false, error: '通用聊天入口未启用（后台没配 BOT_GATEWAY_TOKEN）' });
  }
  if (!safeEqual(req.headers['x-bot-token'], expected)) {
    return res.status(401).json({ success: false, error: 'token 不对' });
  }

  const channel = String(req.body?.channel || 'custom').slice(0, 30);
  const externalId = String(req.body?.externalId || '').trim().slice(0, 80);
  const text = String(req.body?.text || '').trim().slice(0, 4000);
  if (!text) {
    return res.status(400).json({ success: false, error: '消息内容为空' });
  }

  try {
    let userId = String(req.body?.userId || '').trim();
    if (!userId) {
      if (!externalId) {
        return res.status(400).json({ success: false, error: '要么给 userId，要么给 externalId' });
      }
      const mapped = await User.findOne({ wecomUserId: externalId }).select('_id').lean();
      if (!mapped) {
        return res.status(404).json({
          success: false,
          error: '这个聊天账号还没绑定后台用户：先在网页控制台生成绑定码，把 externalId 对到后台账号的 wecomUserId，或直接传 userId'
        });
      }
      userId = String(mapped._id);
    }

    const key = historyKey(channel, externalId || userId);
    const screenshots = [];
    const reply = await answerWithLocalComputer(text, userId, null, {
      history: getHistory(key),
      screenshots
    });

    // 和各通道保持一致：上屏前剥掉思考段/DSML 标记，用户只能看到人话
    const finalReply = XwwzhushouAgentService.sanitizeReply(String(reply || ''))
      || '这次没拿到结果，换个说法再试一次？';
    pushHistory(key, text, finalReply);
    logger.info('[通用聊天入口] 已处理', { channel, externalId, userId, imageCount: screenshots.length });

    return res.json({
      success: true,
      data: {
        reply: finalReply,
        images: screenshots.map((item) => ({
          mime: 'image/jpeg',
          data: Buffer.isBuffer(item.buffer) ? item.buffer.toString('base64') : String(item.base64 || '')
        }))
      }
    });
  } catch (error) {
    logger.error('[通用聊天入口] 失败', { error: error.message, channel, externalId });
    return res.status(500).json({ success: false, error: error.message });
  }
});

/** 适配器自检用 */
router.get('/ping', (req, res) => {
  res.json({ success: true, data: { enabled: Boolean(gatewayToken()), time: new Date().toISOString() } });
});

module.exports = router;

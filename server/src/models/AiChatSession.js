// src/models/AiChatSession.js
//
// 首页 AI 对话的「个人沙盒」。
//
// 一个用户一条记录（userId 唯一），Web 和手机共用同一份。
// 需求是：只要不是手动点清空，换设备打开还能接着上一段聊。
//
// 所以这里存的是对话本身，不是会话列表 —— 没有"新建对话"的概念，
// 清空即删除，简单到不会出错。
//
// 注意：只存聊天内容，不存模型名、不存 token、不存任何业务数据。

const mongoose = require('../storage/orm');

// 单条消息上限。留够一段长回答，又不至于让一条记录撑到几 MB
const MAX_CONTENT_LENGTH = 8000;
// 总共保留的消息条数：一个人正常用几个月也到不了，超了从最早的开始丢
const MAX_MESSAGES = 200;
// 卡片（结构化结果）只留一个 JSON，限制它的大小
const MAX_CARDS_BYTES = 4000;

const messageSchema = new mongoose.Schema({
  role: {
    type: String,
    enum: ['user', 'assistant'],
    required: true
  },
  content: {
    type: String,
    default: '',
    maxlength: MAX_CONTENT_LENGTH
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  // 前端渲染用的结构化卡片，各端可以不认，认不出来就当纯文本
  cards: {
    type: mongoose.Schema.Types.Mixed,
    default: undefined
  }
}, { _id: false });

const aiChatSessionSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true
  },
  messages: {
    type: [messageSchema],
    default: []
  },
  // 每次写入 +1，将来要做乐观锁或多端冲突提示时直接用
  version: {
    type: Number,
    default: 0
  },
  // 最后是哪个端写的：web / ios / harmony / android，出问题好排查
  lastClient: {
    type: String,
    default: '',
    maxlength: 20
  },
  lastActiveAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true,
  collection: 'ai_chat_sessions'
});

/**
 * 把前端传来的消息洗一遍：
 *   - 只认 user / assistant 两种角色
 *   - 掐掉超长内容
 *   - 丢掉空消息
 *   - 超出条数从最早的开始丢
 */
aiChatSessionSchema.statics.sanitizeMessages = function sanitizeMessages(input) {
  if (!Array.isArray(input)) return [];

  const cleaned = [];
  input.forEach((item) => {
    if (!item || typeof item !== 'object') return;
    const role = item.role === 'assistant' ? 'assistant' : (item.role === 'user' ? 'user' : '');
    if (!role) return;

    const content = String(item.content == null ? '' : item.content).slice(0, MAX_CONTENT_LENGTH);
    if (!content.trim()) return;

    const time = item.createdAt || item.timestamp;
    const createdAt = time && !Number.isNaN(new Date(time).getTime()) ? new Date(time) : new Date();

    const message = { role, content, createdAt };

    if (item.cards) {
      try {
        const serialized = JSON.stringify(item.cards);
        if (serialized.length <= MAX_CARDS_BYTES) message.cards = item.cards;
      } catch {
        // 循环引用之类，直接不要卡片
      }
    }

    cleaned.push(message);
  });

  return cleaned.slice(-MAX_MESSAGES);
};

aiChatSessionSchema.statics.MAX_MESSAGES = MAX_MESSAGES;

module.exports = mongoose.model('AiChatSession', aiChatSessionSchema);

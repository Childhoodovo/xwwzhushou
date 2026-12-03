const AiChatSession = require('../models/AiChatSession');
const User = require('../models/User');

/**
 * 「个人沙盒」的读写入口。
 *
 * 同一个人只有一份对话：首页 AI（web / 手机）和企微私聊的小蛙蛙助手
 * 都通过这里读写同一个 AiChatSession，所以三端上下文是连着的。
 *
 * 群聊不写库：群里是一群人，没有"某个人的对话"这回事。
 */

const MAX_MESSAGES = AiChatSession.MAX_MESSAGES;
const MAX_CONTENT = 8000;

function toDate(value) {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(time) ? new Date() : new Date(time);
}

/** 企微 userid → 后台用户 _id；认不出来（没扫过码登录）返回 null */
async function resolveUserIdByWecom(wecomUserId) {
  const safe = String(wecomUserId || '').trim();
  if (!safe) return null;
  const user = await User.findOne({ wecomUserId: safe }).select('_id').lean();
  return user?._id || null;
}

/** 取最近 N 条给模型当上下文 */
async function loadMessages(userId, { limit = 8 } = {}) {
  if (!userId) return [];
  const doc = await AiChatSession.findOne({ userId }).select('messages').lean();
  const messages = Array.isArray(doc?.messages) ? doc.messages : [];
  return messages.slice(-Math.max(0, limit));
}

/** 追加一轮问答（原子写，不覆盖别人刚写的消息） */
async function appendTurn(userId, { question, answer, client = 'wecom' } = {}) {
  if (!userId) return null;

  const now = new Date();
  const turn = [{
    role: 'user',
    content: String(question || '').slice(0, MAX_CONTENT),
    createdAt: now
  }];
  const finalAnswer = String(answer || '').slice(0, MAX_CONTENT);
  if (finalAnswer.trim()) {
    turn.push({ role: 'assistant', content: finalAnswer, createdAt: now });
  }

  return AiChatSession.findOneAndUpdate(
    { userId },
    {
      $push: { messages: { $each: turn, $slice: -MAX_MESSAGES } },
      $set: { lastClient: String(client || '').slice(0, 20), lastActiveAt: now },
      $inc: { version: 1 }
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).lean();
}

/**
 * 合并服务端已有消息与前端这份。
 *
 * 首页是「全量覆盖」保存，如果企微刚插了两条、网页手上还是旧列表，
 * 直接覆盖就会把企微那两句吃掉。这里按「角色+内容+毫秒时间」去重后
 * 按时间排序，两边的消息都留下。
 */
function mergeMessages(base, incoming) {
  const seen = new Set();
  const merged = [];

  [...(base || []), ...(incoming || [])].forEach((item) => {
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) return;

    const content = String(item.content == null ? '' : item.content).slice(0, MAX_CONTENT);
    if (!content.trim()) return;

    const message = { role: item.role, content, createdAt: toDate(item.createdAt) };
    if (item.cards) message.cards = item.cards;

    const key = `${message.role}|${message.createdAt.getTime()}|${content}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(message);
  });

  merged.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return merged.slice(-MAX_MESSAGES);
}

module.exports = {
  MAX_MESSAGES,
  resolveUserIdByWecom,
  loadMessages,
  appendTurn,
  mergeMessages
};

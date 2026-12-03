// src/services/WecomAibotService.js
//
// 企业微信「智能机器人」长连接（API 模式）
//
// 协议：连 wss://openws.work.weixin.qq.com → 发 aibot_subscribe（BotID + Secret）
//      ← aibot_msg_callback  用户在群里 @机器人 / 单聊发消息
//      → aibot_respond_msg   带回调里的 req_id 回复（stream 类型可边生成边刷新）
//
// 为什么用长连接而不是 URL 回调：
//   长连接由服务端主动连出，消息明文、不需要公网域名、不需要 AES 加解密，
//   与已有 /callback（微信客服）互不影响。
//
// 环境变量：
//   WECOM_AIBOT_BOT_ID   机器人详情页的 BotID（aib_xxx）
//   WECOM_AIBOT_SECRET   机器人详情页的 Secret
//   WECOM_AIBOT_ENABLED  设为 false 可临时关闭（默认 true）
//
// 注意：同一个机器人只允许一条长连接，新连接会踢掉旧连接，
//      所以 PM2 必须单实例（instances=1）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const logger = require('../utils/logger');
const XwwzhushouAgentService = require('./XwwzhushouAgentService');
const LocalComputerTool = require('./LocalComputerTool');
const AiChatSandbox = require('./AiChatSandboxService');
const WecomPushService = require('./WecomPushService');
const { BOT_NAME } = require('../config/bot');

/**
 * 一律用 ws 库，不用 Node 内置的 globalThis.WebSocket。
 *
 * 线上实测（Node v24.13.0）：内置 WebSocket 是 undici 实现，连企微长连接会在**握手阶段**
 * 就被服务端断开 —— 客户端只收到 close 1006，open 事件根本不触发，
 * 表现为日志里反复「正在连接 / 连接已断开」，机器人一句话都不回。
 * 同一凭证、同一网络下用 ws 8.x 立刻能订阅成功。所以这里不做「谁先用谁」的自动选择。
 */
let WebSocketImpl = null;
try {
  // eslint-disable-next-line global-require
  WebSocketImpl = require('ws');
} catch (error) {
  logger.error('[企微机器人] 缺少 ws 依赖，长连接无法建立', { error: error.message });
  WebSocketImpl = globalThis.WebSocket;
}

const WS_URL = String(process.env.WECOM_AIBOT_WS_URL || 'wss://openws.work.weixin.qq.com').trim();
const MAX_HISTORY_MESSAGES = 8;      // 每个会话保留的最近对话条数（user+assistant 各算一条）
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 小时没说话就清掉上下文
const STREAM_MIN_INTERVAL_MS = 1200; // 流式刷新节流：企微限制 30 条/分钟
const MAX_SEEN_MSG = 300;
const RECONNECT_MAX_MS = 30000;
// 没有 msgid 的消息只能用「群+人+内容」指纹去重，窗口不能太短，
// 否则企微重推一次就多回一遍。
const FINGERPRINT_WINDOW_MS = 60 * 1000;
// 单个会话的回复熔断：一分钟内最多回几条。
// 去重是防「同一条消息重复推」，熔断是兜底「不管什么原因，别在群里刷屏」。
const REPLY_WINDOW_MS = 60 * 1000;
const REPLY_WINDOW_MAX = 6;
// 用户连发消息时的最大合并轮次：超过就不再打断重来，避免一直被最后一句拖着跑
const MAX_MERGE_ROUNDS = 5;
// 单条消息最多带几张图（模型侧也只取前 4 张）
const MAX_IMAGES_PER_MESSAGE = 4;

// 同一台机器只允许一个进程持有企微长连接（跨进程文件锁，path 在系统临时目录）
const LINK_LOCK_FILE = path.join(os.tmpdir(), 'wecom-aibot-link.lock');

let socket = null;
let running = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let cleanupTimer = null;
/** 本次订阅的 req_id：服务端回执里没有 cmd 字段，只能靠它认领 */
let subscribeReqId = '';

// chatid（群）或 dm:userid（单聊）→ { messages, updatedAt }
const sessions = new Map();
// 已处理过的 msgid，防止企微重推导致重复回答
const seenMsgIds = new Map();

// 串行队列：模型单卡跑并发只会更慢，企微也限制同一机器人最多 3 条交互中
let taskQueue = Promise.resolve();

function getConfig() {
  return {
    botId: String(process.env.WECOM_AIBOT_BOT_ID || '').trim(),
    secret: String(process.env.WECOM_AIBOT_SECRET || '').trim(),
    enabled: String(process.env.WECOM_AIBOT_ENABLED || 'true').toLowerCase() !== 'false'
  };
}

function isConfigured() {
  const { botId, secret } = getConfig();
  return Boolean(botId && secret);
}

function genReqId() {
  return `xwwzhushou-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 去掉群消息里的 @机器人 前缀（企微会把 @提及 原样带进 content） */
function stripMention(text) {
  return String(text || '')
    .replace(/@[^\s@]{1,30}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 只取消息里的文字，用于「用户连发消息时合并」判断。
 * 带图的消息返回空串：合并只拼文字，图片会丢，不如让它单独排队处理。
 */
function textOfMessage(body) {
  const msgtype = String(body?.msgtype || '').toLowerCase();
  if (msgtype === 'text') return stripMention(body?.text?.content);
  if (msgtype === 'voice') return stripMention(body?.voice?.content);
  if (msgtype === 'mixed') {
    const items = Array.isArray(body?.mixed?.msg_item) ? body.mixed.msg_item : [];
    if (items.some((item) => item?.msgtype === 'image')) return '';
    return stripMention(
      items.filter((item) => item?.msgtype === 'text').map((item) => item?.text?.content || '').join('\n')
    );
  }
  return '';
}

function remember(msgKey) {
  seenMsgIds.set(msgKey, Date.now());
  if (seenMsgIds.size > MAX_SEEN_MSG) {
    const oldest = seenMsgIds.keys().next().value;
    seenMsgIds.delete(oldest);
  }
}

/**
 * 去重。有 msgid 就永久去重；没有 msgid 时退化成「群+人+内容」指纹的短窗口去重。
 * 老代码在 msgid 缺失时直接 return false，等于完全放弃去重，
 * 而连接抖动时企微必然重推，同一条消息就会被无限重复回答。
 */
function markSeen(msgId, fingerprintKey) {
  if (msgId) {
    const key = `id:${msgId}`;
    if (seenMsgIds.has(key)) return true;
    remember(key);
    return false;
  }
  if (!fingerprintKey) return false;
  const key = `fp:${fingerprintKey}`;
  const last = seenMsgIds.get(key);
  if (last && Date.now() - last < FINGERPRINT_WINDOW_MS) return true;
  remember(key);
  return false;
}

function messageFingerprint(body) {
  const raw = [
    body?.chatid || 'nochat',
    body?.from?.userid || 'nouser',
    body?.msgtype || '',
    body?.text?.content || '',
    // 图片消息没有 text，不带上 url 会把「连发两张不同图片」当成重复消息丢掉
    body?.image?.url || body?.image?.md5 || '',
    // 群里的图文混排是 mixed，内容全在 msg_item 里，整体带上才能正确去重
    body?.mixed ? JSON.stringify(body.mixed) : '',
    body?.voice?.content || ''
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

// ---- 图片消息（模型只吃 base64，企微给的是加密媒体 url）------------------

const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/** 按文件头认图片格式：企微下载回来的响应不一定带可用的 content-type */
function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

/**
 * 企微智能机器人的图片是加密媒体：下载回来是密文，要用 aeskey 解。
 * 规则同企微官方：key = base64(aeskey + '=')，AES-256-CBC，iv = key 前 16 字节。
 */
function decryptWecomMedia(buf, aeskey) {
  try {
    const key = Buffer.from(`${aeskey}=`, 'base64');
    if (key.length !== 32) return null;
    const iv = key.subarray(0, 16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    return Buffer.concat([decipher.update(buf), decipher.final()]);
  } catch (error) {
    return null;
  }
}

/**
 * 图片解密用的 AESKey。
 * 单聊 image 回包偶尔会带 image.aeskey，但群里 mixed 的 image 只有 url，
 * 官方口径是「与回调配置里的 EncodingAESKey 相同」，所以这里再兜一层环境变量。
 */
function getMediaAesKey() {
  return String(process.env.WECOM_AIBOT_AES_KEY || process.env.WECOM_CALLBACK_AES_KEY || '').trim();
}

/** 下载一张图片并转成 { mime, base64 }；拿不到合法图片时返回 null */
async function fetchWecomImage(image) {
  const url = String(image?.url || '').trim();
  if (!url) return null;

  const resp = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}`);
  const raw = Buffer.from(await resp.arrayBuffer());
  if (raw.length > IMAGE_MAX_BYTES) throw new Error('图片超过 20MB');

  // 明文图片（企微某些场景给的就是可直接读的 COS 链接）
  const directMime = sniffImageMime(raw);
  if (directMime) return { mime: directMime, base64: raw.toString('base64') };

  const aesKey = String(image?.aeskey || '').trim() || getMediaAesKey();
  if (!aesKey) return null;

  const plain = decryptWecomMedia(raw, aesKey);
  if (!plain) return null;
  // 媒体解密后理论上就是图片本身；兼容「16 字节随机串 + 4 字节长度」的头，偏移再试一次
  for (const offset of [0, 20]) {
    const candidate = offset ? plain.subarray(offset) : plain;
    const mime = sniffImageMime(candidate);
    if (mime) return { mime, base64: candidate.toString('base64') };
  }
  return null;
}

// 每个会话的回复时间戳，用于熔断
const replyBuckets = new Map();

/** 超阈值就拒绝回复：宁可少回一句，也不能在群里刷屏 */
function allowReply(sessionKey) {
  const now = Date.now();
  const bucket = (replyBuckets.get(sessionKey) || []).filter((ts) => now - ts < REPLY_WINDOW_MS);
  if (bucket.length >= REPLY_WINDOW_MAX) {
    replyBuckets.set(sessionKey, bucket);
    return false;
  }
  bucket.push(now);
  replyBuckets.set(sessionKey, bucket);
  return true;
}

// ---- 跨进程连接锁 ------------------------------------------------------

let linkLockHeld = false;

function readLockPid() {
  try {
    const pid = Number(fs.readFileSync(LINK_LOCK_FILE, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程存在，只是没权限发信号
    return error.code === 'EPERM';
  }
}

/**
 * 抢连接锁。企微同一个机器人只认一条长连接，多开进程会互相踢线，
 * 每次重连都伴随消息重推，最终就是疯狂重复刷屏。
 * 抢不到锁就不连，把连接让给真正持有锁的进程。
 */
function acquireLinkLock() {
  if (linkLockHeld) return true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(LINK_LOCK_FILE, String(process.pid), { flag: 'wx' });
      linkLockHeld = true;
      logger.info('[企微机器人] 已获得长连接锁', { pid: process.pid, file: LINK_LOCK_FILE });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        logger.error('[企微机器人] 创建长连接锁失败', { error: error.message });
        return false;
      }
      const holder = readLockPid();
      if (holder && holder !== process.pid && isProcessAlive(holder)) {
        logger.warn('[企微机器人] 别的进程已占用长连接，本进程不再连接', { holderPid: holder });
        return false;
      }
      // 上次崩溃留下的僵尸锁，清掉重试
      try {
        fs.unlinkSync(LINK_LOCK_FILE);
      } catch {
        // 忽略：可能已被别人清掉
      }
    }
  }
  return false;
}

function releaseLinkLock() {
  if (!linkLockHeld) return;
  linkLockHeld = false;
  try {
    if (readLockPid() === process.pid) fs.unlinkSync(LINK_LOCK_FILE);
  } catch {
    // 忽略
  }
}

function getSession(key) {
  let session = sessions.get(key);
  if (!session) {
    session = { messages: [], updatedAt: Date.now() };
    sessions.set(key, session);
  }
  session.updatedAt = Date.now();
  return session;
}

/**
 * 私聊取上下文：优先读这个人的「个人沙盒」（首页 AI / 手机 / 企微共用一份），
 * 认不出人（没绑 wecomUserId）才退回内存，保证机器人不会因为没绑账号就不回话。
 */
async function getPrivateSession(sessionKey, body) {
  const wecomUserId = String(body?.from?.userid || '').trim();
  if (wecomUserId) {
    try {
      const userId = await AiChatSandbox.resolveUserIdByWecom(wecomUserId);
      if (userId) {
        const messages = await AiChatSandbox.loadMessages(userId, { limit: MAX_HISTORY_MESSAGES });
        const session = getSession(sessionKey);
        session.messages = messages;
        session.userId = userId;
        session.updatedAt = Date.now();
        return session;
      }
    } catch (error) {
      logger.warn('[企微机器人] 读取个人沙盒失败，退回内存上下文', { error: error.message });
    }
  }
  return getSession(sessionKey);
}

function pushHistory(session, question, answer) {
  session.messages.push({ role: 'user', content: question });
  if (answer) session.messages.push({ role: 'assistant', content: answer });
  if (session.messages.length > MAX_HISTORY_MESSAGES) {
    session.messages = session.messages.slice(-MAX_HISTORY_MESSAGES);
  }
  session.updatedAt = Date.now();
}

// ---- 帧收发 ------------------------------------------------------------

function sendFrame(payload) {
  if (!socket || socket.readyState !== 1) {
    logger.warn('[企微机器人] 连接未就绪，丢弃一帧', { cmd: payload?.cmd });
    return false;
  }
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch (error) {
    logger.error('[企微机器人] 发送失败', { error: error.message, cmd: payload?.cmd });
    return false;
  }
}

// 请求-回执配对：上传素材这类命令要等服务端回一个带 upload_id / media_id 的帧。
// 老实现只有"发出去"没有"等回执"，所以自建应用传的 media_id 被拒（40007）也发现不了。
const pendingAcks = new Map();

function sendFrameAwaitAck(cmd, body, timeoutMs = 20000) {
  const reqId = genReqId();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingAcks.delete(reqId);
      reject(new Error(`${cmd} 等待回执超时`));
    }, timeoutMs);

    pendingAcks.set(reqId, (data) => {
      clearTimeout(timer);
      pendingAcks.delete(reqId);
      if (data?.errcode && data.errcode !== 0) {
        reject(new Error(`${cmd} 失败 ${data.errcode}: ${data.errmsg || ''}`));
        return;
      }
      resolve(data || {});
    });

    if (!sendFrame({ cmd, headers: { req_id: reqId }, body })) {
      clearTimeout(timer);
      pendingAcks.delete(reqId);
      reject(new Error('长连接不可用'));
    }
  });
}

// 单个分片 512KB（协议上限 4MB，取小一点更稳），最多 100 片
const MEDIA_CHUNK_BYTES = 512 * 1024;

/**
 * 用「机器人自己的身份」上传临时素材，拿 media_id。
 *
 * 关键：不能用自建应用的 cgi-bin/media/upload —— 那样拿到的 media_id 机器人不认，
 * 回复时会报 40007 invalid media_id（线上实测踩过）。必须走机器人专属的三步上传。
 */
async function uploadMediaForBot(buffer, { filename = 'screenshot.jpg', type = 'image' } = {}) {
  if (!buffer || !buffer.length) throw new Error('素材内容为空');
  const totalChunks = Math.max(1, Math.ceil(buffer.length / MEDIA_CHUNK_BYTES));

  const init = await sendFrameAwaitAck('aibot_upload_media_init', {
    type,
    filename,
    total_size: buffer.length,
    total_chunks: totalChunks,
    md5: crypto.createHash('md5').update(buffer).digest('hex')
  });
  const uploadId = init?.body?.upload_id;
  if (!uploadId) throw new Error('上传初始化没有返回 upload_id');

  for (let index = 0; index < totalChunks; index += 1) {
    const piece = buffer.subarray(index * MEDIA_CHUNK_BYTES, (index + 1) * MEDIA_CHUNK_BYTES);
    await sendFrameAwaitAck('aibot_upload_media_chunk', {
      upload_id: uploadId,
      chunk_index: index,
      base64_data: piece.toString('base64')
    });
  }

  const finish = await sendFrameAwaitAck('aibot_upload_media_finish', { upload_id: uploadId }, 30000);
  const mediaId = finish?.body?.media_id;
  if (!mediaId) throw new Error('上传完成没有返回 media_id');
  return mediaId;
}

/**
 * 回复消息：同一个 stream.id 的内容会被覆盖刷新，不新增气泡。
 *
 * 这里是企微文本上屏的**唯一**出口，所以文本清洗只在这一处做：
 * 流式帧、收尾帧、占位文案全部经过它，不会出现「某条分支忘了洗」的情况。
 */
function respondStream(reqId, streamId, content, finish) {
  return sendFrame({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: {
      msgtype: 'stream',
      stream: {
        id: streamId,
        finish: Boolean(finish),
        content: XwwzhushouAgentService.sanitizeReply(content)
      }
    }
  });
}

/**
 * 以机器人身份补发一张图片（同一轮回复里，文字走 stream，图片单独一条）。
 *
 * 截图以前走自建应用 message/send，用户看到的是「某个应用」的消息；
 * 改成 aibot_respond_msg + image 后，图片和文字一样都是「小蛙蛙助手」发出来的。
 * media_id 来自上传临时素材（3 天有效，这里用完即弃）。
 */
function respondImage(reqId, mediaId) {
  if (!reqId || !mediaId) return false;
  return sendFrame({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: {
      msgtype: 'image',
      image: { media_id: String(mediaId) }
    }
  });
}

/**
 * 发送本轮收集到的截图。
 *
 * 机器人通道不可用时退回自建应用消息，宁可多发一条也不让用户点了没反应。
 */
async function sendScreenshotsAsBot(reqId, images, userId) {
  for (const image of images) {
    let sentByBot = false;
    try {
      const mediaId = await uploadMediaForBot(image.buffer, { filename: 'screenshot.jpg', type: 'image' });
      sentByBot = respondImage(reqId, mediaId);
      if (sentByBot) {
        logger.info('[企微机器人] 截图已作为机器人消息发出', { bytes: image.buffer.length });
        continue;
      }
      logger.warn('[企微机器人] 长连接不可用，截图退回自建应用消息');
    } catch (error) {
      logger.warn('[企微机器人] 机器人上传/发送截图失败，退回自建应用消息', { error: error.message });
    }

    if (sentByBot) continue;
    // 兜底：机器人这条路走不通时，至少让用户能看到图
    try {
      const uploaded = await WecomPushService.uploadImage(image.buffer, 'screenshot.jpg');
      if (!uploaded.ok) {
        logger.warn('[企微机器人] 兜底上传失败', { reason: uploaded.reason });
        continue;
      }
      await WecomPushService.sendImage({ userIds: [userId], mediaId: uploaded.mediaId });
    } catch (error) {
      logger.warn('[企微机器人] 兜底发送异常', { error: error.message });
    }
  }
}

// ---- 业务处理 ----------------------------------------------------------

// 每个会话正在进行的那一轮回答。用户在这轮思考期间又发消息时，
// 靠它拿到 reqId/streamId 和 AbortController，打断旧请求并把新话并进来。
const activeTurns = new Map();

/** 群聊一定带 chatid，单聊 chattype 是 single（单聊也可能带 chatid，不能只看 chatid） */
function sessionKeyOf(body) {
  const chatType = String(body?.chattype || '').toLowerCase();
  const isGroup = chatType === 'group' || (chatType !== 'single' && Boolean(body.chatid));
  return { isGroup, sessionKey: isGroup ? body.chatid : `dm:${body?.from?.userid || 'unknown'}` };
}

/**
 * 把回调 body 归一成「文字 + 图片引用」，不碰网络（便于单测）。
 * 群里「图片 + @机器人」企微给的是 mixed，文字和图片都在 mixed.msg_item[] 里，
 * 只认 text/image 的老逻辑会把它当不支持的类型。
 */
function parseInbound(body) {
  const msgtype = String(body?.msgtype || '').toLowerCase();
  const mixedItems = msgtype === 'mixed' && Array.isArray(body?.mixed?.msg_item) ? body.mixed.msg_item : [];

  const imageRefs = [];
  if (msgtype === 'image' && body?.image) imageRefs.push(body.image);
  for (const item of mixedItems) {
    if (item?.msgtype === 'image' && item.image && (item.image.url || item.image.media_id)) imageRefs.push(item.image);
  }
  // 兜底：msgtype 没写对但带了 image 字段，也当图片
  if (!imageRefs.length && body?.image && (body.image.url || body.image.media_id)) imageRefs.push(body.image);

  const textParts = [];
  if (msgtype === 'text') textParts.push(body?.text?.content || '');
  else if (msgtype === 'voice') textParts.push(body?.voice?.content || '');
  else if (msgtype === 'mixed') {
    for (const item of mixedItems) {
      if (item?.msgtype === 'text') textParts.push(item?.text?.content || '');
    }
  }

  return {
    msgtype,
    text: stripMention(textParts.join('\n')),
    imageRefs: imageRefs.slice(0, MAX_IMAGES_PER_MESSAGE),
    textLike: msgtype === 'text' || msgtype === 'voice' || msgtype === 'mixed'
  };
}

async function handleOneMessage(frame) {
  const reqId = frame?.headers?.req_id;
  const body = frame?.body || {};
  if (!reqId) return;

  if (markSeen(body.msgid, messageFingerprint(body))) {
    logger.info('[企微机器人] 重复消息，跳过', { msgid: body.msgid || '(无)', chatid: body.chatid || '' });
    return;
  }

  // 群聊一定带 chatid；单聊 chattype 是 single（单聊也可能带 chatid，不能只看 chatid）。
  // 之前写成 `chattype === 'group' || Boolean(chatid)`，单聊也被当成群聊，私聊的人设和工具就失效了。
  const { isGroup, sessionKey } = sessionKeyOf(body);
  const streamId = genReqId();

  // 熔断兜底：单会话一分钟内回复条数超限就静默丢弃。
  // 去重只能挡住「同一条消息重复推」，挡不住「一堆不同 msgid 的消息涌进来」，
  // 真要出循环，这里是最后一道闸。
  if (!allowReply(sessionKey)) {
    logger.warn('[企微机器人] 回复过于频繁，已熔断跳过', { chatid: body.chatid || '', isGroup });
    return;
  }

  // 一条消息只有一个 msgtype，图文「发在一起」时企微给的是 mixed，不是 text 也不是 image：
  //   · 单聊发图           → image（image.url 加密，5 分钟内有效）
  //   · 群里「图片 + @我」 → mixed，文字和图片都在 mixed.msg_item[] 里
  //   · 语音               → voice，企微直接给转写文本 voice.content，没有音频文件
  //   · 文件 / 视频        → file / video，暂不处理
  // 老代码只认 text/image，群里把图和 @ 发在一条消息里就必然落进「只看得懂文字和图片」的兜底。
  const inbound = parseInbound(body);
  const { msgtype } = inbound;
  const imageRefs = inbound.imageRefs;

  const images = [];
  let imageFailed = 0;
  for (const ref of imageRefs) {
    try {
      const img = await fetchWecomImage(ref);
      if (img) images.push(img);
      else imageFailed += 1;
    } catch (error) {
      imageFailed += 1;
      logger.warn('[企微机器人] 图片获取失败', { error: error.message, imageKeys: Object.keys(ref || {}) });
    }
  }

  if (!inbound.textLike && !images.length) {
    logger.warn('[企微机器人] 暂不支持的消息类型', {
      msgtype,
      bodyKeys: Object.keys(body || {}),
      sample: JSON.stringify(body).slice(0, 300)
    });
    respondStream(reqId, streamId, '我暂时只看得懂文字和图片，文件和视频还认不出来~', true);
    return;
  }

  // 说是图片却没给 url，或者下载/解密都失败：明确告诉用户图没拿到，别答非所问
  if (!images.length && (imageRefs.length > 0 || msgtype === 'image')) {
    logger.warn('[企微机器人] 图片取不到', {
      msgtype,
      bodyKeys: Object.keys(body || {}),
      imageKeys: Object.keys(imageRefs[0] || {}),
      imageFailed,
      sample: JSON.stringify(body).slice(0, 300)
    });
    respondStream(reqId, streamId, '这张图我没取到，麻烦再发一次，或者直接用文字说一下~', true);
    return;
  }

  // 文字来源：text / voice 转写 / mixed 里的 text 子项
  let question = inbound.text;
  if (!question) {
    if (!images.length) {
      respondStream(reqId, streamId, '在的，有什么可以帮你？', true);
      return;
    }
    question = '看看这张图片，说说你看到了什么、有没有需要注意的地方';
  }

  // 私聊 + （白名单 或 已绑定自己电脑的员工）：挂上「操作本机」工具，其余场景维持原来的陪伴/调度能力
  const senderUserId = String(body.from?.userid || '').trim();
  const useLocalControl = !isGroup && !images.length && await LocalComputerTool.needsLocalControl(senderUserId);

  logger.info('[企微机器人] 收到消息', {
    chatid: body.chatid || '',
    isGroup,
    userId: senderUserId || 'unknown',
    msgtype,
    images: images.length,
    localControl: useLocalControl,
    preview: question.slice(0, 40)
  });

  // 登记这一轮，后面同一会话再来消息时 enqueue 能找到它并打断
  const turn = {
    reqId,
    streamId,
    isGroup,
    controller: new AbortController(),
    extra: []
  };
  activeTurns.set(sessionKey, turn);

  // 先占位，避免干等（模型首次 token 可能要 5-20 秒）。
  // 私聊不查库，别再说「正在查」，否则用户会以为它真去查了。
  respondStream(reqId, streamId, isGroup ? `${BOT_NAME}正在查…` : `${BOT_NAME}正在想…`, false);

  // 私聊读个人沙盒，群聊仍用内存（群是一群人，没有某个人的对话）
  const session = isGroup ? getSession(sessionKey) : await getPrivateSession(sessionKey, body);
  let lastSentAt = Date.now();
  let latest = '';
  let answer = '';
  // 本轮要由机器人补发的截图（工具调用中途攒起来，回答结束后统一发）
  const botScreenshots = [];

  try {
    // 用户中途又发消息时 enqueue 会 abort 这一轮（抛 AbortError）。
    // 这里把新进来的几句并进问题重问一次，最终只回一条，不会先答一半再答一遍。
    let merges = 0;
    const mergeExtra = () => {
      question = [question, ...turn.extra].join('\n');
      turn.extra = [];
      turn.controller = new AbortController();
      latest = '';
      // 重问会重新走一遍工具，上一轮的截图作废，避免同一张图发两遍
      botScreenshots.length = 0;
      merges += 1;
      logger.info('[企微机器人] 用户补充了消息，合并后重新回答', {
        chatid: body.chatid || '',
        mergeRound: merges,
        preview: question.slice(0, 60)
      });
    };

    for (;;) {
      try {
        const onDelta = (text, finished) => {
          latest = text;
          if (finished) return;
          if (Date.now() - lastSentAt < STREAM_MIN_INTERVAL_MS) return;
          lastSentAt = Date.now();
          respondStream(reqId, streamId, `${text} …`, false);
        };

        answer = useLocalControl
          ? await answerWithLocalComputer(question, senderUserId, onDelta, {
            screenshots: botScreenshots,
            history: session.messages
          })
          : await XwwzhushouAgentService.ask(
            question,
            session.messages,
            onDelta,
            // 私聊只做陪伴：切人设且不挂业务工具，群聊维持原来的调度助手能力
            { privateChat: !isGroup, signal: turn.controller.signal, images }
          );
        // 极端情况：答案刚返回的同一瞬间才有新消息进来，同样要合并重来
        if (turn.extra.length === 0 || merges >= MAX_MERGE_ROUNDS) break;
        mergeExtra();
      } catch (error) {
        if (turn.extra.length === 0 || merges >= MAX_MERGE_ROUNDS) throw error;
        mergeExtra();
      }
    }
  } catch (error) {
    logger.error('[企微机器人] 回答失败', { error: error.message });
    answer = '我这边连模型出了点问题，等一下再问我一次？';
  } finally {
    activeTurns.delete(sessionKey);
  }

  const finalText = String(answer || latest || '').trim() || '这个问题我没查到内容，换个说法再问一次？';

  // 截图先以机器人身份发出，文字流最后收尾：
  // stream 的 finish 帧之后不应该再有同一 req_id 的回复，所以图必须排在它前面。
  if (botScreenshots.length) {
    await sendScreenshotsAsBot(reqId, botScreenshots, senderUserId);
  }
  respondStream(reqId, streamId, finalText, true);

  pushHistory(session, question, finalText);

  // 三合一：这一轮也写进同一个人的个人沙盒，首页/手机端能看到并接着聊
  if (!isGroup && session.userId) {
    try {
      await AiChatSandbox.appendTurn(session.userId, { question, answer: finalText, client: 'wecom' });
    } catch (error) {
      logger.warn('[企微机器人] 写入个人沙盒失败', { error: error.message });
    }
  }
}

/**
 * 白名单用户私聊：挂「操作本机」工具跑一轮。
 * 与普通私聊的唯一区别是这里真的把 tools/runner 交给模型，
 * 其余（人设、合并重问、流式）都走同一条链路。
 */
async function answerWithLocalComputer(question, userId, onDelta, ctx = {}) {
  const { agent } = await LocalComputerTool.resolveAgentForUser(userId, question);
  if (!agent) {
    // 分清「没绑电脑」「绑了多台没说编号」「绑了但没开机」「助手被停用」
    return LocalComputerTool.describeMissingAgent(userId, question);
  }

  return XwwzhushouAgentService.askWithTools(question, {
    systemPrompt: LocalComputerTool.buildSystemPrompt(agent),
    // 把这条会话的上下文一并带进去，否则"图呢""刚才那个"这类追问它一律答不上来
    history: Array.isArray(ctx.history) ? ctx.history : [],
    tools: [LocalComputerTool.LOCAL_CONTROL_TOOL],
    runner: LocalComputerTool.createRunner({
      agentId: agent.agentId,
      userId,
      question,
      // 截图不在这里发：先攒着，等这一轮回答结束后由外层以机器人身份统一发
      onScreenshot: (image) => {
        if (!Array.isArray(ctx.screenshots)) return false;
        ctx.screenshots.push(image);
        return true;
      }
    }),
    onDelta,
    temperature: 0.2,
    maxTokens: 1200,
    // 多步操作（开网页→点击→再点击）要连续跑几轮，单条命令最长 30 秒
    maxToolRounds: 5,
    timeoutMs: 110000,
    taskName: 'local-control'
  });
}

function enqueue(frame) {
  const body = frame?.body || {};

  // 同一会话正在思考时又发来一句：不进队列干等，直接并进这一轮。
  // 用户连发两句的真实体验是「第二句卡住」，这里把第一句的思考打断，合并成一次回答。
  const text = textOfMessage(body);
  const active = text ? activeTurns.get(sessionKeyOf(body).sessionKey) : null;

  if (active) {
    if (markSeen(body.msgid, messageFingerprint(body))) {
      logger.info('[企微机器人] 重复消息，跳过', { msgid: body.msgid || '(无)', chatid: body.chatid || '' });
      return Promise.resolve();
    }
    active.extra.push(text);
    logger.info('[企微机器人] 收到补充消息，打断当前思考并合并', {
      chatid: body.chatid || '',
      pending: active.extra.length,
      preview: text.slice(0, 40)
    });
    // 先给个反馈，让用户知道这句收到了；同一个 stream 会被最终答案覆盖
    respondStream(active.reqId, active.streamId, '嗯，你接着说，我一起答…', false);
    active.controller.abort();
    return Promise.resolve();
  }

  taskQueue = taskQueue
    .then(() => handleOneMessage(frame))
    .catch((error) => {
      logger.error('[企微机器人] 消息处理异常', { error: error.message, stack: error.stack });
    });
  return taskQueue;
}

// ---- 连接管理 ----------------------------------------------------------

function scheduleReconnect(reason) {
  if (!running) return;
  if (reconnectTimer) return;

  reconnectAttempt += 1;
  const delay = Math.min(1000 * 2 ** (reconnectAttempt - 1), RECONNECT_MAX_MS);
  logger.warn('[企微机器人] 将在稍后重连', { reason, delayMs: delay, attempt: reconnectAttempt });

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function onFrame(raw) {
  let data;
  try {
    data = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    logger.warn('[企微机器人] 收到非 JSON 帧');
    return;
  }

  // 订阅回执：服务端实际只回 { headers: { req_id }, errcode, errmsg }，没有 cmd 字段。
  // 老代码按 data.cmd === 'aibot_subscribe' 判断，永远匹配不上，
  // 于是日志里既看不到「订阅成功」也看不到「订阅失败」，出问题只能靠猜。改成按 req_id 认领。
  const isSubscribeAck =
    data.cmd === 'aibot_subscribe' ||
    (!data.cmd && subscribeReqId && data.headers && data.headers.req_id === subscribeReqId);

  if (isSubscribeAck) {
    if (data.errcode && data.errcode !== 0) {
      logger.error('[企微机器人] 订阅失败', { errcode: data.errcode, errmsg: data.errmsg });
    } else {
      logger.info('[企微机器人] 订阅成功，开始接收消息');
    }
    return;
  }

  // 上传素材的回执：必须排在「统一错误分流」前面，否则出错帧会被当作普通日志吞掉，
  // 调用方只能干等到超时（40007 那次就是这么被掩盖的）。
  const ackReqId = data?.headers?.req_id;
  if (ackReqId && pendingAcks.has(ackReqId)) {
    const handler = pendingAcks.get(ackReqId);
    handler(data);
    return;
  }

  if (data.errcode && data.errcode !== 0 && data.cmd !== 'aibot_msg_callback') {
    logger.warn('[企微机器人] 服务端返回错误', { cmd: data.cmd, errcode: data.errcode, errmsg: data.errmsg });
    return;
  }

  if (data.cmd === 'aibot_msg_callback') {
    enqueue(data);
    return;
  }

  // 其它事件（进入会话、卡片点击、反馈等）先只记日志
  if (data.cmd) {
    logger.info('[企微机器人] 未处理的事件', { cmd: data.cmd });
  }
}

function connect() {
  if (!running) return;

  const { botId, secret } = getConfig();
  if (!botId || !secret) {
    logger.warn('[企微机器人] 未配置 WECOM_AIBOT_BOT_ID / WECOM_AIBOT_SECRET，跳过启动');
    return;
  }

  logger.info('[企微机器人] 正在连接', { url: WS_URL });
  socket = new WebSocketImpl(WS_URL);

  socket.addEventListener('open', () => {
    reconnectAttempt = 0;
    logger.info('[企微机器人] WebSocket 已连接，发送订阅');
    subscribeReqId = genReqId();
    sendFrame({
      cmd: 'aibot_subscribe',
      headers: { req_id: subscribeReqId },
      body: { bot_id: botId, secret }
    });
  });

  socket.addEventListener('message', (event) => onFrame(event.data));

  socket.addEventListener('close', (event) => {
    logger.warn('[企微机器人] 连接已断开', { code: event?.code, reason: event?.reason });
    socket = null;
    scheduleReconnect('close');
  });

  socket.addEventListener('error', (event) => {
    logger.error('[企微机器人] 连接异常', { message: event?.message || event?.error?.message || 'unknown' });
  });
}

function start() {
  const { enabled } = getConfig();
  if (!enabled) {
    logger.info('[企微机器人] WECOM_AIBOT_ENABLED=false，不启动');
    return;
  }
  if (!isConfigured()) {
    logger.info('[企微机器人] 未配置 BotID/Secret，跳过启动');
    return;
  }
  if (running) return;

  // 抢不到锁就绝不连：多进程各连一条会互相踢线，是刷屏的根源
  if (!acquireLinkLock()) {
    logger.warn('[企微机器人] 未抢到长连接锁，本进程不启动机器人');
    return;
  }

  running = true;
  connect();

  cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, session] of sessions.entries()) {
      if (now - session.updatedAt > SESSION_TTL_MS) sessions.delete(key);
    }
    for (const [msgId, ts] of seenMsgIds.entries()) {
      if (now - ts > SESSION_TTL_MS) seenMsgIds.delete(msgId);
    }
    for (const [key, bucket] of replyBuckets.entries()) {
      if (!bucket.some((ts) => now - ts < REPLY_WINDOW_MS)) replyBuckets.delete(key);
    }
  }, 30 * 60 * 1000);
  if (cleanupTimer.unref) cleanupTimer.unref();
}

function stop() {
  running = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  if (socket) {
    try {
      socket.close();
    } catch {
      // 忽略关闭异常
    }
    socket = null;
  }

  // 打断所有在途回答，别让 AbortController 悬着
  for (const turn of activeTurns.values()) {
    try {
      turn.controller.abort();
    } catch {
      // 忽略
    }
  }
  activeTurns.clear();

  // 让出长连接锁，重启后新进程才能接管
  releaseLinkLock();
}

function status() {
  return {
    configured: isConfigured(),
    running,
    connected: Boolean(socket && socket.readyState === 1),
    sessions: sessions.size,
    queueLength: 0
  };
}

module.exports = {
  start,
  stop,
  status,
  isConfigured,
  // 通用聊天入口（QQ/微信/Telegram 等适配器）复用同一条链路
  answerWithLocalComputer,
  // 便于自测
  stripMention,
  parseInbound,
  respondImage,
  _enqueue: enqueue,
  _activeTurns: activeTurns
};

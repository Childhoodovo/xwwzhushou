/**
 * 企业微信应用消息推送
 *
 * 用途：把服务端的通知（任务完成、异常告警等）实时推到用户企业微信。
 *
 * 依赖环境变量（企微自建应用）：
 *   WECHAT_CORP_ID / WECHAT_CORP_SECRET / WECHAT_AGENT_ID
 *
 * 注意：WECHAT_CORP_SECRET 必须是「自建应用」的 Secret，且该应用可见范围包含接收人，
 * 否则 message/send 会返回 60011（无权限）/81013（用户不在可见范围）。
 */

const axios = require('axios');

const TOKEN_URL = 'https://qyapi.weixin.qq.com/cgi-bin/gettoken';
const SEND_URL = 'https://qyapi.weixin.qq.com/cgi-bin/message/send';
const UPLOAD_URL = 'https://qyapi.weixin.qq.com/cgi-bin/media/upload';
// 企微图片消息上限 2MB（jpg/png）
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

// access_token 缓存（企微有效期 7200s，这里提前 5 分钟过期，避免边界失败）
let tokenCache = { token: '', expiresAt: 0 };

function getConfig() {
  return {
    corpId: String(process.env.WECHAT_CORP_ID || '').trim(),
    corpSecret: String(process.env.WECHAT_CORP_SECRET || '').trim(),
    agentId: String(process.env.WECHAT_AGENT_ID || '').trim()
  };
}

/** 是否已配置推送所需参数（未配置时调用方直接跳过，不产生噪音日志） */
function isConfigured() {
  const { corpId, corpSecret, agentId } = getConfig();
  return Boolean(corpId && corpSecret && agentId);
}

async function getAccessToken() {
  const { corpId, corpSecret } = getConfig();
  if (!corpId || !corpSecret) {
    throw new Error('未配置 WECHAT_CORP_ID / WECHAT_CORP_SECRET');
  }
  const now = Date.now();
  if (tokenCache.token && tokenCache.expiresAt > now) {
    return tokenCache.token;
  }
  const resp = await axios.get(TOKEN_URL, {
    params: { corpid: corpId, corpsecret: corpSecret },
    timeout: 8000
  });
  const data = (resp && resp.data) || {};
  if (data.errcode !== 0 || !data.access_token) {
    throw new Error(`gettoken 失败: ${data.errcode || '?'} ${data.errmsg || ''}`);
  }
  const expiresIn = Number(data.expires_in) || 7200;
  tokenCache = {
    token: data.access_token,
    expiresAt: now + Math.max(60, expiresIn - 300) * 1000
  };
  return tokenCache.token;
}

function invalidateToken() {
  tokenCache = { token: '', expiresAt: 0 };
}

/**
 * 发文本卡片消息（通知栏显示标题 + 摘要，可点按钮打开链接）
 * @param {Object} params
 * @param {string[]} params.userIds 企业微信 userid 列表
 * @param {string} params.title 卡片标题
 * @param {string} params.description 卡片描述（建议 ≤ 400 字）
 * @param {string} [params.url] 点击跳转地址
 * @param {string} [params.btnText] 按钮文案
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function sendTextCard({ userIds = [], title = '', description = '', url = '', btnText = '查看详情' }) {
  const { agentId } = getConfig();
  if (!agentId) {
    return { ok: false, reason: '未配置 WECHAT_AGENT_ID' };
  }
  const touser = (userIds || []).map((item) => String(item || '').trim()).filter(Boolean).join('|');
  if (!touser) {
    return { ok: false, reason: '没有可推送的企业微信账号' };
  }

  const token = await getAccessToken();
  const payload = {
    touser,
    msgtype: 'textcard',
    agentid: Number(agentId),
    textcard: {
      title: String(title || '').slice(0, 128),
      description: String(description || '').slice(0, 400),
      url: String(url || ''),
      btntxt: String(btnText || '查看详情').slice(0, 4)
    },
    enable_id_trans: 0
  };

  const resp = await axios.post(
    `${SEND_URL}?access_token=${encodeURIComponent(token)}`,
    payload,
    { timeout: 8000 }
  );
  const data = (resp && resp.data) || {};
  if (data.errcode !== 0) {
    // token 失效类错误清缓存，下次重新获取
    if ([40001, 40014, 42001].includes(Number(data.errcode))) {
      invalidateToken();
    }
    return { ok: false, reason: `${data.errcode}: ${data.errmsg || ''}` };
  }
  return {
    ok: true,
    invalidUser: data.invaliduser || ''
  };
}

/**
 * 上传图片素材，拿到 media_id（3 天内有效，够用了）
 * @param {Buffer} buffer 图片二进制
 * @param {string} [filename]
 * @returns {Promise<{ok: boolean, mediaId?: string, reason?: string}>}
 */
async function uploadImage(buffer, filename = 'screenshot.jpg') {
  if (!buffer || !buffer.length) return { ok: false, reason: '图片内容为空' };
  if (buffer.length > MAX_IMAGE_BYTES) {
    return { ok: false, reason: `图片 ${Math.round(buffer.length / 1024)}KB，超过企微 2MB 上限` };
  }
  if (typeof FormData === 'undefined' || typeof Blob === 'undefined') {
    return { ok: false, reason: '当前 Node 版本不支持 FormData，请升级到 18+' };
  }

  try {
    const token = await getAccessToken();
    const form = new FormData();
    form.append('media', new Blob([buffer], { type: 'image/jpeg' }), filename);

    const resp = await fetch(
      `${UPLOAD_URL}?access_token=${encodeURIComponent(token)}&type=image`,
      { method: 'POST', body: form }
    );
    const data = await resp.json().catch(() => ({}));
    if (Number(data.errcode) !== 0 || !data.media_id) {
      if ([40001, 40014, 42001].includes(Number(data.errcode))) invalidateToken();
      return { ok: false, reason: `${data.errcode || '?'}: ${data.errmsg || '上传失败'}` };
    }
    return { ok: true, mediaId: data.media_id };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/**
 * 发图片消息
 * @param {Object} params
 * @param {string[]} params.userIds 企业微信 userid
 * @param {string} params.mediaId uploadImage 返回的 media_id
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function sendImage({ userIds = [], mediaId = '' }) {
  const { agentId } = getConfig();
  if (!agentId) return { ok: false, reason: '未配置 WECHAT_AGENT_ID' };
  if (!mediaId) return { ok: false, reason: '缺少 media_id' };

  const touser = (userIds || []).map((item) => String(item || '').trim()).filter(Boolean).join('|');
  if (!touser) return { ok: false, reason: '没有可推送的企业微信账号' };

  try {
    const token = await getAccessToken();
    const resp = await axios.post(
      `${SEND_URL}?access_token=${encodeURIComponent(token)}`,
      {
        touser,
        msgtype: 'image',
        agentid: Number(agentId),
        image: { media_id: mediaId },
        enable_id_trans: 0
      },
      { timeout: 8000 }
    );
    const data = (resp && resp.data) || {};
    if (data.errcode !== 0) {
      if ([40001, 40014, 42001].includes(Number(data.errcode))) invalidateToken();
      return { ok: false, reason: `${data.errcode}: ${data.errmsg || ''}` };
    }
    return { ok: true, invalidUser: data.invaliduser || '' };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

module.exports = {
  isConfigured,
  sendTextCard,
  uploadImage,
  sendImage
};

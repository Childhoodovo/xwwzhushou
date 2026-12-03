/**
 * 与服务端通信。
 *
 * 全部是出站请求：不监听端口、不做内网穿透，
 * 所以家里/公司 NAT 后面都能用，服务端也不需要知道电脑在哪。
 */

const REQUEST_TIMEOUT_MS = 15000;

function joinUrl(base, path) {
  return `${String(base || '').replace(/\/+$/, '')}${path}`;
}

async function request(base, path, { method = 'GET', body, token, timeoutMs = REQUEST_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['x-agent-token'] = token;

    const response = await fetch(joinUrl(base, path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });

    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      payload = { success: false, error: `服务端返回了非 JSON 内容（HTTP ${response.status}）` };
    }

    if (!response.ok) {
      const message = payload?.error || payload?.message || `HTTP ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function createClient(server) {
  return {
    async pair(code, meta) {
      const result = await request(server, '/api/local-agent/pair', { method: 'POST', body: { code, ...meta } });
      return result?.data || null;
    },

    async heartbeat(token, meta) {
      const result = await request(server, '/api/local-agent/heartbeat', { method: 'POST', body: meta, token });
      return result?.data || null;
    },

    async poll(token, { waitMs = 20000 } = {}) {
      const result = await request(server, `/api/local-agent/commands?waitMs=${Number(waitMs) || 20000}`, {
        token,
        timeoutMs: Number(waitMs) + 15000
      });
      return Array.isArray(result?.data) ? result.data : [];
    },

    /** 截图单独上传（图片太大，不能塞进 result 的 output） */
    async uploadImage(token, commandId, { mime = 'image/jpeg', data = '' } = {}) {
      const result = await request(server, `/api/local-agent/commands/${encodeURIComponent(commandId)}/image`, {
        method: 'POST',
        body: { mime, data },
        token,
        timeoutMs: 30000
      });
      return result?.data || null;
    },

    async report(token, commandId, payload) {
      const result = await request(server, `/api/local-agent/commands/${encodeURIComponent(commandId)}/result`, {
        method: 'POST',
        body: payload,
        token
      });
      return result?.data || null;
    }
  };
}

module.exports = { createClient, request };

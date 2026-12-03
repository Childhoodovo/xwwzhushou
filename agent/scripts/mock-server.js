const http = require('http');
const { URL } = require('url');

/**
 * 本地联调用的假服务端（不连数据库，不连真实后端）。
 *
 * 用法：
 *   1) node scripts/mock-server.js            启动，监听 3999
 *   2) node bin/xwwzhushou-agent.js install --code=12345678 --server=http://127.0.0.1:3999 --no-autostart
 *   3) node bin/xwwzhushou-agent.js run            另开窗口
 *   4) curl -X POST http://127.0.0.1:3999/dev/enqueue -H "Content-Type: application/json" -d "{\"action\":\"sys.info\"}"
 *
 * 只用于验证「配对 → 下发 → 执行 → 回传」这条链路，不要接到生产。
 */

const PORT = Number(process.env.MOCK_PORT || 3999);
const TOKEN = 'mock-token-0123456789';
const AGENT_ID = 'agent_mock';

const queue = [];
const results = new Map();

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        resolve({});
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  if (req.method === 'POST' && path === '/api/local-agent/pair') {
    const body = await readBody(req);
    console.log('[mock] 配对请求', { code: body.code, name: body.name, sessionId: body.sessionId });
    if (String(body.code) !== '12345678') return json(res, 400, { success: false, error: '配对码无效' });
    return json(res, 200, {
      success: true,
      data: { agentId: AGENT_ID, token: TOKEN, scope: 'control', allowRoots: [], name: body.name || 'mock-pc' }
    });
  }

  if (req.method === 'POST' && path === '/api/local-agent/heartbeat') {
    const body = await readBody(req);
    console.log('[mock] 心跳', { version: body.version, sessionId: body.sessionId, caps: (body.capabilities || []).join(',') });
    return json(res, 200, { success: true, data: { agentId: AGENT_ID, scope: 'control' } });
  }

  if (req.method === 'GET' && path === '/api/local-agent/commands') {
    if (req.headers['x-agent-token'] !== TOKEN) return json(res, 401, { success: false, error: 'token 不对' });
    const waitMs = Math.min(Number(url.searchParams.get('waitMs') || 20000), 25000);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (queue.length) {
        const command = queue.shift();
        console.log('[mock] 下发命令', command.action);
        return json(res, 200, { success: true, data: [command] });
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return json(res, 200, { success: true, data: [] });
  }

  if (req.method === 'POST' && path.startsWith('/api/local-agent/commands/')) {
    const commandId = decodeURIComponent(path.split('/')[4] || '');
    const body = await readBody(req);
    results.set(commandId, body);
    console.log('[mock] 收到结果', commandId, body.status, String(body.output || body.error || '').split('\n')[0]);
    return json(res, 200, { success: true, data: { commandId, ...body } });
  }

  if (req.method === 'POST' && path === '/dev/enqueue') {
    const body = await readBody(req);
    const command = {
      commandId: `cmd_mock_${Date.now()}`,
      action: body.action,
      payload: body.payload || {}
    };
    queue.push(command);
    console.log('[mock] 入队', command.action, JSON.stringify(command.payload));
    return json(res, 200, { success: true, data: command });
  }

  if (req.method === 'GET' && path === '/dev/results') {
    return json(res, 200, { success: true, data: Array.from(results.entries()).map(([id, body]) => ({ commandId: id, ...body })) });
  }

  json(res, 404, { success: false, error: '未实现的接口' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] 假服务端已启动：http://127.0.0.1:${PORT}（配对码 12345678）`);
});

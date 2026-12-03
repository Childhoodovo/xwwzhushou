// 小蛙蛙助手服务端
//
// 只保留内核：账号登录、本地电脑助手（配对/心跳/命令）、企微机器人。
// 大模型和机器人参数全部来自 .env，由根目录 setup.bat 的配置向导生成。

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const store = require('./storage/orm');
const logger = require('./utils/logger');

const authRoutes = require('./routes/auth');
const localAgentRoutes = require('./routes/localAgent');
const botGatewayRoutes = require('./routes/botGateway');
const WecomAibotService = require('./services/WecomAibotService');
const LocalAgentService = require('./services/LocalAgentService');

const PORT = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/xwwzhushou-agent';
const USE_LOCAL_STORE = String(process.env.STORE_DRIVER || 'local').toLowerCase() !== 'mongo';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/api', (req, res) => {
  res.json({ status: 'ok', service: 'xwwzhushou-agent-server', time: new Date().toISOString() });
});

app.use('/api/auth', authRoutes);
app.use('/api/local-agent', localAgentRoutes);
// QQ / 微信 / Telegram 等聊天适配器转发进来（x-bot-token 鉴权）
app.use('/api/bot', botGatewayRoutes);

// 控制台静态页（登录 / 绑定码 / 我的电脑）
app.use('/', express.static(path.join(__dirname, '..', '..', 'web')));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ success: false, error: '接口不存在' });
  }
  return res.sendFile(path.join(__dirname, '..', '..', 'web', 'index.html'));
});

app.use((error, req, res, next) => {
  logger.error('[服务端] 未捕获异常', { error: error.message, path: req.path });
  if (res.headersSent) return next(error);
  return res.status(500).json({ success: false, error: '服务器开小差了' });
});

async function main() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    logger.error('[服务端] JWT_SECRET 未配置或太短（至少 32 位），请先运行 setup.bat');
    process.exit(1);
  }

  if (USE_LOCAL_STORE) {
    await store.connect({ dataDir: process.env.LOCAL_DATA_DIR || path.join(__dirname, '..', 'data') });
    logger.info('[服务端] 使用本地加密存储', { dir: store.engine.dataDir });
  } else {
    await store.connect(MONGODB_URI);
    logger.info('[服务端] MongoDB 已连接', { database: store.connection.name });
    // 编号索引：一人多台电脑（本地存储不需要）
    await Promise.all([
      store.model('LocalAgent').init(),
      store.model('LocalCommand').init(),
      store.model('LocalPairCode').init()
    ]).catch((error) => logger.warn('[服务端] 索引创建失败', { error: error.message }));
  }

  app.listen(PORT, () => {
    logger.info(`[服务端] 已启动：http://localhost:${PORT}`);
    logger.info('[服务端] 控制台：浏览器打开上面的地址，用 setup 里设置的账号登录');
  });

  if (WecomAibotService.isConfigured()) {
    WecomAibotService.start();
    logger.info('[服务端] 企微机器人已启动');
  } else {
    logger.warn('[服务端] 企微机器人未配置（WECOM_AIBOT_BOT_ID / WECOM_AIBOT_SECRET 为空），跳过启动');
  }

  // 心跳超时的电脑标记离线，命令超时兜底
  const sweep = setInterval(() => {
    LocalAgentService.sweepStaleCommands?.();
  }, 60 * 1000);
  if (sweep.unref) sweep.unref();
}

main().catch((error) => {
  logger.error('[服务端] 启动失败', { error: error.message });
  process.exit(1);
});

function shutdown() {
  WecomAibotService.stop();
  if (USE_LOCAL_STORE) {
    try { store.engine.flush(); } catch { /* 关机时写盘失败也没别的办法 */ }
    process.exit(0);
  }
  store.connection.close().finally(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

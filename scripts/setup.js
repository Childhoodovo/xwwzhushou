#!/usr/bin/env node
/**
 * 小蛙蛙助手 · 配置向导
 *
 * 回答几个问题就行：
 *   1. MongoDB 连接串（本机默认）
 *   2. 大模型接口地址 / Key / 模型名（不配就没有 AI 可用）
 *   3. 企微智能机器人 BotID / Secret（不配就只能用网页控制台）
 *   4. 管理员账号密码（登录网页控制台）
 * 剩下的：生成密钥、写 .env、装依赖、建管理员账号，全自动。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const readline = require('readline/promises');
const { spawn, spawnSync } = require('child_process');
const { createRequire } = require('module');

const ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT, 'server');
const ENV_PATH = path.join(SERVER_DIR, '.env');

const C = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  red: '\u001b[31m'
};

function title(text) {
  console.log('');
  console.log(`${C.cyan}${C.bold}▶ ${text}${C.reset}`);
}

function ok(text) {
  console.log(`  ${C.green}✓${C.reset} ${text}`);
}

function tip(text) {
  console.log(`  ${C.dim}${text}${C.reset}`);
}

function readExistingEnv() {
  const map = {};
  try {
    const raw = fs.readFileSync(ENV_PATH, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      const hit = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (hit) map[hit[1]] = hit[2];
    }
  } catch {
    // 没有旧配置就全用默认值
  }
  return map;
}

/** 把用户填的地址补成完整的 /chat/completions */
function normalizeEndpoint(input, fallback) {
  const raw = String(input || '').trim() || fallback;
  let url = raw.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  if (/\/chat\/completions$/i.test(url)) return url;
  if (/\/v\d+$/i.test(url)) return `${url}/chat/completions`;
  if (/\/v\d+\//i.test(url)) return `${url.replace(/\/+$/, '')}/chat/completions`;
  return `${url}/v1/chat/completions`;
}

function writeEnv(values) {
  const lines = [
    '# 本文件由 setup.bat 生成，改完重启服务即可生效',
    '',
    '# ---- 基础 ----',
    `PORT=${values.port}`,
    `JWT_SECRET=${values.jwtSecret}`,
    '',
    '# ---- 数据存储：local = 本地加密文件（默认），mongo = MongoDB ----',
    `STORE_DRIVER=${values.storeDriver}`,
    `LOCAL_DATA_DIR=${values.dataDir}`,
    values.storeDriver === 'mongo' ? `MONGODB_URI=${values.mongoUri}` : '# 本地存储不需要 MONGODB_URI',
    '',
    '# ---- 机器人名字（私信里显示的名字）----',
    `AIBOT_NAME=${values.botName}`,
    '',
    '# ---- 大模型（OpenAI 兼容接口）----',
    `LLM_PROXY_TARGET_ENDPOINT=${values.llmEndpoint}`,
    `LLM_API_KEY=${values.llmApiKey}`,
    `AIBOT_MODEL=${values.model}`,
    `LLM_QUEUE_CONCURRENCY=${values.llmConcurrency}`,
    '',
    '# ---- 企微智能机器人 ----',
    `WECOM_AIBOT_BOT_ID=${values.botId}`,
    `WECOM_AIBOT_SECRET=${values.botSecret}`,
    `WECOM_AIBOT_ENABLED=${values.botEnabled}`,
    'WECOM_AIBOT_WS_URL=wss://openws.work.weixin.qq.com',
    `WECOM_AIBOT_AES_KEY=${values.aesKey}`,
    '',
    '# ---- 通用聊天入口（QQ/微信/Telegram/飞书/钉钉 适配器用的 token）----',
    `BOT_GATEWAY_TOKEN=${values.gatewayToken}`,
    '',
    '# ---- 谁能私信操作电脑（留空 = 绑定过电脑的人都可以）----',
    `AIBOT_LOCAL_AGENT_USERS=${values.allowUsers}`,
    '',
    '# ---- 个人版：只有一个账号、一台电脑，私信机器人就直接对应到它 ----',
    'PERSONAL_EDITION=true',
    ''
  ];
  fs.mkdirSync(SERVER_DIR, { recursive: true });
  fs.writeFileSync(ENV_PATH, lines.join('\n'), 'utf8');
}

function ensureDependencies() {
  const expressDir = path.join(SERVER_DIR, 'node_modules', 'express');
  if (fs.existsSync(expressDir)) {
    ok('依赖已存在，跳过安装');
    return true;
  }
  console.log(`  ${C.yellow}首次运行，正在安装依赖（需要联网，1~3 分钟）…${C.reset}`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['install', '--no-audit', '--no-fund'], {
    cwd: SERVER_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (result.status !== 0) {
    console.log(`  ${C.red}依赖安装失败，请检查网络后重新运行 setup.bat${C.reset}`);
    return false;
  }
  ok('依赖安装完成');
  return true;
}

/**
 * 连上服务端的数据存储跑一段逻辑，跑完落盘/断开。
 *
 * 模型在 require 时就会挑数据驱动，所以这几个环境变量必须先设好。
 */
async function withServerStore(values, handler) {
  const serverRequire = createRequire(path.join(SERVER_DIR, 'package.json'));

  process.env.STORE_DRIVER = values.storeDriver;
  process.env.LOCAL_DATA_DIR = values.dataDir || '';
  process.env.MONGODB_URI = values.mongoUri || '';
  process.env.JWT_SECRET = values.jwtSecret;

  const store = serverRequire('./src/storage/orm');
  if (values.storeDriver === 'mongo') {
    await store.connect(values.mongoUri);
  } else {
    await store.connect({ dataDir: values.dataDir || path.join(SERVER_DIR, 'data') });
  }

  try {
    return await handler(serverRequire);
  } finally {
    if (values.storeDriver === 'mongo') {
      await store.connection.close();
    } else {
      store.engine.flush();
    }
  }
}

async function ensureAdmin(values) {
  await withServerStore(values, async (serverRequire) => {
    const User = serverRequire('./src/models/User.js');
    let user = await User.findOne({ username: values.adminUser }).select('+password');
    if (user) {
      user.password = values.adminPassword;
      user.role = 'super_admin';
      if (values.adminEmail) user.email = values.adminEmail;
      await user.save();
      ok(`管理员「${values.adminUser}」已存在，密码已重置`);
    } else {
      user = new User({
        username: values.adminUser,
        email: values.adminEmail,
        password: values.adminPassword,
        role: 'super_admin'
      });
      await user.save();
      ok(`管理员「${values.adminUser}」已创建`);
    }
  });
}

/**
 * 个人版：配置完成就把「这台电脑」绑到管理员名下，不用再手动填绑定码。
 *
 * 走的是和网页生成绑定码完全相同的 service（generatePairCode → pairAgent），
 * 所以服务端记录、编号、token 校验都一致；同一台机器重复跑 setup 会替换旧记录，不会越积越多。
 */
async function bindLocalMachine(values) {
  const agentRequire = createRequire(path.join(ROOT, 'agent', 'package.json'));
  const platform = agentRequire('./src/platform');
  const configModule = agentRequire('./src/config');

  const info = await platform.detect();
  const meta = {
    machine: platform.machineFingerprint(info),
    name: info.hostname,
    os: info.os,
    osName: info.caption || info.osName,
    build: info.build,
    arch: info.arch,
    sessionId: info.sessionId,
    powershell: info.powershell,
    capabilities: info.capabilities,
    version: agentRequire('./package.json').version
  };

  return withServerStore(values, async (serverRequire) => {
    const User = serverRequire('./src/models/User.js');
    const LocalAgentService = serverRequire('./src/services/LocalAgentService.js');

    const user = await User.findOne({ username: values.adminUser });
    if (!user) throw new Error('管理员账号不存在，无法自动绑定本机');

    const { code } = await LocalAgentService.generatePairCode({
      user,
      targetUser: user,
      scope: 'control',
      note: 'setup.bat 自动绑定本机'
    });
    const paired = await LocalAgentService.pairAgent({ code, ...meta });

    // token 只有这一次能看到，按 agent 的 DPAPI 格式落到本地配置里
    const tokenEnc = await configModule.encryptToken(paired.token);
    configModule.writeConfig({
      ...configModule.defaultConfig(),
      server: `http://localhost:${values.port}`,
      agentId: paired.agentId,
      agentName: meta.name,
      scope: paired.scope || 'control',
      tokenEnc,
      allowRoots: paired.allowRoots || [],
      allowShell: (paired.scope || 'control') === 'full',
      sessionId: info.sessionId,
      pairedAt: new Date().toISOString()
    });

    return { agentId: paired.agentId, name: meta.name, seq: paired.seq || 1 };
  });
}

/** 装上开机自启并立刻拉起助手（和安装向导第 3 步是同一套逻辑） */
async function startLocalAgent() {
  const agentRequire = createRequire(path.join(ROOT, 'agent', 'package.json'));
  const autostart = agentRequire('./src/autostart');
  try {
    await autostart.stop();
  } catch (error) {
    // 没在跑就算了
  }
  try {
    await autostart.install();
  } catch (error) {
    tip(`开机自启没装上（${error.message}），这次先手动拉起`);
  }
  try {
    return await autostart.start();
  } catch (error) {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probe(url, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/** 已经在跑就直接用；没跑就在后台拉起 server，等端口起来再返回 */
async function ensureServerRunning(port, { waitMs = 30000 } = {}) {
  const base = `http://127.0.0.1:${port}`;
  if (await probe(`${base}/`)) return { started: false, url: `http://localhost:${port}` };

  const logDir = path.join(SERVER_DIR, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'console.log');
  const fd = fs.openSync(logFile, 'a');

  // 后台进程：窗口关掉也继续跑，输出写 server/logs/console.log
  const child = spawn(process.execPath, [path.join(SERVER_DIR, 'src', 'server.js')], {
    cwd: SERVER_DIR,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: process.env,
    windowsHide: true
  });
  child.unref();
  fs.closeSync(fd);

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(500);
    if (await probe(`${base}/`)) return { started: true, url: `http://localhost:${port}` };
  }
  throw new Error(`服务没能在 ${Math.round(waitMs / 1000)} 秒内起来，看一下 ${logFile}`);
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      // start 的第一个参数是窗口标题，留空才不会把 URL 当成标题
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      return true;
    }
    if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch (error) {
    return false;
  }
}

async function main() {
  console.log('');
  console.log(`${C.bold}  小蛙蛙助手 配置向导${C.reset}`);
  tip('企业微信 / Telegram 私信机器人 + 本地电脑助手，全部跑在你自己的电脑或服务器上。');
  tip('回车表示使用方括号里的默认值，Ctrl+C 可随时退出。');

  const existing = readExistingEnv();

  // 无人值守：node scripts/setup.js --answers answers.json（key 见 README「批量部署」）
  const answersFlag = process.argv.indexOf('--answers');
  let preset = null;
  if (answersFlag > -1 && process.argv[answersFlag + 1]) {
    preset = JSON.parse(
      fs.readFileSync(path.resolve(process.argv[answersFlag + 1]), 'utf8').replace(/^\uFEFF/, '')
    );
    tip(`已读取 ${process.argv[answersFlag + 1]}，不再逐项询问`);
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // 双击运行时窗口被关掉 / 输入被中断，要让脚本报错退出，而不是"看起来成功了"
  let closed = false;
  let finished = false;
  rl.on('close', () => {
    closed = true;
    // Ctrl+C / 关窗口 / 输入中断：直接失败退出，不要留下"已完成"的假象
    if (!finished) {
      console.log('');
      console.log(`  ${C.yellow}配置没有完成（输入中断了），重新双击 setup.bat 再试。${C.reset}`);
      process.exit(1);
    }
  });

  const ask = async (question, def, key) => {
    if (preset && preset[key] !== undefined && preset[key] !== '') return String(preset[key]).trim();
    if (closed) throw new Error('输入被中断，请重新运行 setup.bat');
    const suffix = def ? ` ${C.dim}[${def}]${C.reset}` : '';
    const answer = (await rl.question(`  ${question}${suffix}: `)).trim();
    return answer || def || '';
  };

  try {
    title('1 / 4  数据存储');
    tip('默认存成一个本地加密文件，不用装数据库；也可以选 MongoDB（已有云库/本机库时用）。');
    const storeAnswer = (await ask(
      '存储方式：1 = 本地加密文件，2 = MongoDB',
      existing.STORE_DRIVER === 'mongo' ? '2' : '1',
      'store'
    )).trim();
    const useMongo = storeAnswer === '2' || /mongo/i.test(storeAnswer);
    const storeDriver = useMongo ? 'mongo' : 'local';
    const mongoUri = useMongo
      ? await ask('MongoDB 连接串', existing.MONGODB_URI || 'mongodb://127.0.0.1:27017/xiaowawa-agent', 'mongoUri')
      : '';
    const dataDir = useMongo
      ? ''
      : await ask('数据文件夹（里面是加密后的数据文件）', existing.LOCAL_DATA_DIR || path.join(SERVER_DIR, 'data'), 'dataDir');
    const port = await ask('网页控制台端口', existing.PORT || '3000', 'port');

    title('2 / 4  大模型（不配就没有 AI 可用）');
    tip('任何 OpenAI 兼容接口都行：DeepSeek、通义、Kimi、Ollama、one-api 等。');
    const llmBase = await ask(
      '接口地址（可以只填到 /v1）',
      existing.LLM_PROXY_TARGET_ENDPOINT || 'https://api.deepseek.com/v1',
      'llmBase'
    );
    const llmEndpoint = normalizeEndpoint(llmBase, 'https://api.deepseek.com/v1');
    const llmApiKey = await ask('API Key', existing.LLM_API_KEY || '', 'llmApiKey');
    const model = await ask('模型名', existing.AIBOT_MODEL || 'deepseek-chat', 'model');
    const llmConcurrency = await ask('模型并发数', existing.LLM_QUEUE_CONCURRENCY || '2', 'llmConcurrency');
    const botName = await ask('机器人叫什么名字', existing.AIBOT_NAME || '小蛙蛙助手', 'botName');

    title('3 / 4  企业微信智能机器人（可跳过）');
    tip('企微管理后台 → 应用管理 → 智能机器人 → 拿到 BotID 和 Secret。');
    tip('不填也能用：只能通过网页控制台管电脑，私信机器人不可用。');
    const botId = await ask('BotID', existing.WECOM_AIBOT_BOT_ID || '', 'botId');
    const botSecret = await ask('Secret', existing.WECOM_AIBOT_SECRET || '', 'botSecret');
    const aesKey = await ask('消息加密 Key（没有留空）', existing.WECOM_AIBOT_AES_KEY || '', 'aesKey');
    const botEnabled = botId && botSecret ? 'true' : 'false';
    const allowUsers = await ask(
      '允许私信操作电脑的企微 userid（逗号分隔，留空=绑定过就行）',
      existing.AIBOT_LOCAL_AGENT_USERS || '',
      'allowUsers'
    );

    title('4 / 4  管理员账号（登录网页控制台用）');
    const adminUser = await ask('用户名', 'admin', 'adminUser');
    const adminEmail = await ask('邮箱', existing.ADMIN_EMAIL || 'admin@example.com', 'adminEmail');
    let adminPassword = await ask('密码（至少 6 位）', '', 'adminPassword');
    while (!adminPassword || adminPassword.length < 6) {
      console.log(`  ${C.yellow}密码至少 6 位，请重新输入${C.reset}`);
      adminPassword = await ask('密码（至少 6 位）', '');
    }

    finished = true;
    rl.close();

    const jwtSecret = existing.JWT_SECRET && existing.JWT_SECRET.length >= 32
      ? existing.JWT_SECRET
      : crypto.randomBytes(32).toString('hex');

    const values = {
      port,
      mongoUri,
      storeDriver,
      dataDir,
      jwtSecret,
      // 通用聊天入口的 token：随机生成，适配器（Telegram/QQ/飞书…）里的 x-bot-token 填它
      gatewayToken: crypto.randomBytes(24).toString('hex'),
      llmEndpoint,
      llmApiKey,
      model,
      llmConcurrency,
      botName,
      botId,
      botSecret,
      botEnabled,
      aesKey,
      allowUsers,
      adminUser,
      adminEmail,
      adminPassword
    };

    title('写入配置');
    writeEnv(values);
    ok(`已写入 ${ENV_PATH}`);
    ok(`数据：${storeDriver === 'mongo' ? `MongoDB ${mongoUri}` : `本地加密文件 ${dataDir}`}`);
    ok(`大模型：${model} @ ${llmEndpoint}`);
    ok(`机器人：${botEnabled === 'true' ? '已配置' : '未配置（只启用网页控制台）'}`);

    title('安装依赖');
    if (!ensureDependencies()) process.exit(1);

    title('初始化管理员');
    await ensureAdmin(values);

    // ---- 个人版：配置完就把本机绑上，网页登录直接能看到 ----
    title('绑定这台电脑');
    let bound = null;
    const agentEntry = path.join(ROOT, 'agent', 'bin', 'xwwzhushou-agent.js');
    if (process.platform !== 'win32' || !fs.existsSync(agentEntry)) {
      tip('当前不是 Windows 或缺少 agent 目录，跳过自动绑定');
      tip('可以在网页里点「＋ 绑定新电脑」生成绑定码，再到目标电脑上配对');
    } else {
      try {
        bound = await bindLocalMachine(values);
        ok(`已绑定本机：${bound.seq} 号电脑「${bound.name}」`);
        const running = await startLocalAgent();
        ok(running
          ? '助手已常驻（已设为开机自启）'
          : '开机自启已设置，助手这次没起来，重启电脑后会自动运行');
      } catch (error) {
        bound = null;
        console.log(`  ${C.yellow}自动绑定本机失败：${error.message}${C.reset}`);
        tip('不影响使用：打开网页点「＋ 绑定新电脑」手动配对即可');
      }
    }

    // ---- 服务直接在后台起来，然后弹浏览器 ----
    title('启动服务');
    let consoleUrl = `http://localhost:${port}`;
    try {
      const server = await ensureServerRunning(port);
      consoleUrl = server.url;
      ok(server.started ? '服务已在后台启动' : '服务已经在运行');
    } catch (error) {
      console.log(`  ${C.yellow}${error.message}${C.reset}`);
      tip('先双击 start.bat 手动启动，再打开下面的地址');
    }
    if (openBrowser(consoleUrl)) ok(`已打开浏览器 ${consoleUrl}`);
    else tip(`浏览器没打开的话，手动访问 ${consoleUrl}`);

    console.log('');
    console.log(`${C.green}${C.bold}  配置完成！${C.reset}`);
    console.log('');
    if (bound) {
      console.log(`  ✓ 这台电脑已绑定为 ${C.bold}${bound.seq} 号${C.reset}（${bound.name}），登录就能看到`);
      console.log(`  ✓ 用 ${C.bold}${adminUser}${C.reset} 登录 ${C.cyan}${consoleUrl}${C.reset} 即可开始`);
      console.log('');
      console.log(`  个人版一台电脑就够：换机器用列表里的「${C.bold}换绑${C.reset}」，把新码填到新电脑上`);
      console.log(`  要接别的电脑：把 agent 文件夹拷过去，双击 ${C.bold}agent\\scripts\\install.bat${C.reset} 配对`);
    } else {
      console.log(`  用 ${C.bold}${adminUser}${C.reset} 登录 ${C.cyan}${consoleUrl}${C.reset}`);
      console.log(`  页面里点「${C.bold}＋ 绑定新电脑${C.reset}」生成 8 位码，`);
      console.log(`  在目标电脑上双击 ${C.bold}agent\\scripts\\install.bat${C.reset}，把码填进去`);
    }
    console.log('');
    tip('改了 .env 之后重启 start.bat 生效；机器人日志在 server/logs 下。');
  } catch (error) {
    if (rl) rl.close();
    console.log('');
    console.log(`  ${C.red}配置失败：${error.message}${C.reset}`);
    if (/ECONNREFUSED|Server selection timed out/i.test(error.message)) {
      tip('连不上 MongoDB：确认它已启动（Windows 服务里找 MongoDB），或把连接串换成云数据库地址。');
    }
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { main, bindLocalMachine, ensureServerRunning, openBrowser };

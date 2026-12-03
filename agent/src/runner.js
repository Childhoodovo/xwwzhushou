const fs = require('fs');

const configModule = require('./config');
const { detect, machineFingerprint } = require('./platform');
const { createClient } = require('./api');
const executor = require('./executor');
const targets = require('./targets');
const logger = require('./logger');

/**
 * 常驻主循环：心跳 + 长轮询 + 执行 + 回传。
 *
 * 长轮询挂了就指数退避重连；token 失效（401）直接退出并提示重新配对，
 * 不要在这里死循环刷服务端。
 */

const HEARTBEAT_MS = 15000;
const MAX_BACKOFF_MS = 60000;
// 应用清单 6 小时重扫一次；扫描失败或为空时 5 分钟后再试，
// 否则新装的软件永远不出现在服务端的「能打开什么」里。
const APPS_REFRESH_MS = 6 * 3600 * 1000;
const APPS_RETRY_MS = 5 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 网页上改了权限，得让它真的生效。
 *
 * 以前服务端只改数据库，本地还按旧 scope 拦命令，表现就是「后台调到高危，还是说权限不够」。
 * 心跳回包里带着当前 scope，这里对齐一次：变了就写回本地配置，后续命令按新权限判断。
 */
function applyRemoteScope(config, data) {
  const remote = String(data?.scope || '').trim();
  if (!remote || remote === config.scope) return;
  config.scope = remote;
  config.allowShell = remote === 'full';
  try {
    configModule.writeConfig(config);
  } catch (error) {
    logger.warn(`权限已切换为 ${remote}，但写配置失败：${error.message}`);
  }
  logger.info(`权限已按网页设置调整为 ${remote}`);
}

async function run() {
  const config = configModule.readConfig();
  if (!config || !config.tokenEnc) {
    logger.error('还没配对。先运行： xwwzhushou-agent install');
    process.exit(1);
  }

  const token = await configModule.decryptToken(config.tokenEnc);
  if (!token) {
    logger.error('本地 token 解密失败（可能换了 Windows 账号），请重新配对： xwwzhushou-agent wizard');
    process.exit(1);
  }

  const info = await detect();
  let apps = await targets.build();
  // 应用清单只在「第一次」和「重扫后」随心跳上报，不必每 15 秒传几百条
  let appsDirty = true;
  const client = createClient(config.server);

  logger.ok(`助手已启动：${config.agentName}（${info.osName} ${info.build} / Session ${info.sessionId}）`);
  logger.info(`服务端：${config.server}　权限：${config.scope}　应用：${Object.keys(apps).length} 个`);
  if (info.sessionId === 0) {
    logger.warn('当前在后台会话（Session 0），打开软件和截图会失败');
  }

  const meta = {
    version: require('../package.json').version,
    machine: machineFingerprint(info),
    os: info.os,
    osName: info.caption || info.osName,
    build: info.build,
    arch: info.arch,
    sessionId: info.sessionId,
    powershell: info.powershell,
    capabilities: info.capabilities
  };

  let stopped = false;
  const stop = () => {
    stopped = true;
    logger.info('收到退出信号，正在停止…');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // 心跳独立跑，轮询卡住也不影响在线状态
  const heartbeatLoop = (async () => {
    let nextAppsScanAt = Object.keys(apps).length
      ? Date.now() + APPS_REFRESH_MS
      : Date.now() + APPS_RETRY_MS;

    while (!stopped) {
      try {
        // 应用清单是「这台电脑能打开什么」的唯一来源，第一次必须带上，
        // 否则服务端只看到一个空清单，「打开微信」就会被当成不认识的名字。
        // 这行必须在 try 里面：清单取不到时不能把心跳协程（进而整个进程）一起带走。
        const summary = typeof targets.toSummary === 'function' ? targets.toSummary(apps) : {};
        const payload = appsDirty ? { ...meta, apps: summary } : meta;
        const beat = await client.heartbeat(token, payload);
        applyRemoteScope(config, beat);
        appsDirty = false;
      } catch (error) {
        if (error.status === 401) {
          logger.error('助手已被禁用或解绑，请重新配对：xwwzhushou-agent.bat wizard');
          process.exit(2);
        }
        logger.warn(`心跳失败：${error.message}`);
      }

      if (Date.now() >= nextAppsScanAt) {
        try {
          apps = await targets.build(true);
          appsDirty = true;
          nextAppsScanAt = Date.now() + (Object.keys(apps).length ? APPS_REFRESH_MS : APPS_RETRY_MS);
          logger.info(`应用清单已更新：${Object.keys(apps).length} 个`);
        } catch (error) {
          logger.warn(`重扫应用清单失败：${error.message}`);
          nextAppsScanAt = Date.now() + APPS_RETRY_MS;
        }
      }

      await sleep(HEARTBEAT_MS);
    }
  })().catch((error) => {
    // 心跳协程一旦静默退出，服务端会一直显示离线，这里至少留下原因
    logger.error(`心跳循环异常退出：${error.message}`);
  });

  let backoff = 1000;
  let handled = 0;

  while (!stopped) {
    try {
      const commands = await client.poll(token, { waitMs: config.pollWaitMs || 20000 });
      backoff = 1000;

      for (const command of commands) {
        const startedAt = Date.now();
        logger.info(`收到命令 ${command.commandId}：${command.action} ${JSON.stringify(command.payload || {})}`);
        let result = { status: 'done', output: '', error: '', exitCode: 0 };
        try {
          let output = String(await executor.execute(command, {
            config: { ...config, sessionId: info.sessionId },
            apps
          }));

          // 截图：先把图片单独传给服务端（output 只有 6000 字，塞不下 base64），
          // 再回一个干净的文字结果，服务端拿到图后会直接发图片消息。
          const markerAt = output.indexOf(executor.IMAGE_MARKER);
          if (markerAt >= 0) {
            const imagePath = output.slice(markerAt + executor.IMAGE_MARKER.length).trim();
            output = output.slice(0, markerAt).trim();
            try {
              const data = fs.readFileSync(imagePath).toString('base64');
              await client.uploadImage(token, command.commandId, { mime: 'image/jpeg', data });
              logger.info(`截图已上传（${Math.round(data.length / 1024)} KB）`);
            } catch (uploadError) {
              logger.warn(`截图上传失败：${uploadError.message}`);
              output += `\n（图片上传失败：${uploadError.message}）`;
            }
          }

          result = { status: 'done', output, error: '', exitCode: 0 };
        } catch (error) {
          result = { status: 'failed', output: '', error: error.message, exitCode: 1 };
          logger.warn(`执行失败：${error.message}`);
        }

        try {
          await client.report(token, command.commandId, result);
          handled += 1;
          logger.ok(`${command.action} 完成，耗时 ${Date.now() - startedAt}ms（今日累计 ${handled} 条）`);
        } catch (reportError) {
          logger.warn(`回传失败：${reportError.message}`);
        }
      }
    } catch (error) {
      if (error.status === 401) {
        logger.error('助手已被禁用或解绑，请重新配对：xwwzhushou-agent.bat wizard');
        process.exit(2);
      }
      logger.warn(`轮询失败：${error.message}，${Math.round(backoff / 1000)} 秒后重试`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }

  await heartbeatLoop.catch(() => {});
  process.exit(0);
}

module.exports = { run };

const fs = require('fs');
const os = require('os');
const configModule = require('./config');
const { detect, machineFingerprint } = require('./platform');
const { createClient } = require('./api');
const autostart = require('./autostart');
const logger = require('./logger');

/**
 * 命令行入口。
 *
 *   xwwzhushou-agent install     首次安装：向导 + 开机自启 + 启动
 *   xwwzhushou-agent wizard      重新进入向导（换服务端 / 重新配对 / 改权限）
 *   xwwzhushou-agent run         前台运行（调试用；正常情况下由计划任务拉起）
 *   xwwzhushou-agent status      查看配对状态、在线情况、最近日志
 *   xwwzhushou-agent targets     重新扫描本机应用清单
 *   xwwzhushou-agent uninstall   取消开机自启（加 --purge 连配置一起删）
 */

const HELP = `
小蛙蛙助手 · 本地电脑助手 v${require('../package.json').version}

用法：xwwzhushou-agent <命令>

  install        首次安装（向导 + 开机自启 + 启动）
  wizard         重新配对 / 改服务器 / 改权限
  run            前台运行（调试；窗口关掉就停）
  autostart      只安装/启动开机自启（不重新配对，需管理员）
  status         查看状态
  targets        重新扫描本机应用清单
  uninstall      取消开机自启（--purge 同时删除配置）
`;

function parseFlags(argv) {
  const flags = {};
  argv.forEach((item) => {
    if (!item.startsWith('--')) return;
    const [key, value] = item.slice(2).split('=');
    flags[key] = value === undefined ? true : value;
  });
  return flags;
}

async function showStatus() {
  const config = configModule.readConfig();
  console.log('');
  console.log('配置目录：', configModule.dataDir());
  if (!config) {
    console.log('状态：未配对（运行 xwwzhushou-agent install）');
    return;
  }
  console.log('电脑名：', config.agentName);
  console.log('服务端：', config.server);
  console.log('agentId：', config.agentId);
  console.log('权限：', config.scope);

  const task = await autostart.status();
  console.log('开机自启：', task.installed ? '已安装' : '未安装');

  const info = await detect();
  console.log('系统：', `${info.caption || info.osName} ${info.os} ${info.arch} / Session ${info.sessionId}`);

  const token = await configModule.decryptToken(config.tokenEnc);
  if (!token) {
    console.log('在线：无法读取本地 token，需要重新配对');
    return;
  }
  try {
    const client = createClient(config.server);
    const data = await client.heartbeat(token, {
      version: require('../package.json').version,
      machine: machineFingerprint(info),
      os: info.os,
      osName: info.caption || info.osName,
      build: info.build,
      sessionId: info.sessionId,
      powershell: info.powershell,
      capabilities: info.capabilities
    });
    console.log('在线：是（服务端已收到心跳）');
    console.log('服务端记录的权限：', data?.scope || '-');
  } catch (error) {
    console.log('在线：否，', error.message);
  }
  console.log('日志：', configModule.logPath());
}

async function uninstall(flags) {
  await autostart.remove();
  console.log('已取消开机自启（计划任务 XwwzhushouAgent / 当前用户启动项）');
  if (flags.purge) {
    const dir = configModule.dataDir();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`已删除配置目录：${dir}`);
    } catch (error) {
      console.log(`删除配置目录失败：${error.message}`);
    }
  } else {
    console.log('配置保留。要彻底删除请加 --purge');
  }
}

/**
 * 把控制台切到 UTF-8。
 *
 * 中文 Windows 默认 GBK(936)，Node 输出的是 UTF-8 字节，不切就会满屏乱码；
 * chcp 作用于同一个控制台，切完之后后面的输出就正常了。
 */
function ensureUtf8Console() {
  if (process.platform !== 'win32') return;
  try {
    require('child_process').spawnSync('chcp.com', ['65001'], { stdio: 'ignore', windowsHide: true });
  } catch (error) {
    // 切不了就算了，不影响功能
  }
}

async function main(argv) {
  ensureUtf8Console();
  const [command = 'help', ...rest] = argv;
  const flags = parseFlags(rest);

  switch (command) {
    case 'install':
    case 'wizard': {
      const options = {
        code: flags.code,
        server: flags.server,
        scope: flags.scope,
        name: flags.name,
        noAutostart: Boolean(flags['no-autostart']),
        rescan: Boolean(flags.rescan)
      };
      await require('./wizard').run(options);
      return;
    }

    case 'run':
      await require('./runner').run();
      return;

    case 'status':
      await showStatus();
      return;

    case 'targets': {
      const apps = await require('./targets').build(true);
      const names = Object.values(apps).slice(0, 30).map((item) => item.name);
      console.log(`扫描完成：${Object.keys(apps).length} 个应用`);
      console.log(names.join('、'));
      return;
    }

    case 'autostart': {
      // 只装自启，不重新配对：已经配好、只是进程没常驻时用这个。
      // 先停旧进程，保证升级后跑的是新代码。
      await autostart.stop();
      const result = await autostart.install();
      const started = await autostart.start();
      if (result.mode === 'registry') {
        console.log('已写入当前用户的启动项（注册表 Run\\XwwzhushouAgent），重启后会自动拉起。');
        console.log('提示：用管理员身份再执行一次，可改成「登录时运行 + 最高权限」的计划任务。');
      } else {
        console.log(`已设置计划任务 ${result.taskName}（登录时运行${result.elevated ? '，最高权限' : '，普通权限'}）`);
      }
      console.log(started ? '已启动助手进程。' : '暂时没启动成功，重新登录后会自动启动。');
      return;
    }

    case 'uninstall':
      await uninstall(flags);
      return;

    case 'version':
      console.log(require('../package.json').version);
      return;

    default:
      console.log(HELP);
      if (command !== 'help' && command !== '--help' && command !== '-h') {
        logger.warn(`未知命令：${command}`);
      }
  }
}

module.exports = { main, parseFlags };

// 允许直接 `node src/cli.js run`：以前只导出 main，直接跑这个文件是空转，
// 用户看到的就是「敲了命令、什么都没发生、也没有任何日志」。
if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  });
}

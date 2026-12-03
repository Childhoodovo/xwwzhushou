const readline = require('readline');
const configModule = require('./config');
const { detect, machineFingerprint } = require('./platform');
const { createClient } = require('./api');
const executor = require('./executor');
const targets = require('./targets');
const autostart = require('./autostart');
const logger = require('./logger');

/**
 * 首次运行向导（3 步）。
 *
 * 系统自动识别，不让用户选 —— 选错了「打开软件/截图」会莫名其妙的失败，
 * 排查成本比识别成本高得多。
 */

const SCOPES = {
  1: 'readonly',
  2: 'control',
  3: 'full'
};

function banner() {
  console.log('');
  console.log('============================================================');
  console.log('        小蛙蛙助手 · 本地电脑助手  安装向导   v' + require('../package.json').version);
  console.log('============================================================');
  console.log('');
}

function line(char = '-') {
  console.log(char.repeat(58));
}

async function run(options = {}) {
  banner();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => rl.question(question, resolve));
  const nonInteractive = Boolean(options.code);

  try {
    // ---- 第 1 步：环境检测 ------------------------------------------------
    console.log('[1/3] 检测本机环境');
    const info = await detect();
    const okGui = info.sessionId !== 0;
    console.log(`      系统        ${info.caption || info.osName} (${info.os})`);
    console.log(`      架构        ${info.arch}`);
    console.log(`      会话        Session ${info.sessionId}${okGui ? '（GUI 可用）' : '（后台会话，GUI 不可用）'}`);
    console.log(`      PowerShell  ${info.powershell || '未知'}`);
    console.log(`      主机名      ${info.hostname}`);
    if (!okGui) {
      console.log('      提示        以「登录时运行」的方式启动才能打开软件、截图');
    }
    if (info.detectError) {
      console.log(`      警告        ${info.detectError}`);
    }
    console.log('');

    if (!nonInteractive) {
      const go = await ask('      按 Enter 继续，输入 q 退出：');
      if (String(go).trim().toLowerCase() === 'q') {
        console.log('已取消');
        return;
      }
    }

    // ---- 第 2 步：连接服务端 ----------------------------------------------
    line();
    console.log('[2/3] 连接小蛙蛙助手');
    const existing = configModule.readConfig() || configModule.defaultConfig();
    const serverDefault = options.server || existing.server || configModule.DEFAULT_SERVER;

    // 已经配对过的机器再走一遍向导会把旧配置覆盖掉，先问一句
    if (!nonInteractive && existing.agentId) {
      console.log(`      注意        这台电脑已经绑定到 ${existing.server}（${existing.agentId}）`);
      console.log('                  继续会覆盖原有配对，原来的服务端将收不到这台电脑的心跳');
      const again = (await ask('      要重新配对吗？[y/N] ')).trim().toLowerCase();
      if (again !== 'y') {
        console.log('已取消，配置没有改动');
        return;
      }
    }

    let server = serverDefault;
    if (!nonInteractive) {
      const input = (await ask(`      服务器    [${serverDefault}]\n      > `)).trim();
      if (input) server = input;
    }
    if (!/^https?:\/\//i.test(server)) {
      throw new Error('服务器地址要以 http:// 或 https:// 开头');
    }

    let code = options.code || '';
    if (!code) {
      console.log('      配对码    后台「本地助手」里生成的 8 位数字');
      code = (await ask('      > ')).trim();
    }
    if (!/^\d{6,10}$/.test(code)) {
      throw new Error('配对码应该是 6~10 位数字');
    }

    const client = createClient(server);
    const meta = {
      machine: machineFingerprint(info),
      name: options.name || existing.agentName || info.hostname,
      os: info.os,
      osName: info.caption || info.osName,
      build: info.build,
      arch: info.arch,
      sessionId: info.sessionId,
      powershell: info.powershell,
      capabilities: info.capabilities,
      version: require('../package.json').version
    };

    process.stdout.write('      正在配对…  ');
    const paired = await client.pair(code, meta);
    if (!paired || !paired.token) throw new Error('配对失败：服务端没有返回 token');
    console.log('OK');
    console.log(`      已绑定      ${paired.name || meta.name}（${paired.agentId}）`);
    console.log('');

    // ---- 第 3 步：权限与自检 ----------------------------------------------
    line();
    console.log('[3/3] 选择这台电脑允许被做什么');
    console.log('      1. 只读     查系统信息、列目录、读指定文件');
    console.log('      2. 管控     只读 + 打开软件/文件、截图（默认）');
    console.log('      3. 高危     管控 + 执行命令行（建议只在必要时开）');

    let scope = paired.scope || 'control';
    if (options.scope && SCOPES[options.scope]) scope = SCOPES[options.scope];
    if (options.scope === 'readonly' || options.scope === 'control' || options.scope === 'full') scope = options.scope;
    if (!nonInteractive && !options.scope) {
      const picked = (await ask(`      > [2] `)).trim();
      if (SCOPES[picked]) scope = SCOPES[picked];
    }
    console.log(`      已选择      ${scope}`);
    if (scope === 'full') {
      console.log('      注意        高危模式下可以关机/重启（sys.power），格式化、删除等仍会被本地拦截');
    }
    console.log('');

    const tokenEnc = await configModule.encryptToken(paired.token);
    const config = {
      ...configModule.defaultConfig(),
      server,
      agentId: paired.agentId,
      agentName: paired.name || meta.name,
      scope,
      tokenEnc,
      allowRoots: paired.allowRoots || [],
      allowShell: scope === 'full',
      sessionId: info.sessionId,
      pairedAt: new Date().toISOString()
    };
    configModule.writeConfig(config);

    // 旧 token 已失效：先把旧进程停掉，否则它占着位置，新进程反而起不来
    await autostart.stop();

    // 自检：先扫应用清单再心跳，心跳要把清单带上，否则服务端不知道能打开什么
    process.stdout.write('      应用扫描    ');
    const apps = await targets.build(Boolean(options.rescan));
    console.log(`${Object.keys(apps).length} 个`);

    process.stdout.write('      自检        心跳 ');
    try {
      await client.heartbeat(paired.token, {
        ...meta,
        capabilities: info.capabilities,
        apps: targets.toSummary(apps)
      });
      console.log('OK');
    } catch (error) {
      console.log(`失败（${error.message}）`);
    }

    process.stdout.write('      本机执行    ');
    try {
      const sys = await executor.execute({ action: 'sys.info', payload: {} }, { config, apps });
      console.log(`OK（${sys.split('\n')[0]}）`);
    } catch (error) {
      console.log(`失败（${error.message}）`);
    }

    // 开机自启
    if (!options.noAutostart) {
      let enable = true;
      if (!nonInteractive) {
        const answer = (await ask('      开机自启    [Y/n] ')).trim().toLowerCase();
        enable = answer !== 'n';
      }
      if (enable) {
        try {
          const result = await autostart.install();
          const started = await autostart.start();
          console.log(result.mode === 'registry'
            ? '      已设置      当前用户启动项（注册表 Run），重启后自动拉起'
            : `      已设置      计划任务 ${result.taskName}（登录时运行${result.elevated ? '，最高权限' : '，普通权限'}）`);
          console.log(started
            ? '      常驻状态    已启动（后台进程在跑，关掉这个窗口也没关系）'
            : '      常驻状态    没检测到后台进程，请运行 xwwzhushou-agent.bat run 并保持窗口打开');
        } catch (error) {
          console.log(`      设置失败    ${error.message}`);
          console.log('      手动启动    xwwzhushou-agent.bat run（保持窗口打开）');
        }
      }
    }

    console.log('');
    line('=');
    logger.ok('安装完成');
    console.log('  现在可以在企业微信 / Telegram 私信小蛙蛙助手，例如：');
    console.log('      「看看我这台电脑的配置」');
    console.log('      「打开 Chrome」');
    console.log('      「读一下 D:\\项目\\logs\\app.log 最后 20 行」');
    console.log('');
    console.log(`  配置目录：${configModule.dataDir()}`);
    console.log('  常用命令：xwwzhushou-agent.bat status / run / autostart / uninstall');
    line('=');
  } finally {
    rl.close();
  }
}

module.exports = { run };

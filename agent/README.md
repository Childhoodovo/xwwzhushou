# 小蛙蛙助手 · 本地电脑助手（xwwzhushou-agent）

企业微信里私信机器人就能操作自己这台 Windows 电脑：打开软件、读日志、看配置、截图。
全部是**出站请求**，不开端口、不做内网穿透，家里/公司网络都能用。

支持 Windows 10 / Windows 11（x64、arm64）。

## 前置

这台电脑要先有 **Node.js 18+**：装一个，或把服务端自动下载的便携版文件夹
`%LOCALAPPDATA%\xiaowawa-node` 整个拷过来，把它的路径加到 PATH 即可。
本目录没有第三方依赖，拷**整个文件夹**过去即可，不需要 `node_modules`，也不需要只拷 `install.bat`。

## 快速开始

1. 打开服务端的网页控制台（默认 <http://localhost:3000>），登录后点「绑定新电脑」拿 8 位绑定码（10 分钟有效）。
   - 一个人可以绑多台，绑成功后自动排号：1号、2号…；私信机器人时说「2号电脑」即可定向。
2. 在要控制的电脑上，进入本项目目录，二选一：

```bat
scripts\install.bat            双击也行，它会自动 cd 到项目根目录
xwwzhushou-agent.bat install        项目根目录里的快捷方式，等价于 node bin\xwwzhushou-agent.js install
```

> 用**管理员**身份运行，会装成「登录时运行 + 最高权限」的计划任务；
> 普通权限下自动降级为当前用户的注册表启动项（HKCU\...\Run\XwwzhushouAgent），重启后一样会自动拉起。

3. 按向导走 3 步：确认系统 → 填服务器地址和绑定码 → 选权限（只读 / 管控 / 高危，绑好后也能在网页里改）
   - 服务器地址：同机 `http://localhost:3000`，局域网 `http://192.168.1.10:3000`，公网填你的 HTTPS 域名。
4. 完成后直接在企业微信私信机器人：

```
看看我这台电脑的配置
打开 Chrome
读一下 D:\项目\logs\app.log 最后 20 行
截个屏
```

## 目录结构

```
bin/xwwzhushou-agent.js     入口
src/cli.js             命令解析
src/wizard.js          首次运行向导（3 步）
src/runner.js          常驻主循环：心跳 + 长轮询 + 执行 + 回传
src/executor.js        动作执行（sys.info / dir.list / file.read / app.open / file.open / screenshot / shell.run / sys.power）
src/guard.js           权限、路径沙箱、危险命令拦截
src/targets.js         应用清单扫描（开始菜单 + App Paths + 商店应用）
src/platform.js        系统探测 + PowerShell（统一 -EncodedCommand，避免中文乱码）
src/api.js             与服务端通信
src/autostart.js       计划任务「登录时运行 + 最高权限」
src/config.js          配置与 DPAPI 加密的 token
```

## 配置文件

`C:\ProgramData\xwwzhushou-agent\config.json`

```json
{
  "server": "http://localhost:3000",
  "agentId": "agent_xxx",
  "agentName": "DESKTOP-7H2K9A",
  "scope": "control",
  "tokenEnc": "01000000d08c9ddf0115d1118c7a00c0...",
  "allowRoots": ["D:\\项目", "C:\\Users\\你\\Desktop"],
  "allowShell": false,
  "pollWaitMs": 20000
}
```

- `tokenEnc` 是 DPAPI 加密后的密文，换 Windows 账号就解不开，文件被拷走也没用；
- `allowRoots` 为空时默认只允许用户目录（桌面/文档/下载/家目录）；
- `scope`：`readonly` 只读 / `control` 可开软件截图 / `full` 可执行命令、可关机重启（`sys.power`）；
- `allowShell` 必须显式为 `true` 才会放行 `shell.run`。

## 安全设计

| 层 | 做法 |
|---|---|
| 谁能触发 | 只认「这台电脑归属的账号」；需要更严可在服务端 `.env` 填 `AIBOT_LOCAL_AGENT_USERS` 白名单 |
| 怎么配对 | 一次性 8 位配对码，10 分钟过期，用完即废 |
| 转什么消息 | 服务端只认结构化 action + 参数，不转发 shell 字符串 |
| 本地沙箱 | 路径必须落在 `allowRoots` 内，系统目录直接拒绝 |
| 危险命令 | 本地二次拦截 `format / del /s / rm -rf / reg delete` 等；关机/重启只走 `sys.power`，且仅高危可用 |
| 审计 | 每条命令落服务端 `localcommands`，14 天自动过期 |
| 断线 | 心跳 15 秒，90 秒没心跳判离线，命令 60 秒无人领取判超时 |

## 常见问题

**打开软件没反应 / 截图全黑**
助手跑在 Session 0（后台会话）。用 `xwwzhushou-agent install` 配的计划任务会在登录时以用户身份启动，
如果手动用 Windows 服务方式跑就会出现这个问题。

**中文乱码**
所有 PowerShell 调用都走 `-EncodedCommand` 并强制 UTF-8 输出，正常不会乱码；
若看到乱码请把 `agent.log` 一起发我。

**升级**
覆盖 `bin/` 和 `src/` 后执行 `xwwzhushou-agent.bat autostart`：它会重装自启并重启后台进程（已在跑就不会重复拉起）。
也可以手动重启计划任务：`schtasks /End /TN XwwzhushouAgent` 再 `schtasks /Run /TN XwwzhushouAgent`。

**敲了命令什么都没发生**
入口是 `bin/xwwzhushou-agent.js`，用 `xwwzhushou-agent.bat run`（或 `node bin\xwwzhushou-agent.js run`）。
`node src\cli.js run` 现在也能直接跑，但早期版本只导出 `main`，直接跑是空转、不给任何提示。

# 小蛙蛙助手

在**企业微信**或 **Telegram** 里发一句话，它就替你在自己电脑上动手干活：截图、点按钮、开软件、读日志、下载安装包。

整套跑在**你自己的**电脑或服务器上，不依赖任何云服务——数据存在本地加密文件里，模型接你自己的 key。

**三步就玩起来**

1. 双击 `setup.bat`，填模型地址和 key（用本机 Ollama 的话，连 key 都不用）；
2. 网页控制台生成一个绑定码，装到要控制的那台 Windows 上；
3. 私信机器人「打开微信」「看下 D 盘日志」「1号电脑截个图」，它就在那台电脑上真的执行。

不用装数据库、不用 Docker、不用注册云账号。一个人能绑多台电脑，按 `1号`、`2号` 派活，每台权限（只读 / 管控 / 高危）随手调。

模型随便换：DeepSeek、通义、Kimi、OpenAI、one-api、本机 Ollama，只要是 **OpenAI 兼容接口**就能接。提示词、工具、权限全在源码里，想加什么加什么——当玩具玩可以，当生产工具使也行。

---

## 一、准备

| 依赖 | 说明 |
| --- | --- |
| Node.js 18+ | **没有会自动下载**便携版到 `%LOCALAPPDATA%\xiaowawa-node`，无需手动装 |
| 数据库 | **默认不需要**：数据存在 `server/data/data.enc`（AES-256-GCM 加密）里；也可以选 MongoDB |
| 大模型 API Key | 任意 OpenAI 兼容服务；本地 Ollama 可以不填 Key |
| 企微智能机器人（可选） | 企微后台 → 应用管理 → 智能机器人，拿到 BotID / Secret |

## 二、两步跑起来

```
1) 双击 setup.bat      ← 回答问题：数据存哪、模型、机器人、管理员账号
2) 等它跑完           ← 自动绑定本机 + 后台起服务 + 打开浏览器，登录就能看到「1 号电脑」
```

`setup.bat` 会自动完成：没装 Node 就先下便携版、写 `server/.env`、生成登录密钥、`npm install`、创建管理员账号、初始化本地数据文件、**把本机绑定为 1 号电脑并设为开机自启**、后台启动服务、打开浏览器。

个人版只带一台电脑，所以不需要再手动填绑定码；要换到另一台机器，用列表里的「换绑」。
服务已经在跑时再双击 `start.bat` 只会打开控制台，不会重复起进程。

## 三、配置向导会问什么

**1. 数据存哪（新增）**
- `1` 本地加密文件（默认，回车即可）：数据在 `server/data/`
  - `data.enc`：AES-256-GCM 加密的整库数据
  - `.key`：32 字节随机密钥（首次运行生成，权限收紧）
  - 迁移：把整个 `data` 文件夹拷走即可；`.key` 丢了数据打不开，请一起备份
- `2` MongoDB：填连接串（本机 `mongodb://127.0.0.1:27017/xiaowawa-agent` 或云库）

选本地时**完全不用装数据库**，单机、随身 U 盘、小公司内网都能跑。

**2. 大模型（不配 = 没有 AI 可用）**

| 服务 | 接口地址 | 模型名 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
| Kimi | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Ollama（本机） | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` |

地址只填到 `/v1` 也行，向导会自动补成 `/v1/chat/completions`；Key 填对应服务的。

**3. 企微智能机器人（可跳过）**
- BotID / Secret：企微后台 → 智能机器人 → 开发者配置
- 消息加密 Key：如果后台开了「接收消息加密」就填，没开留空
- 跳过也能用：只是没有私信入口，网页控制台照常管电脑

**4. 机器人名字**：私信里显示的名字，默认 `小蛙蛙助手`，可以改成你自己的。

**5. 管理员账号**：登录网页控制台用，用户名 / 邮箱 / 密码（≥ 6 位）。

### 无人值守 / 批量部署

把所有答案写进一个 JSON，跑一次就行（适合发给别人批量装）：

```bat
node scripts\setup.js --answers answers.json
```

`answers.json` 支持这些键：`mongoUri`、`port`、`llmBase`、`llmApiKey`、`model`、`llmConcurrency`、`botName`、`botId`、`botSecret`、`aesKey`、`allowUsers`、`adminUser`、`adminEmail`、`adminPassword`。缺的项会退回交互式询问。

## 四、在要控制的电脑上装助手

> 服务端所在的那台电脑，`setup.bat` 已经自动绑好了（1 号），这一节是「要控制另一台电脑」时才需要。

1. 把 `agent` **整个文件夹**拷到目标电脑（不用 `node_modules`，无第三方依赖），放到固定目录如 `D:\xwwzhushou-agent`；
2. 目标电脑先装 Node.js 18+；
3. 右键管理员运行 `scripts\install.bat`：
   - 服务器地址填服务端的可访问地址（同机 `http://localhost:3000`，局域网 `http://192.168.1.10:3000`，公网 `https://你的域名`）
   - 绑定码填网页控制台里那串 8 位数字
   - 权限先随便选，绑好后可在网页里随时改
4. 装完目录**不要删、不要挪**：自启项里写的是这个目录的绝对路径。

## 五、接别的聊天软件（QQ / 微信 / Telegram / 飞书 / 钉钉）

企微机器人是内置的；其他聊天软件统一走**通用聊天入口**，适配器只负责收发消息：

```
POST http://你的服务端/api/bot/inbound
header: x-bot-token: <server/.env 里的 BOT_GATEWAY_TOKEN>
body:   { "channel": "telegram", "externalId": "聊天窗口ID", "userId": "后台用户_id", "text": "打开浏览器" }
返回:   { "success": true, "data": { "reply": "…", "images": [{ "mime": "image/jpeg", "data": "base64…" }] } }
```

仓库里带了一个可直接跑的 Telegram 适配器：

```bat
copy scripts\telegram-config.example.json scripts\telegram-config.json
:: 填 botToken、server、gatewayToken，以及 chatId → 后台用户 _id
node scripts\telegram-bot.js
```

- 微信 / QQ 没有官方个人号接口，用第三方协议号随时可能被封，**建议用企微、飞书、钉钉、Telegram**；
- 图片（截图）会以 `images` 里的 base64 返回，适配器自己发出去即可。

## 六、日常使用

- 网页控制台：看电脑在线状态、生成/换绑/解绑、改权限、看最近执行记录；
- 企微私信机器人：
  - 「打开微信」——只有一台电脑时直接执行；
  - 「2号电脑打开 D:\logs 下最新的日志」——按编号派发；
  - 绑了多台又没说编号，机器人会反问用几号；
  - 下载安装：「去官网下个 WPS 装上」——它会自己读下载页、取直链下载，再打开安装包用 Tab/回车走键盘完成安装；
  - WPS/Office：「把这个 docx 读一下」「新建个表格」「导出 PDF」「打印这份 PPT」都能直接做（改/删需要高危权限）。

## 七、能力清单

| 类别 | 动作 |
| --- | --- |
| 看 | `sys.info` 系统信息、`dir.list` 列目录、`file.read` 读文件、`office.read` 读 WPS 文档、`win.ocr` 认窗口文字 |
| 开 | `app.open` 开软件、`file.open` 开文件、`web.open` 开网页 |
| 点/按 | `desktop.click` 按文字/坐标点、`desktop.key` 发按键或输入文字、`window.focus` 切窗口、`web.click`/`web.type` |
| 拿 | `screenshot` 截屏（自动发图）、`file.download` 下载安装包 |
| 改 | `file.write` 写文件、`file.delete` 删文件、`office.edit` 新建/追加/替换/导出 PDF/打印 |
| 跑 | `shell.run` 执行命令（仅高危 + 助手端 allowShell） |

## 八、目录结构

```
xwwzhushou/
├─ setup.bat             配置向导（模型 + 机器人 + 管理员）
├─ start.bat             启动服务端
├─ uninstall.bat         卸载（自启项 + 数据目录一并清理）
├─ scripts/              安装与运维脚本
│  ├─ setup.js           向导实现
│  ├─ setup.ps1          环境检测、下载便携版 Node
│  ├─ start.ps1          启动封装
│  ├─ uninstall.ps1      卸载实现
│  └─ telegram-bot.js    Telegram 适配器示例
├─ server/               服务端（Express；数据存本地加密文件或 MongoDB）
│  ├─ src/server.js      入口：登录 / 本地助手接口 / 企微机器人 / 静态控制台
│  ├─ src/models/        数据模型（用户、本地助手、命令、配对码、会话、系统设置）
│  ├─ src/services/      内核：AI 对话、企微机器人、电脑助手、命令下发、模型队列
│  ├─ src/routes/        HTTP 路由（登录、本地助手、通用聊天入口）
│  ├─ src/storage/       本地加密存储（AES-256-GCM）+ 数据层切换
│  ├─ data/              本地模式的数据目录（data.enc + .key，务必备份，不入库）
│  └─ .env               setup.bat 生成的配置（不入库）
├─ agent/                Windows 本地助手（拷到被控电脑，无第三方依赖）
│  ├─ xwwzhushou-agent.bat  入口（install / wizard / run / uninstall）
│  ├─ bin/xwwzhushou-agent.js  命令行实现
│  └─ src/               执行器（窗口、桌面、文件、Office、浏览器、权限守卫）
└─ web/                  网页控制台（原生 JS，无需构建）
```

## 九、常见问题

| 现象 | 处理 |
| --- | --- |
| 启动报「JWT_SECRET 未配置」 | 先跑 `setup.bat` |
| 本地数据打不开（读取失败） | `server/data/.key` 丢了或被换过；恢复原 `.key` 或删掉 data 目录重来（数据会清空） |
| 机器人不回话 | 检查 BotID / Secret；`server/logs` 下看日志；确认服务端口公网可达（企微要能连回你的服务器） |
| 机器人答非所问、只会聊天不动电脑 | 确认这台电脑已绑定且在线、私信里说的编号对得上 |
| 模型报 401/404 | Key 不对或地址没到 `/chat/completions`，改 `server/.env` 里的 `LLM_PROXY_TARGET_ENDPOINT` 后重启 |
| 助手连不上服务器 | 地址要带 `http://`/`https://`；局域网填内网 IP；Windows 防火墙放行端口 |
| 绑定码过期 | 10 分钟有效，网页上重新生成（同一个人只保留最新一张） |
| 端口被占用 | `setup.bat` 里换端口，或 `server/.env` 改 `PORT` |

## 十、安全提醒

- 控制台默认走 HTTP，**别直接把 3000 端口暴露到公网**；要公网访问请用 Nginx/Caddy 反代并配 HTTPS。
- 权限：`只读`（只能看信息）/ `管控`（打开软件、截图）/ `高危`（执行命令）。默认给「管控」就够日常用。
- 危险命令在服务端和助手两端都有拦截，但「高危」权限仍然要谨慎开启。
- 定期备份 MongoDB；`.env` 里是明文 Key，别提交到代码仓库。

## 十一、升级

覆盖 `agent` 文件夹里的 `bin/`、`src/` 后，在目标电脑执行一次：

```
xwwzhushou-agent.bat autostart
```

服务端升级：覆盖 `server/src` 后重启 `start.bat`（或你用的 pm2 / nssm）。

## 十二、卸载

双击根目录的 `uninstall.bat`：

- 停掉正在跑的服务和本机助手；
- 删掉开机自启（计划任务 `XwwzhushouAgent` / 注册表启动项）；
- 再分别询问是否删除**助手配置**、**服务端配置与数据**（默认都保留，直接回车就是保留）。

```bat
uninstall.bat            交互式，默认保留数据
uninstall.bat -Purge     连配置和数据一起删，不再询问
uninstall.bat -DryRun    只显示会做什么，不实际执行
```

`server/data/data.enc` 和 `.key` 删掉就找不回来了（用户、绑定、执行记录都在里面），要先备份就别选删。程序文件（`server` / `agent` / `web` / `scripts`）脚本不会动，需要的话直接删整个文件夹。

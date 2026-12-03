// 机器人对外名字：自建的人在 .env 里改 AIBOT_NAME 即可，不用动代码
const BOT_NAME = String(process.env.AIBOT_NAME || '').trim() || '小蛙蛙助手';

module.exports = { BOT_NAME };

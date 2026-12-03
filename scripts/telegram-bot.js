#!/usr/bin/env node
/**
 * Telegram 适配器：把 Telegram 私聊转给服务端的通用聊天入口。
 *
 * 用法：
 *   1. 找 @BotFather 建机器人，拿到 token
 *   2. 在 scripts/telegram-config.json 里填 token、服务端地址、网关 token、以及
 *      Telegram chatId → 后台用户 _id 的对应关系（chatId 可以先发一条消息，看控制台打印）
 *   3. node scripts/telegram-bot.js
 *
 * QQ / 微信 / 飞书 / 钉钉 同理：拿到消息后 POST /api/bot/inbound，
 * body: { channel, externalId, userId, text }，把 data.reply 发回去即可。
 */
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'telegram-config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
const BOT_TOKEN = String(config.botToken || '').trim();
const SERVER = String(config.server || 'http://localhost:3000').replace(/\/+$/, '');
const GATEWAY_TOKEN = String(config.gatewayToken || '').trim();
const USERS = config.users || {};

if (!BOT_TOKEN || !GATEWAY_TOKEN) {
  console.error('请先在 scripts/telegram-config.json 里填 botToken 和 gatewayToken');
  process.exit(1);
}

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
let offset = 0;

async function tg(method, payload) {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  return res.json();
}

async function sendText(chatId, text) {
  for (const chunk of String(text || '').match(/[\s\S]{1,3800}/g) || ['']) {
    await tg('sendMessage', { chat_id: chatId, text: chunk });
  }
}

async function sendImage(chatId, image) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('photo', new Blob([Buffer.from(image.data, 'base64')], { type: image.mime || 'image/jpeg' }), 'screenshot.jpg');
  const res = await fetch(`${API}/sendPhoto`, { method: 'POST', body: form });
  return res.json();
}

async function handleMessage(message) {
  const chatId = String(message?.chat?.id || '');
  const text = String(message?.text || '').trim();
  if (!chatId || !text) return;

  const userId = USERS[chatId] || '';
  if (!userId) {
    await sendText(chatId, `这个 Telegram 账号还没绑定后台用户。\n把 chatId ${chatId} 加到 scripts/telegram-config.json 的 users 里（值是后台用户 _id），然后重启本脚本。`);
    return;
  }

  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});

  try {
    const res = await fetch(`${SERVER}/api/bot/inbound`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-bot-token': GATEWAY_TOKEN
      },
      body: JSON.stringify({ channel: 'telegram', externalId: chatId, userId, text })
    });
    const body = await res.json();
    if (!res.ok || body.success === false) {
      await sendText(chatId, `服务端返回错误：${body.error || res.status}`);
      return;
    }

    const data = body.data || {};
    for (const image of data.images || []) {
      await sendImage(chatId, image);
    }
    await sendText(chatId, data.reply || '（没有回复内容）');
  } catch (error) {
    await sendText(chatId, `连不上服务端：${error.message}`);
  }
}

async function loop() {
  console.log(`Telegram 适配器已启动，转发到 ${SERVER}`);
  for (;;) {
    try {
      const body = await tg('getUpdates', { timeout: 30, offset, allowed_updates: ['message'] });
      if (!body.ok) {
        console.error('getUpdates 失败：', body.description || body.error_code);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }
      for (const update of body.result || []) {
        offset = update.update_id + 1;
        if (update.message) await handleMessage(update.message);
      }
    } catch (error) {
      console.error('轮询失败：', error.message);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

loop();

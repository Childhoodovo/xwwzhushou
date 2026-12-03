/**
 * 截图暂存。
 *
 * 图片是二进制、几百 KB，既不能塞进 LocalCommand.output（那个字段会截到 6000 字），
 * 也不值得落库。所以由助手单独 POST 上来，暂存在内存里，
 * 发起这条命令的那次请求（LocalComputerTool）按 commandId 取走就删。
 */

const TTL_MS = 3 * 60 * 1000;
const items = new Map();

function put(commandId, buffer, mime) {
  const key = String(commandId || '').trim();
  if (!key || !buffer || !buffer.length) return false;
  items.set(key, { buffer, mime: String(mime || 'image/jpeg'), at: Date.now() });
  return true;
}

function take(commandId) {
  const key = String(commandId || '').trim();
  const item = items.get(key);
  if (!item) return null;
  items.delete(key);
  if (Date.now() - item.at > TTL_MS) return null;
  return item;
}

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [key, item] of items) {
    if (now - item.at > TTL_MS) items.delete(key);
  }
}, 60 * 1000);
if (typeof sweeper.unref === 'function') sweeper.unref();

module.exports = { put, take };

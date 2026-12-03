const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { dataDir } = require('./config');
const logger = require('./logger');

/**
 * 受控浏览器（CDP）。
 *
 * 为什么不用「再 Start-Process 一个网址」：那样每次都是一次新的打开动作，
 * 上一次的页面状态全丢，用户说"接着打开创作中心"就做不到了。
 *
 * 这里用独立的 Chrome/Edge 配置目录 + 调试端口，第一次把浏览器拉起来，
 * 之后所有网页操作都在同一个窗口、同一个标签页里继续。
 */

const PORT = 9333;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findBrowser() {
  return CANDIDATES.find((item) => fs.existsSync(item)) || null;
}

async function debugVersion() {
  try {
    const res = await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch (error) {
    return null;
  }
}

async function ensureBrowser() {
  const alive = await debugVersion();
  if (alive) return alive;

  const exe = findBrowser();
  if (!exe) throw new Error('这台电脑上没找到 Chrome / Edge，没法做网页操作');

  const profile = path.join(dataDir(), 'browser-profile');
  fs.mkdirSync(profile, { recursive: true });

  const child = spawn(exe, [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank'
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  logger.info(`已启动受控浏览器：${exe}`);

  for (let attempt = 0; attempt < 30; attempt += 1) {
    await sleep(400);
    const info = await debugVersion();
    if (info) return info;
  }
  throw new Error('浏览器启动超时（调试端口没起来）');
}

const STATE_FILE = () => path.join(dataDir(), 'browser-state.json');

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
  } catch (error) {
    return {};
  }
}

function writeState(state) {
  try {
    fs.writeFileSync(STATE_FILE(), JSON.stringify(state || {}), 'utf8');
  } catch (error) {
    // 状态写不了不影响操作，下次会重新挑标签页
  }
}

async function listPages() {
  const res = await fetch(`${BASE}/json/list`);
  const list = await res.json();
  // 只排除内部页面（devtools / chrome:// / edge:// / 扩展页）和 iframe。
  // 注意 about:blank 必须留着：受控浏览器刚起来时只有这一个标签页，
  // 以前把它过滤掉会导致"判定没有标签页 → 新建空白页 → 又判定没有"，无限堆空白窗口。
  return (list || []).filter((item) => item.type === 'page'
    && item.webSocketDebuggerUrl
    && !/^(chrome|devtools|edge|extension|chrome-extension):/i.test(String(item.url || '')));
}

function isBlankPage(page) {
  return /^about:blank$/i.test(String(page?.url || ''));
}

/** 空白页只留一个，防止失败重试时越堆越多 */
async function closeExtraBlankTabs(keepId) {
  try {
    const res = await fetch(`${BASE}/json/list`);
    const list = await res.json();
    const blanks = (list || []).filter((item) => item.type === 'page'
      && /^about:blank$/i.test(String(item.url || ''))
      && item.id !== keepId);
    for (const item of blanks) {
      await fetch(`${BASE}/json/close/${item.id}`).catch(() => null);
    }
    if (blanks.length) logger.info(`已清理多余的空白标签页：${blanks.length} 个`);
  } catch (error) {
    // 清理失败不影响主流程
  }
}

/** 取当前操作的标签页：优先上次用的那个，保证"接着上一步继续" */
async function getPageTarget() {
  const pages = await listPages();
  if (!pages.length) {
    await fetch(`${BASE}/json/new?about:blank`, { method: 'PUT' }).catch(() => null);
    await sleep(500);
    const created = await listPages();
    if (!created.length) throw new Error('浏览器里没有可用标签页');
    writeState({ targetId: created[0].id });
    return created[0];
  }

  const saved = readState().targetId;
  const realPages = pages.filter((item) => !isBlankPage(item));
  // 优先上次操作的页；其次最近打开的真实网页；最后才退回空白页
  const page = pages.find((item) => item.id === saved)
    || realPages[realPages.length - 1]
    || pages[pages.length - 1];

  await closeExtraBlankTabs(page.id);
  writeState({ targetId: page.id });
  return page;
}

/** 点完链接可能弹到新标签页：切到新标签，后面的操作才接得上 */
async function followNewTab(previousId) {
  const pages = await listPages();
  const fresh = pages.find((item) => item.id !== previousId && item.url && item.url !== 'about:blank');
  const chosen = fresh || pages.find((item) => item.id === previousId) || pages[pages.length - 1] || null;
  if (!chosen) throw new Error('点完之后找不到可用的标签页');

  if (fresh) {
    await fetch(`${BASE}/json/activate/${fresh.id}`).catch(() => null);
  }
  writeState({ targetId: chosen.id });
  return chosen;
}

/** 连上标签页，拿一个 send(method, params) */
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;

    const timer = setTimeout(() => {
      try { socket.close(); } catch (error) { /* ignore */ }
      reject(new Error('连接浏览器调试端口超时'));
    }, 8000);

    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send(method, params = {}) {
          const id = (seq += 1);
          return new Promise((resolveCall) => {
            pending.set(id, resolveCall);
            socket.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id);
                resolveCall({});
              }
            }, 15000);
          });
        },
        close() {
          try { socket.close(); } catch (error) { /* ignore */ }
        }
      });
    });

    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('连接浏览器失败'));
    });

    socket.addEventListener('message', (event) => {
      let message = null;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (!message.id) return;
      const resolveCall = pending.get(message.id);
      if (!resolveCall) return;
      pending.delete(message.id);
      resolveCall(message.result || {});
    });
  });
}

async function withPage(task) {
  await ensureBrowser();
  const target = await getPageTarget();
  const cdp = await connect(target.webSocketDebuggerUrl);
  try {
    return await task(cdp);
  } finally {
    cdp.close();
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  const remote = result?.result || {};
  if (remote.subtype === 'error') {
    throw new Error(remote.description || '页面脚本执行失败');
  }
  return remote.value;
}

async function pageInfo(cdp) {
  try {
    return await evaluate(cdp, 'JSON.stringify({ title: document.title, url: location.href })');
  } catch (error) {
    return null;
  }
}

function parsePageInfo(raw) {
  try {
    const info = JSON.parse(raw || '{}');
    return { title: String(info.title || ''), url: String(info.url || '') };
  } catch (error) {
    return { title: '', url: '' };
  }
}

/** 在同一个标签页里打开网址 */
async function openUrl(url) {
  return withPage(async (cdp) => {
    await cdp.send('Page.enable');
    await cdp.send('Page.navigate', { url });
    await sleep(2500);

    const info = parsePageInfo(await pageInfo(cdp));
    return `已在当前标签页打开 ${info.url || url}${info.title ? `（${info.title}）` : ''}`;
  });
}

/** 按页面上的文字点击（优先找链接/按钮） */
async function clickByText(text) {
  const target = String(text || '').trim();
  if (!target) throw new Error('没说要点击什么');

  await ensureBrowser();
  const page = await getPageTarget();
  const cdp = await connect(page.webSocketDebuggerUrl);
  let result = null;
  try {
    const script = `(async () => {
      const target = ${JSON.stringify(target)}.replace(/\\s+/g, '');
      const nodeText = (el) => (el.innerText || el.textContent || '').replace(/\\s+/g, '');
      const isLink = (el) => el && el.tagName === 'A' && /^https?:/i.test(el.href);

      const all = Array.from(document.querySelectorAll('a,button,[role="button"],li,span,div'));
      const hits = all.filter((el) => {
        const text = nodeText(el);
        return text && text.includes(target) && el.offsetParent !== null;
      });
      if (!hits.length) return JSON.stringify({ ok: false, reason: 'not-found' });
      hits.sort((left, right) => nodeText(left).length - nodeText(right).length);

      const anchor = hits[0].closest('a,button,[role="button"],[onclick]') || hits[0];
      anchor.scrollIntoView({ block: 'center' });

      // 很多导航项是"悬停才展开"，先 hover 再把菜单里的链接找出来
      for (const type of ['mouseover', 'mouseenter', 'mousemove']) {
        anchor.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
      await new Promise((resolve) => setTimeout(resolve, 400));

      // 优先直接跳到链接：这样一定还在当前标签页，不会又弹一个新窗口
      // 悬浮菜单里的链接可能还处于隐藏状态，这里不要求"可见"，
      // 只要能找到 href 就直接在同标签页跳过去
      let link = anchor.closest('a');
      if (!isLink(link)) {
        link = Array.from(document.querySelectorAll('a[href]'))
          .find((item) => isLink(item) && nodeText(item).includes(target));
      }
      if (isLink(link)) {
        location.href = link.href;
        return JSON.stringify({ ok: true, text: nodeText(anchor).slice(0, 40), navigated: link.href });
      }

      anchor.click();
      return JSON.stringify({ ok: true, text: nodeText(anchor).slice(0, 40), tag: anchor.tagName });
    })()`;

    result = JSON.parse((await evaluate(cdp, script)) || '{}');
  } finally {
    cdp.close();
  }

  if (!result || !result.ok) {
    throw new Error(`页面上没找到「${target}」，可能需要先滚动或换个叫法`);
  }

  await sleep(2500);
  // 有些链接是 target=_blank：点完会多一个标签页，自动跟过去
  const next = await followNewTab(page.id);
  const nextCdp = await connect(next.webSocketDebuggerUrl);
  let info = { title: '', url: '' };
  try {
    info = parsePageInfo(await pageInfo(nextCdp));
  } finally {
    nextCdp.close();
  }

  const changed = Boolean(info.url) && info.url !== page.url;
  return changed
    ? `已点击「${result.text || target}」，当前页面：${info.title || info.url}`
    : `已点击「${result.text || target}」，但页面没有跳转（可能是悬停菜单或需要登录）。需要的话用 web.open 直接打开目标网址。`;
}

/** 往当前聚焦的输入框里填内容（可选回车提交） */
async function typeIntoPage(text, { submit = true } = {}) {
  const value = String(text || '');
  if (!value) throw new Error('没说要输入什么');

  return withPage(async (cdp) => {
    const script = `(() => {
      const el = document.activeElement;
      if (!el) return JSON.stringify({ ok: false, reason: 'no-focus' });
      const editable = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
      if (!editable) return JSON.stringify({ ok: false, reason: 'no-input' });
      const text = ${JSON.stringify(value)};
      if (el.isContentEditable) {
        el.focus();
        document.execCommand('insertText', false, text);
      } else {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return JSON.stringify({ ok: true });
    })()`;

    const result = JSON.parse((await evaluate(cdp, script)) || '{}');
    if (!result.ok) {
      throw new Error(result.reason === 'no-input'
        ? '页面上没有聚焦的输入框，先点一下搜索框再输入'
        : '页面上找不到输入框');
    }

    if (submit) {
      for (const type of ['rawKeyDown', 'char', 'keyUp']) {
        await cdp.send('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          text: type === 'char' ? '\r' : undefined
        });
      }
      await sleep(2500);
    }

    const info = parsePageInfo(await pageInfo(cdp));
    return `已输入「${value}」${submit ? '并回车' : ''}，当前页面：${info.title || info.url}`;
  });
}

/** 读当前页面可见文字，便于模型判断"现在到哪一步了" */
async function readPageText(limit = 1500) {
  const max = Math.min(Math.max(Number(limit) || 1500, 200), 3000);
  return withPage(async (cdp) => {
    const raw = await evaluate(cdp, `(() => {
      const title = document.title || '';
      const url = location.href || '';
      const text = (document.body && document.body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, ${max});
      return JSON.stringify({ title, url, text });
    })()`);
    const parsed = JSON.parse(raw || '{}');
    return `页面：${parsed.title || ''}\n地址：${parsed.url || ''}\n\n${parsed.text || ''}`;
  });
}

module.exports = {
  openUrl,
  clickByText,
  typeIntoPage,
  readPageText,
  ensureBrowser
};

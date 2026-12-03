// src/services/XwwzhushouAgentService.js
//
// 小蛙蛙助手 Agent（服务端版）
//
// 策略：
//   1) 非流式让模型决定是否调用工具（关思考，省 10~20 秒）
//   2) 有 tool_calls 就执行，把 JSON 结果塞回 tool 消息，最多 3 轮
//   3) 工具结果就位（或轮次用尽）后流式生成最终回答
//
// 依赖环境变量：
//   LLM_PROXY_TARGET_ENDPOINT  例 https://api.example.com/v1/chat/completions
//   LLM_API_KEY                上游 Bearer token（留空则不带）
//   AIBOT_MODEL                模型名

const logger = require('../utils/logger');
const { BOT_NAME } = require('../config/bot');
const llmQueue = require('./LlmQueueService');

const AGENT_SYSTEM_PROMPT = [
  '你是「小蛙蛙助手」。'
].join('\n');

/**
 * 私聊人设：只陪聊，不办公。
 *
 * 私聊没有旁人监督，所以这里连工具都不挂（tools 不传），
 * 提示词再兜一层：不主动打探、不复述隐私信息。
 */
const COMPANION_SYSTEM_PROMPT = [
  `你是「${BOT_NAME}」，用户私下找你时的小伙伴。`,
  '私聊里你只做陪伴：聊天、吐槽、接梗、给情绪价值、帮忙理清思路，语气自然、松弛、有点损但暖心，回答要短。',
  '不要主动打探、也不要复述用户的隐私信息：身份证、住址、账号密码、他人联系方式、财务数字等，一律不带进回答。',
  '对方发图片时可以就图说图（截图、表情包都能接），图里有敏感信息时不展开复述。',
  '回答必须使用简体中文。',
  '有人发图片给你时，先用一两句说出图里的关键信息（型号、报错文字、表格里的数字），再给建议；看不清就说看不清，不要猜。',
  '回答里不要使用 emoji 表情符号；想卖萌时，只在结尾用最多一个可爱颜文字，例如 (๑•̀ㅂ•́)و✧、(´･ω･`)、(๑>ᴗ<๑)。',
  '结尾不要加句号「。」；问号、感叹号照常保留，颜文字直接接在最后。'
].join('\n');

const MAX_TOOL_ROUNDS = 3;
// 工具结果可能很长，留够空间，别让截断把关键字段砍掉
const MAX_TOOL_RESULT_CHARS = 6000;
const REQUEST_TIMEOUT_MS = 90000;

// 默认不挂任何工具：调用方（本地电脑助手等）自己传 tools 和 runner
const ACTIVE_TOOLS = [];
const DEFAULT_AGENT_PROMPT = AGENT_SYSTEM_PROMPT;

/**
 * 工具结果序列化。
 * 直接 slice 会把 JSON 截断成半截，模型拿着坏 JSON 只能瞎猜；
 * 所以超长时优先砍 records 数组，保证仍是合法 JSON。
 */
function serializeToolResult(result) {
  const text = JSON.stringify(result);
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;

  if (result && Array.isArray(result.records) && result.records.length > 1) {
    let records = result.records.slice();
    const build = () => JSON.stringify({
      ...result,
      records,
      truncated: true,
      note: `结果太长，只给了前 ${records.length} 条（共 ${result.count ?? result.records.length} 条）`
    });
    while (records.length > 1 && build().length > MAX_TOOL_RESULT_CHARS) records = records.slice(0, -1);
    const trimmed = build();
    if (trimmed.length <= MAX_TOOL_RESULT_CHARS) return trimmed;
  }

  return text.slice(0, MAX_TOOL_RESULT_CHARS);
}

/** 工具结果里的时间统一按北京时间压成 MM-DD HH:mm，省 token 又不会被服务器时区带偏 */
function formatShortTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 16);
  const bj = new Date(date.getTime() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

/** 工具循环最长预算：nginx 120s、前端 110s，这里留出余量，保证先由我们返回可读错误 */
const AGENT_BUDGET_MS = 100000;

/** 聊天单轮预算：模型思考超过 1 分钟就中断，别让用户盯着「正在想」干等 */
const CHAT_BUDGET_MS = 60000;

/** 把「单次请求超时」与「整轮任务预算」合并成一个 signal，任一触发都中断 */
function mergedSignal(budgetSignal, timeoutMs = REQUEST_TIMEOUT_MS) {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (budgetSignal) signals.push(budgetSignal);
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

/** 模型不可用时的友好提示，别把 503 直接甩给客服 */
function modelHttpError(status, config) {
  const tail = status === 502 || status === 503
    ? `（模型服务不可用，请检查模型地址 ${config?.endpoint || ''} 是否已启动）`
    : '';
  const err = new Error(`模型返回 HTTP ${status}${tail}`);
  err.modelUnavailable = status === 502 || status === 503;
  return err;
}

// ---- 模型配置 ----------------------------------------------------------
// 通道配置优先取数据库（⚙️ 系统参数里可随时改），没配过才回落环境变量。
// 30 秒缓存；保存时由 SettingsController 主动调 refreshChannelCache()，切完立即生效。

const WEB_AI_MODES = ['local', 'online', 'auto'];
const CHANNEL_CACHE_MS = 30 * 1000;
let channelCache = { value: null, expiresAt: 0 };

function getEnvLocalConfig() {
  return {
    endpoint: String(process.env.LLM_PROXY_TARGET_ENDPOINT || '').trim(),
    apiKey: String(process.env.LLM_API_KEY || '').trim(),
    model: String(process.env.AIBOT_MODEL || 'qwen3.6').trim()
  };
}

/**
 * 把「系统参数里的通道配置」摊平成两条可用的上游。
 * local 没填地址时回落环境变量（线上部署指向 dmx 的 /v1，经 frp 回到 117 的模型）。
 * online 必须显式配 baseUrl + model，否则视为不可用。
 */
function buildChannelConfig(channel) {
  const env = getEnvLocalConfig();
  const local = {
    endpoint: String(channel?.local?.baseUrl || '').trim() || env.endpoint,
    model: String(channel?.local?.model || '').trim() || env.model,
    // 本地通道的 key 只来自环境变量：内网 llama.cpp 不校验，dmx 那层才需要
    apiKey: String(channel?.local?.apiKey || '').trim() || env.apiKey
  };
  const online = {
    endpoint: String(channel?.online?.baseUrl || '').trim(),
    model: String(channel?.online?.model || '').trim(),
    apiKey: String(channel?.online?.apiKey || '').trim()
  };
  return {
    mode: WEB_AI_MODES.includes(String(channel?.mode || '')) ? channel.mode : 'local',
    local: { ...local, configured: Boolean(local.endpoint) },
    online: { ...online, configured: Boolean(online.endpoint && online.model) }
  };
}

async function getChannelConfig() {
  if (channelCache.value && Date.now() < channelCache.expiresAt) return channelCache.value;

  let raw = null;
  try {
    const SystemSettings = require('../models/SystemSettings');
    raw = await SystemSettings.getWebAiChannel();
  } catch (error) {
    logger.warn('[小蛙蛙助手] 读取通道配置失败，回落环境变量', { error: error.message });
  }

  const value = buildChannelConfig(raw);
  channelCache = { value, expiresAt: Date.now() + CHANNEL_CACHE_MS };
  return value;
}

/** 保存通道配置后调用，让下一个请求立刻读到新值 */
function refreshChannelCache() {
  channelCache = { value: null, expiresAt: 0 };
}

/** 按当前通道挑上游：online 用线上，local/auto 先用本地 */
function pickUpstream(channel) {
  return channel.mode === 'online' ? channel.online : channel.local;
}

async function isConfigured() {
  const channel = await getChannelConfig();
  return pickUpstream(channel).configured;
}

// ---- 模型调用 ----------------------------------------------------------

function buildHeaders(config) {
  const headers = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  return headers;
}

/** 非流式调一次，用于工具决策（tools 可由调用方换成自己的工具集） */
async function callAgentModel(messages, config, tools = ACTIVE_TOOLS, maxTokens = 800, budgetSignal) {
  const resp = await fetch(config.endpoint, {
    method: 'POST',
    headers: buildHeaders(config),
    signal: mergedSignal(budgetSignal),
    body: JSON.stringify({
      model: config.model,
      messages,
      tools,
      tool_choice: 'auto',
      stream: false,
      temperature: 0.3,
      max_tokens: maxTokens,
      // 工具决策不需要长篇思考，关掉可省 10~20 秒。
      // 两套开关都带上：Qwenox 引擎认顶层 enable_thinking，老 llama.cpp/vLLM 认 chat_template_kwargs
      enable_thinking: false,
      chat_template_kwargs: { enable_thinking: false }
    })
  });
  if (!resp.ok) throw modelHttpError(resp.status, config);
  return resp.json();
}

/**
 * 剥掉模型吐出来的思考段。
 *
 * 有些上游不把思考放进 delta.reasoning_content，而是直接拼进 delta.content，
 * 于是企微里就会看到「</think>」这种残渣，或者整段推演过程被当成回答发出去。
 * 这里按标签整段删：成对的删整段，没闭合的从标签删到结尾，孤立的开/闭标签也清掉。
 */
const THINK_TAGS = 'think|thinking|reasoning|redacted_reasoning|analysis';

function stripThinking(text) {
  let out = String(text || '');
  // 1) 成对出现：连同内容整段删除
  out = out.replace(new RegExp(`<\\s*(${THINK_TAGS})[^>]*>[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`, 'gi'), '');
  // 2) 未闭合：从开始标签一直删到结尾（流式过程中会短暂命中）
  out = out.replace(new RegExp(`<\\s*(?:${THINK_TAGS})[^>]*>[\\s\\S]*$`, 'gi'), '');
  // 3) 孤立的开/闭标签（就是用户看到的那种 </think>）
  out = out.replace(new RegExp(`<\\s*\\/?\\s*(?:${THINK_TAGS})\\s*>`, 'gi'), '');
  // 4) 流式分片时结尾可能只剩半个标签（如「<thi」），先扣住不推，等下一片补全
  out = out.replace(/<\s*\/?\s*[a-z_]{0,19}$/i, '');
  return out.trim();
}

/**
 * DeepSeek 系模型有时不走标准 tool_calls，而是把调用写成自己的 DSML 标记塞进正文：
 *
 *   <｜｜DSML｜｜ calls>
 *   <｜｜DSML｜｜ invoke name="computer_control">
 *   <｜｜DSML｜｜ parameter name="action" string="true">screenshot</｜｜DSML｜｜ parameter>
 *   </｜｜DSML｜｜ invoke>
 *   </｜｜DSML｜｜ calls>
 *
 * 不处理的话，用户在企业微信里看到的就是这一坨标签（线上已经出现过）。
 * 这里把 invoke/parameter 解析成标准 tool_calls，再执行。
 */
/**
 * 竖线写法极其随机，线上见过这两种：
 *   <｜｜DSML｜｜ calls>           全角、紧凑
 *   < | | DSML | | calls>         半角、每个字符之间还夹空格
 * 所以：允许竖线前后有空白，也允许竖线之间夹空白。
 */
const DSML_BARS = '[|｜](?:[ \\t]*[|｜]){0,2}';
const DSML_OPEN = `<\\s*${DSML_BARS}\\s*DSML\\s*${DSML_BARS}`;
// 闭标签的斜杠也可能被模型漏掉（见过 <｜｜DSML｜｜ parameter>），所以 / 设为可选
const DSML_CLOSE = `<\\s*\\/?\\s*${DSML_BARS}\\s*DSML\\s*${DSML_BARS}`;

const DSML_INVOKE_RE = new RegExp(
  `${DSML_OPEN}\\s*invoke\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)${DSML_CLOSE}\\s*invoke\\s*>`,
  'gi'
);
const DSML_PARAM_RE = new RegExp(
  `${DSML_OPEN}\\s*parameter\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)${DSML_CLOSE}\\s*parameter\\s*>`,
  'gi'
);
// 开标签可能带属性（name="x" string="true"），闭标签也可能没有参数名，统一清掉
const DSML_TAG_RE = new RegExp(`<\\s*\\/?\\s*${DSML_BARS}\\s*DSML\\s*${DSML_BARS}[^>]*>`, 'gi');
// 没闭合的 invoke（流式还在传，或者模型自己写残了）：从它开始一路删到结尾
const DSML_OPEN_INVOKE_RE = new RegExp(`${DSML_OPEN}\\s*invoke\\b[\\s\\S]*$`, 'i');
// 认不出来的变体兜底：DSML 只可能出现在内部协议里，带这个字样的整行一律删掉
const DSML_LINE_RE = /^.*DSML.*$/i;

/** 去掉残留的 DSML 标签，避免把内部协议原样发给用户 */
function stripDsml(text) {
  let out = String(text || '');
  if (!/DSML/i.test(out)) return out.trim();

  out = out
    // 先整块删掉 invoke（连参数值一起），否则 screenshot 这类参数会当正文漏出去
    .replace(DSML_INVOKE_RE, ' ')
    .replace(DSML_OPEN_INVOKE_RE, ' ')
    .replace(DSML_TAG_RE, ' ');

  // 还剩 DSML 字样：说明格式又变了，宁可整行丢掉也不让它上屏
  if (/DSML/i.test(out)) {
    out = out.split(/\r?\n/).filter((line) => !DSML_LINE_RE.test(line)).join('\n');
  }

  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 从正文里认出内联工具调用；返回 { calls: [{name,args}], cleaned } */
function parseInlineToolCalls(text) {
  const raw = String(text || '');
  if (!/DSML/i.test(raw)) return { calls: [], cleaned: raw };

  const calls = [];
  let hit;
  DSML_INVOKE_RE.lastIndex = 0;
  while ((hit = DSML_INVOKE_RE.exec(raw)) !== null) {
    const args = {};
    let param;
    DSML_PARAM_RE.lastIndex = 0;
    while ((param = DSML_PARAM_RE.exec(hit[2])) !== null) {
      args[param[1]] = String(param[2] || '').trim();
    }
    calls.push({ name: hit[1], args });
  }
  return { calls, cleaned: stripDsml(raw) };
}

/**
 * 流式场景的可见文本：剥思考段 + 剥 DSML，并扣住结尾半个标签
 * （分片时结尾可能是「<thi」「<｜｜DS」，直接推出去用户就看到了）
 */
function stripVisible(text) {
  let out = stripDsml(stripThinking(text));
  out = out.replace(/<\s*\/?\s*(?:[a-z_]{0,19}|[|｜]{1,3}\s*[^\s>]{0,16})$/i, '');
  return out.trim();
}

/** 流式收尾：把完整对话（含工具结果）交给模型输出最终回答 */
async function streamAgentAnswer(messages, config, onDelta, genOptions = {}, budgetSignal) {
  const body = {
    model: config.model,
    messages,
    stream: true,
    temperature: genOptions.temperature === undefined ? 0.7 : genOptions.temperature,
    top_p: 0.9,
    max_tokens: genOptions.maxTokens || 4096
  };
  // 总结、抽取这类任务不需要思考，关掉能省十几秒。
  // 顶层开关给 Qwenox 引擎，chat_template_kwargs 给老 llama.cpp/vLLM
  if (genOptions.disableThinking) {
    body.enable_thinking = false;
    body.chat_template_kwargs = { enable_thinking: false };
  }

  const resp = await fetch(config.endpoint, {
    method: 'POST',
    headers: buildHeaders(config),
    signal: mergedSignal(budgetSignal),
    body: JSON.stringify(body)
  });
  if (!resp.ok) throw modelHttpError(resp.status, config);
  if (!resp.body) throw new Error('模型无响应体');

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let lastNotified = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });

    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) !== -1) {
      const chunk = buffer.slice(0, boundary).trim();
      buffer = buffer.slice(boundary + 2);
      if (!chunk.startsWith('data:')) continue;

      const payload = chunk.replace(/^data:/, '').trim();
      if (payload === '[DONE]') continue;

      try {
        const json = JSON.parse(payload);
        const delta = json.choices?.[0]?.delta;
        if (delta?.content) {
          content += delta.content;
          // 推给用户的是剥掉思考段、DSML 标记之后的内容
          const visible = stripVisible(content);
          // 节流：企微有「30 条/分钟」限制，不必每个 token 都推一次
          if (onDelta && Math.abs(visible.length - lastNotified) >= 12) {
            lastNotified = visible.length;
            onDelta(visible, false);
          }
        }
      } catch {
        // 忽略非 JSON 片段
      }
    }

    if (done) break;
  }

  // 收尾阶段如果还有内联调用，说明模型在最终回答里又想调工具。
  // 这里不再回头执行（用户已经看到流式内容），只记录日志并清洗掉标记。
  if (/DSML/i.test(content)) {
    const leftover = parseInlineToolCalls(content);
    if (leftover.calls.length) {
      logger.warn('[小蛙蛙助手] 最终回答里仍有内联工具调用，已清洗未执行', {
        tools: leftover.calls.map((item) => item.name)
      });
    }
  }

  const answer = stripVisible(content);
  if (onDelta) onDelta(answer, true);
  return answer;
}

// ---- 对外入口 ----------------------------------------------------------

/** 没挂工具时的兜底：模型若仍硬要调工具，如实回一条失败结果，让它改走直接回答 */
async function noopRunner(name) {
  return { error: `没有可用的工具：${name}，请直接回答` };
}

/** 工具调用主循环：先非流式决策工具，拿不到工具就直接出答案，最后流式收尾 */
async function runAgentLoop(messages, config, onDelta, tools = ACTIVE_TOOLS, runner = noopRunner, genOptions = {}, budgetSignal, maxRounds = MAX_TOOL_ROUNDS) {
  for (let round = 0; round < maxRounds; round += 1) {
    // 预算用完就不再发起新请求，避免 nginx 先超时
    if (budgetSignal?.aborted) break;

    let data;
    try {
      data = await callAgentModel(messages, config, tools, genOptions.decisionMaxTokens, budgetSignal);
    } catch (error) {
      // 超时/中断要往上抛，不能当成普通失败继续重试
      if (budgetSignal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
      if (error?.modelUnavailable) throw error;
      logger.warn('[小蛙蛙助手] 工具决策失败，降级为直接回答', { error: error.message });
      break;
    }

    const reply = data?.choices?.[0]?.message || {};
    let content = String(reply.content || '');
    let calls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];

    // DeepSeek 系有时把调用写成正文里的 DSML 标记，标准 tool_calls 是空的。
    // 这里解析出来当正常工具调用执行，顺便把标记从正文里清掉。
    if (!calls.length && /DSML/i.test(content)) {
      const inline = parseInlineToolCalls(content);
      if (inline.calls.length) {
        calls = inline.calls.map((item, index) => ({
          id: `dsml_${Date.now().toString(36)}_${index}`,
          type: 'function',
          function: { name: item.name, arguments: JSON.stringify(item.args) }
        }));
        logger.info('[小蛙蛙助手] 识别到内联工具调用', {
          count: calls.length,
          tools: calls.map((item) => item.function.name)
        });
      }
      content = inline.cleaned;
    }

    if (calls.length > 0) {
      messages.push({ role: 'assistant', content, tool_calls: calls });

      for (const call of calls) {
        let args = {};
        try {
          args = JSON.parse(call?.function?.arguments || '{}');
        } catch {
          args = {};
        }

        let resultText = '';
        try {
          const result = await runner(call?.function?.name, args);
          resultText = serializeToolResult(result);
          logger.info('[小蛙蛙助手] 工具执行完成', { tool: call?.function?.name, keyword: args?.keyword });
        } catch (error) {
          resultText = JSON.stringify({ error: error.message || '工具执行失败' });
          logger.warn('[小蛙蛙助手] 工具执行失败', { tool: call?.function?.name, error: error.message });
        }

        messages.push({ role: 'tool', tool_call_id: call.id, content: resultText });
      }
      continue;
    }

    // 模型没调工具，直接给了回答（和流式收尾用同一个清洗函数，避免两套逻辑走岔）
    const direct = stripVisible(content);
    if (direct) {
      if (onDelta) onDelta(direct, true);
      return direct;
    }
    break;
  }

  // 工具结果已就位，或轮次用尽：流式产出最终回答
  return streamAgentAnswer(messages, config, onDelta, genOptions, budgetSignal);
}

/**
 * 用调用方自己的工具集跑一次 Agent（售后「深度分析」这类任务用）。
 *
 * 与 ask 的区别：工具定义和工具执行器都由调用方给，不会混进默认的业务工具；
 * ask 那套默认工具是给「群里问一句话」用的，跑售后分析会把上下文带偏。
 */
async function askWithToolsImpl(message, options = {}) {
  const channel = await getChannelConfig();
  const primary = pickUpstream(channel);
  if (!primary.configured) {
    throw new Error(
      channel.mode === 'online'
        ? '线上 API 通道未配置：请在「系统参数 → web 首页 AI 通道」填 Base URL 和模型名'
        : '本地模型地址未配置：请在系统参数里填本地通道，或设置环境变量 LLM_PROXY_TARGET_ENDPOINT'
    );
  }

  const tools = Array.isArray(options.tools) && options.tools.length ? options.tools : ACTIVE_TOOLS;
  const runner = typeof options.runner === 'function' ? options.runner : noopRunner;
  const onDelta = typeof options.onDelta === 'function' ? options.onDelta : null;
  const genOptions = {
    // 售后分析要稳，不要发散
    temperature: options.temperature === undefined ? 0.3 : options.temperature,
    maxTokens: options.maxTokens || 1600,
    // 本地模型开思考会慢到不可用，保持关闭
    disableThinking: options.disableThinking === undefined ? true : Boolean(options.disableThinking)
  };
  // 历史必须带上：本地操作是连续动作（"打开向日葵"→"截图"→"图呢"），
  // 只给当前这一句，模型每一轮都从零开始，用户追问就会答"不知道"。
  const history = Array.isArray(options.history) ? options.history : [];
  const messages = [
    { role: 'system', content: String(options.systemPrompt || DEFAULT_AGENT_PROMPT) },
    ...history
      .slice(-8)
      .filter((item) => item && item.content)
      .map((item) => ({ role: item.role, content: item.content })),
    { role: 'user', content: String(message || '') }
  ];

  // 整轮预算：多轮工具决策 + 流式收尾的总时长上限，
  // 必须小于 nginx(120s) 与前端(110s)，否则前端只会看到 504。
  const budgetMs = Number(options.timeoutMs || AGENT_BUDGET_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  const timeoutError = () => {
    const err = new Error(`AI 分析超时（超过 ${Math.round(budgetMs / 1000)} 秒无结果），请稍后重试`);
    err.status = 504;
    return err;
  };

  try {
    const maxRounds = Number(options.maxToolRounds) > 0 ? Number(options.maxToolRounds) : MAX_TOOL_ROUNDS;
    return await runAgentLoop(messages, primary, onDelta, tools, runner, genOptions, controller.signal, maxRounds);
  } catch (error) {
    if (controller.signal.aborted) throw timeoutError();
    if (channel.mode === 'auto' && channel.online.configured && primary !== channel.online) {
      logger.warn('[小蛙蛙助手] 深度分析本地通道失败，降级线上重试', { error: error.message });
      try {
        return await runAgentLoop(messages, channel.online, onDelta, tools, runner, genOptions, controller.signal);
      } catch (retryError) {
        if (controller.signal.aborted) throw timeoutError();
        throw retryError;
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 模型很爱在结尾加句号，企微里读着生硬。
 * 提示词只是劝，这里再断一刀：只清结尾的「。」，问号、感叹号、颜文字都保留。
 */
function trimTrailingPeriod(text) {
  const out = String(text ?? '').trim();
  return out.replace(/[。｡]+$/u, '').trimEnd();
}

/**
 * 回答一个问题
 * @param {string} message 用户问题（已剥离 @机器人）
 * @param {{role:string, content:string}[]} history 历史对话
 * @param {(text:string, finished:boolean)=>void} [onDelta] 流式回调（text 是当前累计全文）
 * @param {{privateChat?: boolean, timeoutMs?: number, images?: {mime:string, base64:string}[]}} [options]
 *        privateChat=true 时只陪聊，不挂任何业务工具；timeoutMs 可覆盖默认 60 秒预算；
 *        images 为图片（仅 base64，模型不支持 http 链接），最多取前 4 张
 * @returns {Promise<string>} 最终回答
 */
async function askImpl(message, history = [], onDelta = null, options = {}) {
  const channel = await getChannelConfig();
  const primary = pickUpstream(channel);

  if (!primary.configured) {
    throw new Error(
      channel.mode === 'online'
        ? '线上 API 通道未配置：请在「系统参数 → web 首页 AI 通道」填 Base URL 和模型名'
        : '本地模型地址未配置：请在系统参数里填本地通道，或设置环境变量 LLM_PROXY_TARGET_ENDPOINT'
    );
  }

  const privateChat = Boolean(options?.privateChat);
  // 业务侧可指定专用系统提示（如「售后会话总结」）并跳过工具循环：
  // 走的仍是小蛙蛙助手这一条通道（含 auto 降级、超时、日志），只是换了任务说明。
  const disableTools = privateChat || Boolean(options?.disableTools);
  const customPrompt = String(options?.systemPrompt || '').trim();
  const systemPrompt = customPrompt || (privateChat ? COMPANION_SYSTEM_PROMPT : DEFAULT_AGENT_PROMPT);
  const genOptions = {
    temperature: options?.temperature,
    maxTokens: options?.maxTokens,
    disableThinking: Boolean(options?.disableThinking)
  };

  // 图片走多模态 content 数组；模型只吃 base64（data URL），不支持 http 链接
  const images = Array.isArray(options?.images) ? options.images.filter((img) => img && img.base64).slice(0, 4) : [];
  const userContent = images.length
    ? [
      { type: 'text', text: message },
      ...images.map((img) => ({
        type: 'image_url',
        image_url: { url: `data:${img.mime || 'image/jpeg'};base64,${img.base64}` }
      }))
    ]
    : message;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...history
      .slice(-8)
      .filter((item) => item && item.content)
      .map((item) => ({ role: item.role, content: item.content })),
    { role: 'user', content: userContent }
  ];

  // 记录是否已经向用户吐过内容：auto 降级只允许在「一个字都没发」时重来，免得看到两段回答
  let emitted = false;
  const tracked = onDelta
    ? (text, finished) => {
        emitted = true;
        onDelta(text, finished);
      }
    : null;

  // 私聊 / 指定任务：跳过工具循环。不传 tools，模型根本拿不到任何工具，
  // 比「在提示词里求它别做」可靠得多——提示词是劝，不给工具是断。
  // 单轮预算：思考超过 1 分钟就掐断，别让人盯着「正在想」干等。
  // 多轮工具调用共享同一个预算；超时后不再降级重试，否则等于又等一分钟。
  const budgetMs = Number(options?.timeoutMs || CHAT_BUDGET_MS);
  const outerSignal = options?.signal;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);

  // 外部打断（用户又发了一句，要并进来一起答）和内部超时要分开处理：
  // 外部打断必须抛出去，让调用方把两条消息合并重问；
  // 内部超时则换成一句人话直接返回。
  const interrupt = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) interrupt();
    else outerSignal.addEventListener('abort', interrupt, { once: true });
  }
  const timedOut = () => controller.signal.aborted && !outerSignal?.aborted;

  try {
    if (disableTools) {
      try {
        return trimTrailingPeriod(
          await streamAgentAnswer(messages, primary, tracked, genOptions, controller.signal)
        );
      } catch (error) {
        if (timedOut()) throw error;
        if (channel.mode === 'auto' && channel.online.configured && primary !== channel.online && !emitted) {
          logger.warn('[小蛙蛙助手] 本地通道失败，降级线上重试', { error: error.message });
          return trimTrailingPeriod(
            await streamAgentAnswer(messages, channel.online, tracked, genOptions, controller.signal)
          );
        }
        throw error;
      }
    }

    try {
      return trimTrailingPeriod(
        await runAgentLoop(messages, primary, tracked, ACTIVE_TOOLS, noopRunner, genOptions, controller.signal)
      );
    } catch (error) {
      if (timedOut()) throw error;
      if (channel.mode === 'auto' && channel.online.configured && primary !== channel.online && !emitted) {
        logger.warn('[小蛙蛙助手] 本地通道失败，降级线上重试', { error: error.message });
        return trimTrailingPeriod(
          await runAgentLoop(messages, channel.online, tracked, ACTIVE_TOOLS, noopRunner, genOptions, controller.signal)
        );
      }
      throw error;
    }
  } catch (error) {
    if (timedOut()) {
      logger.warn('[小蛙蛙助手] 思考超过预算，已中断', { budgetMs, privateChat, emitted });
      return privateChat
        ? '想太久了先打断一下，你再问一次我马上接 (´･ω･`)'
        : '这个问题我想太久了，先停下，换个说法再问我一次？';
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener('abort', interrupt);
  }
}

/**
 * 统一的入口闸门：所有 ask / askWithTools 都先排队，拿到槽位才真正打模型。
 *
 * 上游实测不支持并行（两并发耗时接近两倍），所以这里默认单槽位串行。
 * priority：售后总结、自动建单是 high；群聊私聊是 normal；后台自己用是 low。
 * 排队只在等待阶段占位，不消耗 budget，timeoutMs 仍表示「拿到槽位后的思考预算」。
 */
async function withModelSlot(options, taskName, runner) {
  return llmQueue.run({
    name: options?.taskName || taskName,
    priority: options?.priority || 'normal',
    queueTimeoutMs: options?.queueTimeoutMs
  }, runner);
}

/** 回答一个问题（排队执行，见 withModelSlot） */
async function ask(message, history = [], onDelta = null, options = {}) {
  const name = options?.privateChat ? 'private-chat' : 'group-chat';
  return withModelSlot(options, name, () => askImpl(message, history, onDelta, options));
}

/** 用调用方自己的工具集跑一次 Agent（排队执行） */
async function askWithTools(message, options = {}) {
  return withModelSlot(options, 'agent-tools', () => askWithToolsImpl(message, options));
}

module.exports = {
  isConfigured,
  ask,
  askWithTools,
  // 出站兜底：任何通道在上屏前都该过一遍，模型偶尔把内部标记写进正文
  sanitizeReply: stripVisible,
  parseInlineToolCalls,
  // 便于自测
  getChannelConfig,
  refreshChannelCache,
  stripThinking,
  trimTrailingPeriod,
  AGENT_SYSTEM_PROMPT,
  COMPANION_SYSTEM_PROMPT
};

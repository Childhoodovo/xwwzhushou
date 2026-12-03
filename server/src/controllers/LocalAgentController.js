const logger = require('../utils/logger');
const LocalAgentService = require('../services/LocalAgentService');
const User = require('../models/User');
const LocalCommand = require('../models/LocalCommand');
const ScreenshotInbox = require('../services/ScreenshotInbox');

/**
 * 本地电脑助手：配对、心跳、长轮询、回传结果，以及后台管理端。
 *
 * 分两类接口：
 * - agent 侧（/api/local-agent/pair、heartbeat、commands、result）：本机代理调用，
 *   除 pair 外都用 x-agent-token 鉴权，不走用户登录；
 * - 管理侧（/api/local-agent/agents*）：后台用，JWT + 超管权限。
 */

function readToken(req) {
  const header = String(req.headers['x-agent-token'] || '').trim();
  if (header) return header;
  const auth = String(req.headers.authorization || '').trim();
  return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
}

async function requireAgent(req, res, next) {
  try {
    const token = readToken(req);
    const agent = await LocalAgentService.verifyAgentToken(token);
    if (!agent) {
      // 记下前缀：能区分「客户端带着旧 token」和「根本没请求过来」
      logger.warn('[本地助手] 鉴权失败', {
        path: req.path,
        tokenPrefix: token ? token.slice(0, 8) : '(无)',
        ip: String(req.headers['x-forwarded-for'] || req.ip || '')
      });
      return res.status(401).json({ success: false, error: '助手未配对或已被禁用，请重新配对' });
    }
    req.localAgent = agent;
    return next();
  } catch (error) {
    return res.status(500).json({ success: false, error: '校验助手身份失败', message: error.message });
  }
}

const LocalAgentController = {
  requireAgent,

  /** 配对：本地代理首次运行，用配对码换 token */
  async pair(req, res) {
    try {
      const body = req.body || {};
      const data = await LocalAgentService.pairAgent({
        ...body,
        ip: req.headers['x-forwarded-for'] || req.ip
      });
      return res.json({ success: true, data });
    } catch (error) {
      const status = error.status || 500;
      logger.warn('[本地助手] 配对失败', { error: error.message });
      return res.status(status).json({ success: false, error: error.message });
    }
  },

  /** 心跳：顺带上报版本、会话号、能力、应用清单 */
  async heartbeat(req, res) {
    try {
      const data = await LocalAgentService.heartbeat(req.localAgent, req.body || {});
      // 排查「助手说已启动但服务端显示离线」时，这行能证明请求到底有没有到
      logger.info('[本地助手] 心跳', {
        agentId: req.localAgent.agentId,
        ip: String(req.headers['x-forwarded-for'] || req.ip || ''),
        apps: Object.keys(req.body?.apps || {}).length
      });
      return res.json({ success: true, data });
    } catch (error) {
      logger.warn('[本地助手] 心跳处理失败', { error: error.message });
      return res.status(500).json({ success: false, error: error.message });
    }
  },

  /** 长轮询领命令 */
  async poll(req, res) {
    try {
      const waitMs = Number(req.query.waitMs || 20000);
      const commands = await LocalAgentService.pollCommands(req.localAgent, { waitMs });
      return res.json({ success: true, data: commands, serverTime: new Date().toISOString() });
    } catch (error) {
      logger.warn('[本地助手] 轮询失败', { error: error.message });
      return res.status(500).json({ success: false, error: error.message });
    }
  },

  /**
   * 上传截图（命令执行过程中单独 POST）。
   *
   * 图片不能走 /result 的 output：那个字段会截到 6000 字，base64 根本放不下。
   * 这里只暂存在内存，等发起命令的那次调用取走，不落库。
   */
  async uploadCommandImage(req, res) {
    try {
      const commandId = String(req.params.commandId || '');
      const data = String(req.body?.data || '').replace(/^data:image\/\w+;base64,/, '');
      if (!data) {
        return res.status(400).json({ success: false, error: '缺少图片数据' });
      }

      const command = await LocalCommand.findOne({
        commandId,
        agentId: req.localAgent.agentId
      }).select('commandId').lean();
      if (!command) {
        return res.status(404).json({ success: false, error: '命令不存在' });
      }

      const buffer = Buffer.from(data, 'base64');
      if (!buffer.length) {
        return res.status(400).json({ success: false, error: '图片数据无效' });
      }
      if (buffer.length > 2 * 1024 * 1024) {
        return res.status(400).json({ success: false, error: '图片超过 2MB，企微发不了' });
      }

      ScreenshotInbox.put(commandId, buffer, req.body?.mime || 'image/jpeg');
      logger.info('[本地助手] 收到截图', { commandId, bytes: buffer.length });
      return res.json({ success: true, data: { bytes: buffer.length } });
    } catch (error) {
      logger.warn('[本地助手] 截图上传失败', { error: error.message });
      return res.status(500).json({ success: false, error: error.message });
    }
  },

  /** 回传执行结果 */
  async reportResult(req, res) {
    try {
      const data = await LocalAgentService.reportResult(req.localAgent, req.params.commandId, req.body || {});
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  // ---- 管理端 ----------------------------------------------------------

  async createPairCode(req, res) {
    try {
      const { scope = 'control', allowRoots = [], note = '' } = req.body || {};
      const data = await LocalAgentService.generatePairCode({ user: req.user, scope, allowRoots, note });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(500).json({ success: false, error: '生成配对码失败', message: error.message });
    }
  },

  async listAgents(req, res) {
    try {
      const agents = await LocalAgentService.listAgents({ keyword: req.query.keyword || '' });
      return res.json({ success: true, data: agents });
    } catch (error) {
      return res.status(500).json({ success: false, error: '读取电脑列表失败', message: error.message });
    }
  },

  async updateAgent(req, res) {
    try {
      const { agentId } = req.params;
      const { enabled, name, scope, allowRoots, note } = req.body || {};
      let agent = null;
      if (enabled !== undefined) {
        agent = await LocalAgentService.setAgentEnabled(agentId, Boolean(enabled));
      }
      if (name !== undefined || scope !== undefined || allowRoots !== undefined || note !== undefined) {
        agent = await LocalAgentService.updateAgent(agentId, { name, scope, allowRoots, note });
      }
      if (!agent) {
        agent = (await LocalAgentService.listAgents({ keyword: agentId }))[0] || null;
      }
      return res.json({ success: true, data: agent });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 查某个员工的助手绑定：已绑定的电脑 + 还有效的绑定码 */
  async getUserBinding(req, res) {
    try {
      const user = await User.findById(req.params.userId).select('_id username').lean();
      if (!user) {
        return res.status(404).json({ success: false, error: '找不到这个员工' });
      }
      const data = await LocalAgentService.getUserBinding(user._id);
      return res.json({
        success: true,
        data: {
          user: { _id: String(user._id), username: user.username },
          agent: data.agent,
          pairCode: data.pairCode
        }
      });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 给某个员工生成绑定码（一人只能绑一台，已绑定时后端会拒绝） */
  async createPairCodeForUser(req, res) {
    try {
      const user = await User.findById(req.params.userId).select('_id username').lean();
      if (!user) {
        return res.status(404).json({ success: false, error: '找不到这个员工' });
      }
      const { scope = 'control', allowRoots = [], note = '' } = req.body || {};
      const data = await LocalAgentService.generatePairCode({
        user: req.user,
        targetUser: user,
        scope,
        allowRoots,
        note
      });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 把一台还没归属的电脑直接认领给某个员工（不用重新配对） */
  async claimAgentForUser(req, res) {
    try {
      const user = await User.findById(req.params.userId).select('_id username').lean();
      if (!user) {
        return res.status(404).json({ success: false, error: '找不到这个员工' });
      }
      const agentId = String(req.body?.agentId || '').trim();
      if (!agentId) {
        return res.status(400).json({ success: false, error: '缺少 agentId' });
      }
      const agent = await LocalAgentService.claimAgentForUser({
        userId: user._id,
        ownerName: user.username,
        agentId
      });
      return res.json({ success: true, data: agent });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 解绑某个员工的电脑：删掉记录，token 立即失效 */
  async unbindUserAgent(req, res) {
    try {
      const data = await LocalAgentService.unbindUserAgent(req.params.userId);
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  async listCommands(req, res) {
    try {
      const rows = await LocalAgentService.listCommands({
        agentId: req.query.agentId || '',
        limit: req.query.limit || 20
      });
      return res.json({ success: true, data: rows });
    } catch (error) {
      return res.status(500).json({ success: false, error: '读取执行记录失败', message: error.message });
    }
  },

  // ---- 自助：任何登录用户都能管自己那一台 --------------------------------
  // 这里的 userId 一律取登录态，绝不接受前端传参，避免"传别人的 id 就能看别人的电脑"。

  /** 我绑定的电脑（按编号排好） + 还在有效期的绑定码 */
  async getMyBinding(req, res) {
    try {
      const data = await LocalAgentService.getUserBinding(req.user._id);
      return res.json({
        success: true,
        data: {
          user: { _id: String(req.user._id), username: req.user.username },
          agents: data.agents || [],
          agent: data.agent,
          pairCode: data.pairCode
        }
      });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 自己生成绑定码：固定 control 权限，full（能跑命令）只能由超管发放 */
  async createMyPairCode(req, res) {
    try {
      const user = await User.findById(req.user._id).select('_id username').lean();
      if (!user) {
        return res.status(404).json({ success: false, error: '找不到当前用户' });
      }
      const { note = '', seq = 0 } = req.body || {};
      const fixedSeq = Number(seq) > 0 ? Number(seq) : 0;
      // 换绑沿用这个编号原来的权限；新绑一台默认「管控」
      let scope = 'control';
      if (fixedSeq) {
        const binding = await LocalAgentService.getUserBinding(req.user._id);
        const hit = (binding.agents || []).find((item) => Number(item.seq) === fixedSeq);
        if (hit?.scope) scope = hit.scope;
      }
      const data = await LocalAgentService.generatePairCode({
        user: req.user,
        targetUser: user,
        scope,
        allowRoots: [],
        note,
        // 换绑时传编号：新电脑顶掉这个编号上的旧电脑
        targetSeq: fixedSeq
      });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /**
   * 自己解绑（换电脑、重装系统时用），记录一删 token 立刻失效。
   * agentId 从路径或 body 取，只能解绑自己名下的那台。
   */
  async unbindMyAgent(req, res) {
    try {
      const agentId = String(req.params.agentId || req.body?.agentId || '').trim();
      const data = await LocalAgentService.unbindUserAgent(req.user._id, agentId);
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 自己调整自己电脑的权限 */
  async updateMyAgent(req, res) {
    try {
      const { scope } = req.body || {};
      const data = await LocalAgentService.setOwnAgentScope(req.user._id, req.params.agentId, scope);
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 自己那台电脑最近的执行记录 */
  async listMyCommands(req, res) {
    try {
      const rows = await LocalAgentService.listOwnCommands(
        req.user._id,
        req.params.agentId,
        req.query.limit || 20
      );
      return res.json({ success: true, data: rows });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  },

  /** 管理端自测：直接下发一条命令并等结果 */
  async testCommand(req, res) {
    try {
      const { agentId = '', action, payload = {}, timeoutMs } = req.body || {};
      if (!action) {
        return res.status(400).json({ success: false, error: '缺少 action' });
      }
      const { agent, command } = await LocalAgentService.runCommand({
        agentId,
        action,
        payload,
        requestedBy: String(req.user?._id || ''),
        requestedVia: 'admin-test',
        question: `后台自测 ${action}`,
        timeoutMs: timeoutMs || LocalAgentService.DEFAULT_COMMAND_TIMEOUT_MS
      });
      return res.json({
        success: Boolean(command && command.status === 'done'),
        data: {
          agent,
          command: command || null
        }
      });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  }
};

module.exports = LocalAgentController;

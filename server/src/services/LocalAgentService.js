const crypto = require('crypto');
const logger = require('../utils/logger');
const LocalAgent = require('../models/LocalAgent');
const LocalCommand = require('../models/LocalCommand');
const LocalPairCode = require('../models/LocalPairCode');

/**
 * 本地电脑助手的服务端逻辑。
 *
 * 设计要点（都是踩过的坑）：
 * 1. 只做出站长轮询：本地不开端口、不做内网穿透，服务端不需要知道电脑在哪；
 * 2. 领取命令用 CAS（pending → running + leaseUntil），网络抖动重投不会执行两次；
 * 3. 上报幂等：同一个 commandId 反复上报只认第一次；
 * 4. 命令 60 秒没人领判 timeout，避免前端一直干等；
 * 5. token 只存 sha256，明文只在配对响应里出现一次。
 */

const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
const COMMAND_CLAIM_TTL_MS = 60 * 1000;
const DEFAULT_COMMAND_TIMEOUT_MS = 12 * 1000;
// 心跳 15 秒一次，90 秒没动静就当离线。
// 不能只信库里的 online 字段：助手进程被关掉时没人改它，会一直"在线"，
// 结果是命令派下去没人领，只能干等到超时——这就是第一次「微信打不开」的真相。
const ONLINE_TTL_MS = 90 * 1000;

// 动作 → 需要的最低权限
const ACTION_SCOPE = {
  'sys.info': 'readonly',
  'dir.list': 'readonly',
  'file.read': 'readonly',
  'app.open': 'control',
  'file.open': 'control',
  'screenshot': 'control',
  'shell.run': 'full',
  'sys.power': 'full'
};

const SCOPE_RANK = { readonly: 1, control: 2, full: 3 };

function nowIso() {
  return new Date();
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function randomCode(length = 8) {
  let code = '';
  for (let i = 0; i < length; i += 1) code += crypto.randomInt(0, 10);
  return code;
}

function createAgentId() {
  return `agent_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

function createCommandId() {
  return `cmd_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scopeAllows(agentScope, action) {
  const need = ACTION_SCOPE[action] || 'full';
  return (SCOPE_RANK[agentScope] || 0) >= (SCOPE_RANK[need] || 3);
}

/** 心跳是否还新鲜：只有心跳在 90 秒内才算真在线 */
function isFresh(agent) {
  const last = agent?.lastSeenAt ? new Date(agent.lastSeenAt).getTime() : 0;
  return Boolean(last) && Date.now() - last <= ONLINE_TTL_MS;
}

/** 最后心跳距今多久，用于把「离线」说清楚 */
function lastSeenText(agent) {
  const last = agent?.lastSeenAt ? new Date(agent.lastSeenAt).getTime() : 0;
  if (!last) return '从未心跳';
  const seconds = Math.round((Date.now() - last) / 1000);
  if (seconds < 120) return `${seconds} 秒前还有心跳`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前还有心跳`;
  return `${Math.round(seconds / 3600)} 小时前还有心跳`;
}

function toAgentDto(agent) {
  if (!agent) return null;
  const doc = agent.toObject ? agent.toObject() : agent;
  return {
    agentId: doc.agentId,
    name: doc.name,
    machine: doc.machine,
    os: doc.os,
    osName: doc.osName,
    build: doc.build,
    arch: doc.arch,
    sessionId: doc.sessionId,
    powershell: doc.powershell,
    version: doc.version,
    scope: doc.scope,
    capabilities: doc.capabilities || [],
    allowRoots: doc.allowRoots || [],
    // 页面上的「在线」必须按心跳新鲜度算，否则进程关掉了还显示在线
    online: doc.enabled !== false && Boolean(doc.online) && isFresh(doc),
    lastSeenAgo: doc.lastSeenAt ? Math.round((Date.now() - new Date(doc.lastSeenAt).getTime()) / 1000) : null,
    enabled: doc.enabled !== false,
    lastSeenAt: doc.lastSeenAt || null,
    pairedAt: doc.pairedAt || null,
    pairedBy: doc.pairedBy || '',
    ownerUserId: doc.ownerUserId ? String(doc.ownerUserId) : '',
    ownerName: doc.ownerName || '',
    seq: Number(doc.seq) || 0,
    appCount: Object.keys(doc.apps || {}).length,
    // 只给名字：提示词里要告诉模型「这台电脑能打开什么」，路径留在客户端
    appNames: Object.values(doc.apps || {})
      .map((item) => (item && item.name) || '')
      .filter(Boolean)
      .slice(0, 80),
    note: doc.note || ''
  };
}

function toCommandDto(command) {
  if (!command) return null;
  const doc = command.toObject ? command.toObject() : command;
  return {
    commandId: doc.commandId,
    agentId: doc.agentId,
    action: doc.action,
    payload: doc.payload || {},
    status: doc.status,
    output: doc.output || '',
    error: doc.error || '',
    exitCode: typeof doc.exitCode === 'number' ? doc.exitCode : null,
    createdAt: doc.createdAt,
    startedAt: doc.startedAt,
    finishedAt: doc.finishedAt
  };
}

/** 下一个编号：同一个员工下编号只增不减，解绑空出来的号不再复用 */
async function nextSeq(ownerUserId) {
  const last = await LocalAgent.findOne({ ownerUserId })
    .sort({ seq: -1 })
    .select('seq')
    .lean();
  return (Number(last?.seq) || 0) + 1;
}

/**
 * 后台生成一次性配对码。
 *
 * targetUser 有值 = 给某个员工发的绑定码，配对出来的电脑就归属他；
 * 一个人可以绑多台，每绑一台自动排一个编号。
 */
async function generatePairCode({ user, targetUser, scope = 'control', allowRoots = [], note = '', targetSeq = 0, ttlMs = PAIR_CODE_TTL_MS } = {}) {
  const safeScope = SCOPE_RANK[scope] ? scope : 'control';
  const targetUserId = targetUser?._id || null;
  const targetUserName = targetUser ? String(targetUser.username || targetUser.name || '') : '';
  const fixedSeq = Number(targetSeq) > 0 ? Number(targetSeq) : 0;

  // 换绑：编号必须是这个人名下已有的那台
  if (fixedSeq && targetUserId) {
    const exist = await LocalAgent.findOne({ ownerUserId: targetUserId, seq: fixedSeq }).select('agentId').lean();
    if (!exist) {
      const error = new Error(`名下没有 ${fixedSeq} 号电脑`);
      error.status = 400;
      throw error;
    }
  }

  // 同一个员工只保留最新一张码，旧的直接作废，避免几张码同时有效
  if (targetUserId) {
    await LocalPairCode.deleteMany({ targetUserId, usedAt: null });
  }

  const code = randomCode(8);
  const expiresAt = new Date(Date.now() + ttlMs);
  await LocalPairCode.create({
    code,
    scope: safeScope,
    allowRoots: Array.isArray(allowRoots) ? allowRoots : [],
    note: String(note || ''),
    createdBy: String(user?._id || user?.username || user?.name || ''),
    targetUserId,
    targetUserName,
    targetSeq: fixedSeq,
    expiresAt
  });
  logger.info('[本地助手] 生成配对码', {
    scope: safeScope,
    createdBy: String(user?.username || user?.name || user?._id || ''),
    targetUser: targetUserName
  });
  return {
    code,
    scope: safeScope,
    expiresAt,
    targetSeq: fixedSeq,
    targetUserId: targetUserId ? String(targetUserId) : '',
    targetUserName
  };
}

/** 配对：用配对码换 agentToken，配对码只能成功用一次 */
async function pairAgent({ code, machine, name, os, osName, build, arch, sessionId, powershell, capabilities, version, ip } = {}) {
  const safeCode = String(code || '').trim();
  if (!/^\d{6,10}$/.test(safeCode)) {
    const error = new Error('配对码格式不对，应该是 8 位数字');
    error.status = 400;
    throw error;
  }
  const pairCode = await LocalPairCode.findOneAndUpdate(
    { code: safeCode, usedAt: null, expiresAt: { $gt: nowIso() } },
    { $set: { usedAt: nowIso(), usedFromIp: String(ip || '') } },
    { new: true }
  );
  if (!pairCode) {
    const error = new Error('配对码无效或已过期，请让管理员重新生成');
    error.status = 400;
    throw error;
  }

  // 同一台机器重复配对：旧记录直接替换，并把归属带过来。
  // 否则每配一次就多一条「幽灵电脑」，机器人会一直读那条已经死掉的连接。
  const machineKey = String(machine || '').slice(0, 80);
  let inheritedOwner = null;
  let inheritedOwnerName = '';
  if (machineKey) {
    const previous = await LocalAgent.find({ machine: machineKey })
      .select('agentId ownerUserId ownerName')
      .lean();
    if (previous.length) {
      const owned = previous.find((item) => item.ownerUserId);
      if (owned) {
        inheritedOwner = owned.ownerUserId;
        inheritedOwnerName = owned.ownerName || '';
      }
      await LocalAgent.deleteMany({ agentId: { $in: previous.map((item) => item.agentId) } });
      logger.info('[本地助手] 同机重新配对，已替换旧记录', {
        machine: machineKey,
        replaced: previous.length,
        inheritedOwner: inheritedOwner ? String(inheritedOwner) : ''
      });
    }
  }

  // 归属：给员工发的码优先，否则沿用这台机器上一次的归属；一个员工可以绑多台
  const ownerUserId = pairCode.targetUserId || inheritedOwner || null;
  const ownerName = pairCode.targetUserId
    ? (pairCode.targetUserName || '')
    : inheritedOwnerName;

  const token = crypto.randomBytes(32).toString('hex');
  const agentId = createAgentId();
  let doc = null;

  // 换绑：沿用指定编号，旧那台记录直接作废（它的 token 立刻失效）
  const fixedSeq = Number(pairCode.targetSeq) || 0;
  if (fixedSeq && ownerUserId) {
    await LocalAgent.deleteMany({ ownerUserId, seq: fixedSeq });
  }

  // 编号在员工内唯一，并发配对的极端情况下撞号就重排一次
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const seq = ownerUserId ? (fixedSeq || await nextSeq(ownerUserId)) : 0;
    try {
      doc = await LocalAgent.create({
        agentId,
        name: String(name || machine || '未命名电脑').slice(0, 60),
        machine: String(machine || '').slice(0, 80),
        tokenHash: sha256(token),
        tokenPrefix: token.slice(0, 8),
        os: String(os || '').slice(0, 80),
        osName: String(osName || '').slice(0, 40),
        build: String(build || '').slice(0, 40),
        arch: String(arch || '').slice(0, 20),
        sessionId: Number.isFinite(Number(sessionId)) ? Number(sessionId) : -1,
        powershell: String(powershell || '').slice(0, 20),
        version: String(version || '').slice(0, 20),
        scope: pairCode.scope,
        allowRoots: pairCode.allowRoots || [],
        capabilities: Array.isArray(capabilities) ? capabilities.slice(0, 30) : [],
        ownerUserId,
        ownerName,
        seq,
        online: true,
        lastSeenAt: nowIso(),
        pairedAt: nowIso(),
        pairedBy: pairCode.createdBy || ''
      });
      break;
    } catch (error) {
      const duplicated = error && error.code === 11000;
      if (!duplicated || attempt === 2) {
        // 配对失败就把码放回去，解绑后同一张码还能用
        await LocalPairCode.updateOne({ _id: pairCode._id }, { $set: { usedAt: null } }).catch(() => {});
        throw error;
      }
    }
  }

  await LocalPairCode.updateOne({ _id: pairCode._id }, { $set: { usedByAgentId: agentId } });
  logger.info('[本地助手] 配对成功', { agentId, name: doc.name, seq: doc.seq, scope: doc.scope, ip: String(ip || '') });

  return {
    agentId,
    token,
    scope: doc.scope,
    allowRoots: doc.allowRoots,
    name: doc.name,
    seq: Number(doc.seq) || 0,
    serverTime: nowIso()
  };
}

/** 校验 agentToken → agent 文档 */
async function verifyAgentToken(token) {
  const safe = String(token || '').trim();
  if (!safe) return null;
  return LocalAgent.findOne({ tokenHash: sha256(safe), enabled: true });
}

/** 查某个员工的助手绑定：已绑定的电脑（按编号）+ 还没用掉的绑定码 */
async function getUserBinding(userId) {
  if (!userId) return { agents: [], agent: null, pairCode: null };

  const agents = await LocalAgent.find({ ownerUserId: userId })
    .sort({ seq: 1, createdAt: 1 })
    .lean();
  const pairCode = await LocalPairCode.findOne({
    targetUserId: userId,
    usedAt: null,
    expiresAt: { $gt: nowIso() }
  }).sort({ createdAt: -1 }).lean();

  // 还没归属的老电脑：列表里可以直接认领，不用让员工重新配对
  const unowned = await LocalAgent.find({ ownerUserId: null })
    .sort({ lastSeenAt: -1 })
    .limit(10)
    .lean();

  return {
    agents: agents.map((item) => toAgentDto(item)),
    // 兼容老调用方：一台都没有时为 null
    agent: agents.length ? toAgentDto(agents[0]) : null,
    pairCode: pairCode
      ? { code: pairCode.code, scope: pairCode.scope, expiresAt: pairCode.expiresAt }
      : null,
    unownedAgents: unowned.map((item) => toAgentDto(item))
  };
}

/** 把一台还没归属的电脑认领到员工名下（一个人可以认领多台） */
async function claimAgentForUser({ userId, ownerName, agentId } = {}) {
  if (!userId || !agentId) {
    const error = new Error('缺少员工或电脑');
    error.status = 400;
    throw error;
  }

  const agent = await LocalAgent.findOne({ agentId });
  if (!agent) {
    const error = new Error('找不到这台电脑');
    error.status = 404;
    throw error;
  }
  if (agent.ownerUserId && String(agent.ownerUserId) !== String(userId)) {
    const error = new Error('这台电脑已经归属别的员工，先解绑再认领');
    error.status = 400;
    throw error;
  }

  agent.ownerUserId = userId;
  agent.ownerName = String(ownerName || '').slice(0, 60);
  if (!agent.seq) agent.seq = await nextSeq(userId);
  await agent.save();
  logger.info('[本地助手] 认领现有电脑', {
    agentId,
    owner: String(userId),
    ownerName: agent.ownerName,
    seq: agent.seq
  });
  return toAgentDto(agent);
}

/**
 * 解绑：删掉电脑记录，token 立即失效，本地助手收到 401 后提示重新配对。
 * 传 agentId 只解绑这一台；不传则清空这个人名下所有电脑。
 */
async function unbindUserAgent(userId, agentId = '') {
  const filter = { ownerUserId: userId };
  if (agentId) filter.agentId = String(agentId);

  const agents = await LocalAgent.find(filter).select('agentId name seq').lean();
  if (!agents.length) {
    const error = new Error(agentId ? '找不到这台电脑' : '这个员工还没有绑定电脑');
    error.status = 404;
    throw error;
  }

  await LocalAgent.deleteMany({ agentId: { $in: agents.map((item) => item.agentId) } });
  const rest = await LocalAgent.countDocuments({ ownerUserId: userId });
  // 名下已经一台不剩了，顺手把没用掉的绑定码也作废
  if (!rest) await LocalPairCode.deleteMany({ targetUserId: userId, usedAt: null });

  logger.info('[本地助手] 解绑电脑', {
    agentIds: agents.map((item) => item.agentId),
    owner: String(userId)
  });
  return {
    agentId: agents[0].agentId,
    name: agents[0].name,
    seq: Number(agents[0].seq) || 0,
    removed: agents.length
  };
}

async function heartbeat(agent, { version, sessionId, capabilities, apps, allowRoots } = {}) {
  const patch = { online: true, lastSeenAt: nowIso() };
  if (version) patch.version = String(version).slice(0, 20);
  if (Number.isFinite(Number(sessionId))) patch.sessionId = Number(sessionId);
  if (Array.isArray(capabilities)) patch.capabilities = capabilities.slice(0, 30);
  if (Array.isArray(allowRoots) && allowRoots.length) patch.allowRoots = allowRoots.slice(0, 30);
  // 应用清单：只收 name/kind，路径不上报也不入库（免得被拿来当任意启动指令）
  if (apps && typeof apps === 'object') {
    const compact = {};
    Object.entries(apps).slice(0, 800).forEach(([key, item]) => {
      if (!item || !item.name) return;
      compact[String(key).slice(0, 80)] = {
        name: String(item.name).slice(0, 80),
        kind: String(item.kind || '').slice(0, 10)
      };
    });
    patch.apps = compact;
  }
  await LocalAgent.updateOne({ agentId: agent.agentId }, { $set: patch });
  return toAgentDto({ ...agent.toObject(), ...patch });
}

/** 选一台电脑：指定 agentId 优先，否则取最近心跳且权限够的那台 */
async function pickAgent({ agentId, action } = {}) {
  if (agentId) {
    const agent = await LocalAgent.findOne({ agentId, enabled: true });
    if (!agent) return { agent: null, reason: `找不到电脑 ${agentId}` };
    if (!isFresh(agent)) {
      return { agent: null, reason: `「${agent.name || agentId}」的本地助手没在运行（${lastSeenText(agent)}），先在电脑上启动它` };
    }
    if (!scopeAllows(agent.scope, action)) {
      return { agent: null, reason: `这台电脑的权限是「${agent.scope}」，不允许执行 ${action}` };
    }
    return { agent, reason: '' };
  }

  const candidates = await LocalAgent.find({
    enabled: true,
    lastSeenAt: { $gt: new Date(Date.now() - ONLINE_TTL_MS) }
  }).sort({ lastSeenAt: -1 }).limit(10);
  const agent = candidates.find((item) => scopeAllows(item.scope, action));
  if (!agent) return { agent: null, reason: '没有在线的本地助手，先在电脑上安装并启动它' };
  return { agent, reason: '' };
}

async function sweepStaleCommands() {
  try {
    await LocalCommand.updateMany(
      { status: 'pending', createdAt: { $lt: new Date(Date.now() - COMMAND_CLAIM_TTL_MS) } },
      { $set: { status: 'timeout', error: '命令 60 秒内没有助手领取', finishedAt: nowIso() } }
    );
    await LocalCommand.updateMany(
      { status: 'running', leaseUntil: { $lt: nowIso() } },
      { $set: { status: 'timeout', error: '命令执行超时（助手没有回传结果）', finishedAt: nowIso() } }
    );
  } catch (error) {
    logger.warn('[本地助手] 清理超时命令失败', { error: error.message });
  }
}

async function enqueueCommand({ agentId, action, payload, requestedBy, requestedVia, question } = {}) {
  return LocalCommand.create({
    commandId: createCommandId(),
    agentId,
    action,
    payload: payload || {},
    status: 'pending',
    requestedBy: String(requestedBy || ''),
    requestedVia: String(requestedVia || ''),
    question: String(question || '').slice(0, 200)
  });
}

/** CAS 认领：并发/重投时只有一次能拿到同一条命令 */
async function claimNextCommand(agentId) {
  const now = nowIso();
  return LocalCommand.findOneAndUpdate(
    { agentId, status: 'pending' },
    { $set: { status: 'running', startedAt: now, leaseUntil: new Date(now.getTime() + COMMAND_CLAIM_TTL_MS) } },
    { new: true, sort: { createdAt: 1 } }
  );
}

/** 长轮询：最多等 waitMs，拿到命令立刻返回 */
async function pollCommands(agent, { waitMs = 20000 } = {}) {
  await LocalAgent.updateOne({ agentId: agent.agentId }, { $set: { online: true, lastSeenAt: nowIso() } });
  await sweepStaleCommands();

  const deadline = Date.now() + Math.max(0, Math.min(waitMs, 25000));
  for (;;) {
    const command = await claimNextCommand(agent.agentId);
    if (command) {
      logger.info('[本地助手] 下发命令', { agentId: agent.agentId, action: command.action });
      return [toCommandDto(command)];
    }
    if (Date.now() >= deadline) return [];
    await sleep(350);
  }
}

/** 回传结果（幂等） */
async function reportResult(agent, commandId, { status = 'done', output = '', error = '', exitCode = null } = {}) {
  const existing = await LocalCommand.findOne({ commandId, agentId: agent.agentId });
  if (!existing) {
    const err = new Error('命令不存在');
    err.status = 404;
    throw err;
  }
  if (['done', 'failed'].includes(existing.status)) {
    return toCommandDto(existing);
  }

  const updated = await LocalCommand.findOneAndUpdate(
    { commandId, agentId: agent.agentId, status: { $in: ['pending', 'running'] } },
    {
      $set: {
        status: ['done', 'failed'].includes(status) ? status : 'failed',
        output: String(output || '').slice(0, 6000),
        error: String(error || '').slice(0, 2000),
        exitCode: Number.isFinite(Number(exitCode)) ? Number(exitCode) : null,
        finishedAt: nowIso(),
        leaseUntil: null
      }
    },
    { new: true }
  );

  return toCommandDto(updated || existing);
}

/** 等结果：给模型调用工具用，超时返回 timeout 记录 */
async function waitForResult(commandId, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const command = await LocalCommand.findOne({ commandId }).lean();
    if (!command) return null;
    if (['done', 'failed', 'timeout', 'cancelled'].includes(command.status)) return toCommandDto(command);
    if (Date.now() >= deadline) {
      await LocalCommand.updateOne(
        { commandId, status: { $in: ['pending', 'running'] } },
        { $set: { status: 'timeout', error: `${Math.round(timeoutMs / 1000)} 秒内没有收到执行结果`, finishedAt: nowIso() } }
      );
      const timedOut = await LocalCommand.findOne({ commandId }).lean();
      return toCommandDto(timedOut);
    }
    await sleep(250);
  }
}

/** 下发并等结果（工具调用、管理端自测都走这里） */
async function runCommand({ agentId, action, payload, requestedBy, requestedVia, question, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
  const { agent, reason } = await pickAgent({ agentId, action });
  if (!agent) {
    const error = new Error(reason || '没有可用的本地助手');
    error.status = 400;
    throw error;
  }
  const command = await enqueueCommand({ agentId: agent.agentId, action, payload, requestedBy, requestedVia, question });
  const result = await waitForResult(command.commandId, timeoutMs);
  return { agent: toAgentDto(agent), command: result };
}

async function listAgents({ keyword = '' } = {}) {
  const filter = {};
  const safeKeyword = String(keyword || '').trim();
  if (safeKeyword) {
    const regex = new RegExp(safeKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: regex }, { agentId: regex }, { machine: regex }];
  }
  const rows = await LocalAgent.find(filter).sort({ lastSeenAt: -1 }).limit(50).lean();
  return rows.map(toAgentDto);
}

async function setAgentEnabled(agentId, enabled) {
  const agent = await LocalAgent.findOneAndUpdate(
    { agentId },
    { $set: { enabled: Boolean(enabled), online: false } },
    { new: true }
  );
  if (!agent) {
    const error = new Error('找不到这台电脑');
    error.status = 404;
    throw error;
  }
  logger.info('[本地助手] 更新启用状态', { agentId, enabled: Boolean(enabled) });
  return toAgentDto(agent);
}

async function updateAgent(agentId, patch = {}) {
  const safe = {};
  if (patch.name) safe.name = String(patch.name).slice(0, 60);
  if (patch.scope && SCOPE_RANK[patch.scope]) safe.scope = patch.scope;
  if (Array.isArray(patch.allowRoots)) safe.allowRoots = patch.allowRoots.slice(0, 30);
  if (typeof patch.note === 'string') safe.note = patch.note.slice(0, 200);
  const agent = await LocalAgent.findOneAndUpdate({ agentId }, { $set: safe }, { new: true });
  if (!agent) {
    const error = new Error('找不到这台电脑');
    error.status = 404;
    throw error;
  }
  return toAgentDto(agent);
}

/** 自己改自己电脑的权限（只读 / 管控 / 高危） */
async function setOwnAgentScope(userId, agentId, scope) {
  const safeAgentId = String(agentId || '').trim();
  const safeScope = SCOPE_RANK[scope] ? scope : '';
  if (!safeAgentId) {
    const error = new Error('缺少电脑编号');
    error.status = 400;
    throw error;
  }
  if (!safeScope) {
    const error = new Error('权限只能是 readonly / control / full');
    error.status = 400;
    throw error;
  }

  const agent = await LocalAgent.findOneAndUpdate(
    { agentId: safeAgentId, ownerUserId: userId },
    { $set: { scope: safeScope } },
    { new: true }
  );
  if (!agent) {
    const error = new Error('这台电脑不属于当前账号');
    error.status = 404;
    throw error;
  }

  logger.info('[本地助手] 自己调整权限', { agentId: safeAgentId, scope: safeScope, owner: String(userId) });
  return toAgentDto(agent);
}

/** 自己那台电脑的执行记录：只返回概要，不带头像式的原始输出 */
async function listOwnCommands(userId, agentId, limit = 20) {
  const safeAgentId = String(agentId || '').trim();
  if (!safeAgentId) {
    const error = new Error('缺少电脑编号');
    error.status = 400;
    throw error;
  }
  const agent = await LocalAgent.findOne({ agentId: safeAgentId, ownerUserId: userId }).select('agentId').lean();
  if (!agent) {
    const error = new Error('这台电脑不属于当前账号');
    error.status = 404;
    throw error;
  }

  const rows = await LocalCommand.find({ agentId: safeAgentId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(limit) || 20, 50))
    .lean();

  return rows.map((row) => ({
    commandId: row.commandId,
    action: row.action,
    status: row.status,
    target: String(row.payload?.target || row.payload?.command || '').slice(0, 80),
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
    error: row.error ? String(row.error).slice(0, 120) : ''
  }));
}

async function listCommands({ agentId, limit = 20 } = {}) {
  const filter = {};
  if (agentId) filter.agentId = agentId;
  const rows = await LocalCommand.find(filter).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 20, 100)).lean();
  return rows.map((row) => ({
    ...toCommandDto(row),
    requestedBy: row.requestedBy,
    requestedVia: row.requestedVia,
    question: row.question
  }));
}

module.exports = {
  PAIR_CODE_TTL_MS,
  ONLINE_TTL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  ACTION_SCOPE,
  generatePairCode,
  pairAgent,
  verifyAgentToken,
  getUserBinding,
  unbindUserAgent,
  claimAgentForUser,
  heartbeat,
  pickAgent,
  pollCommands,
  reportResult,
  waitForResult,
  runCommand,
  listAgents,
  listCommands,
  listOwnCommands,
  setOwnAgentScope,
  setAgentEnabled,
  updateAgent,
  scopeAllows,
  toAgentDto
};

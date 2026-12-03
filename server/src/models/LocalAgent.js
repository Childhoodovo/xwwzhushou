const mongoose = require('../storage/orm');

/**
 * 本地电脑助手（小蛙蛙助手的"手"）。
 *
 * 一台电脑一条：配对后拿到 agentToken，之后靠出站长轮询领命令。
 * 不做端口映射、不暴露内网，因此这里只存 token 的 sha256，明文只在配对响应里出现一次。
 */
const localAgentSchema = new mongoose.Schema({
  agentId: { type: String, required: true, unique: true, index: true },
  name: { type: String, default: '' },
  // 机器指纹（主机名 + MachineGuid 的哈希），重装后用同一台机器能认出来
  machine: { type: String, default: '', index: true },
  tokenHash: { type: String, default: '', index: true },
  tokenPrefix: { type: String, default: '' },

  os: { type: String, default: '' },
  osName: { type: String, default: '' },
  build: { type: String, default: '' },
  arch: { type: String, default: '' },
  // Windows 会话号：0 表示跑在服务会话里，GUI 动作不可用
  sessionId: { type: Number, default: -1 },
  powershell: { type: String, default: '' },
  version: { type: String, default: '' },

  // readonly=只能看；control=可开软件/截图；full=再放开命令行
  scope: { type: String, enum: ['readonly', 'control', 'full'], default: 'control' },
  capabilities: { type: [String], default: [] },
  // 路径沙箱：读文件、列目录只允许这些前缀
  allowRoots: { type: [String], default: [] },
  // 这台机器上可操作的应用清单（启动时扫描后上报）
  apps: { type: mongoose.Schema.Types.Mixed, default: {} },

  // 归属员工：绑定码生成时就指定给谁；一个人可以绑多台，按 seq 编号区分
  ownerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  ownerName: { type: String, default: '' },
  // 编号：同一个员工下从 1 开始递增，解绑后空出来的号不再复用
  seq: { type: Number, default: 0 },

  online: { type: Boolean, default: false },
  lastSeenAt: { type: Date, default: null },
  pairedAt: { type: Date, default: null },
  pairedBy: { type: String, default: '' },
  enabled: { type: Boolean, default: true },
  note: { type: String, default: '' }
}, { timestamps: true, collection: 'localagents' });

localAgentSchema.index({ online: 1, lastSeenAt: -1 });
// 一个人可以绑多台，编号在员工内唯一；老数据没有 ownerUserId（null）不参与唯一约束
localAgentSchema.index(
  { ownerUserId: 1, seq: 1 },
  { unique: true, partialFilterExpression: { ownerUserId: { $type: 'objectId' }, seq: { $gt: 0 } } }
);

module.exports = mongoose.model('LocalAgent', localAgentSchema);
